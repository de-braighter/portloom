package runtime

import (
	"context"
	"fmt"
	"log"
	"sort"
	"time"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
)

// SubscriptionDispatcher routes inbound EventEnvelopes to matching triggers.messages
// with atomic inbox deduplication, bounded retries, and DLQ routing.
type SubscriptionDispatcher struct {
	engine *Engine
}

func NewSubscriptionDispatcher(engine *Engine) *SubscriptionDispatcher {
	return &SubscriptionDispatcher{engine: engine}
}

func (d *SubscriptionDispatcher) Dispatch(ctx context.Context, env core.EventEnvelope) (int, error) {
	handled := 0
	for _, trigger := range d.engine.Document.Extension.Triggers.Messages {
		if trigger.Channel != env.Channel || trigger.EventType != env.EventType {
			continue
		}
		ok, err := d.dispatchSingle(ctx, trigger, env)
		if err != nil {
			return handled, err
		}
		if ok {
			handled++
		}
	}
	return handled, nil
}

func (d *SubscriptionDispatcher) dispatchSingle(ctx context.Context, trigger spec.MessageTrigger, env core.EventEnvelope) (bool, error) {
	idempKey := env.EventID
	if trigger.IdempotentBy != "" && trigger.IdempotentBy != "eventId" {
		if val := readPath(env.Payload, trigger.IdempotentBy); val != nil {
			idempKey = fmt.Sprint(val)
		}
	}

	maxAttempts := 1
	if trigger.Resilience != nil && trigger.Resilience.Retry != nil && trigger.Resilience.Retry.MaxAttempts > 1 {
		maxAttempts = trigger.Resilience.Retry.MaxAttempts
	}

	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		var ran bool
		err := d.engine.runTx(ctx, func(txCtx context.Context) error {
			if d.engine.Inbox != nil {
				fresh, err := d.engine.Inbox.MarkIfAbsent(txCtx, trigger.ID, idempKey)
				if err != nil {
					return err
				}
				if !fresh {
					ran = false
					return nil
				}
			}
			key := ""
			if trigger.Target.KeyFrom != "" {
				if v := readPath(env.Payload, trigger.Target.KeyFrom); v != nil {
					key = fmt.Sprint(v)
				}
			}
			execCtx := core.ExecutionContext{CorrelationID: env.CorrelationID, IsSystem: true}
			_, err := d.engine.ExecuteFlow(txCtx, trigger.Target.Flow, key, env.Payload, nil, execCtx)
			if err != nil {
				return err
			}
			ran = true
			return nil
		})
		if err == nil {
			return ran, nil
		}
		if perrors.IsErrorCode(err, "DOMAIN_VALIDATION_FAILED") {
			if dlqErr := d.recordDLQ(ctx, trigger, env, idempKey, err.Error()); dlqErr != nil {
				return false, dlqErr
			}
			return true, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		if dlqErr := d.recordDLQ(ctx, trigger, env, idempKey, lastErr.Error()); dlqErr != nil {
			return false, dlqErr
		}
	}
	return true, nil
}

func (d *SubscriptionDispatcher) recordDLQ(ctx context.Context, trigger spec.MessageTrigger, env core.EventEnvelope, idempKey, reason string) error {
	return d.engine.runTx(ctx, func(txCtx context.Context) error {
		if d.engine.Inbox != nil {
			if _, err := d.engine.Inbox.MarkIfAbsent(txCtx, trigger.ID, idempKey); err != nil {
				return err
			}
		}
		if trigger.DeadLetterChannel != "" && d.engine.Outbox != nil {
			if err := d.engine.Outbox.AppendDeadLetter(txCtx, trigger.DeadLetterChannel, env, reason); err != nil {
				return err
			}
		}
		return nil
	})
}

// TimerDispatcher fires due FSM timers chronologically through Engine.ExecuteFlow.
type TimerDispatcher struct {
	engine *Engine
}

func NewTimerDispatcher(engine *Engine) *TimerDispatcher {
	return &TimerDispatcher{engine: engine}
}

func (d *TimerDispatcher) FireDueTimers(ctx context.Context, now time.Time) ([]string, error) {
	var fired []string
	for {
		due, err := d.engine.Timers.FindDue(ctx, now)
		if err != nil {
			return fired, err
		}
		if len(due) == 0 {
			break
		}
		sort.Slice(due, func(i, j int) bool {
			if !due[i].DueAt.Equal(due[j].DueAt) {
				return due[i].DueAt.Before(due[j].DueAt)
			}
			return due[i].TimerID < due[j].TimerID
		})
		timer := due[0]
		ref := spec.FlowRef{Slice: timer.SliceName, Flow: timer.FlowName}
		res, execErr := d.engine.ExecuteFlow(ctx, ref, timer.AggregateID, nil, nil, core.TimerContext(timer.TimerID))
		if execErr != nil {
			if perrors.IsErrorCode(execErr, "INVALID_STATE_TRANSITION") ||
				perrors.IsErrorCode(execErr, "OPTIMISTIC_LOCK_CONFLICT") ||
				perrors.IsErrorCode(execErr, "RESOURCE_NOT_FOUND") ||
				perrors.IsErrorCode(execErr, "DOMAIN_VALIDATION_FAILED") {
				_ = d.engine.Timers.Update(ctx, timer.Cancel())
				continue
			}
			return fired, execErr
		}
		updated := timer.AfterFiring()
		if sl := d.engine.Document.Extension.Slices[timer.SliceName]; sl != nil && sl.State != nil && res.Value != nil {
			newState := fmt.Sprint(res.Value[sl.State.Field])
			if len(timer.InStates) > 0 && !containsTimerState(timer.InStates, newState) {
				updated.Cancelled = true
			}
		}
		if err := d.engine.Timers.Update(ctx, updated); err != nil {
			return fired, err
		}
		fired = append(fired, timer.TimerName)
	}
	return fired, nil
}

func containsTimerState(states []string, target string) bool {
	for _, s := range states {
		if s == target {
			return true
		}
	}
	return false
}

// StartBackgroundWorker periodically drains pending transactional outbox messages via SubscriptionDispatcher
// and fires due state timers via TimerDispatcher, stopping cleanly when ctx is cancelled.
func StartBackgroundWorker(ctx context.Context, engine *Engine, interval time.Duration) <-chan struct{} {
	done := make(chan struct{})
	if engine == nil {
		close(done)
		return done
	}
	if interval <= 0 {
		interval = 250 * time.Millisecond
	}
	subDisp := NewSubscriptionDispatcher(engine)
	timerDisp := NewTimerDispatcher(engine)

	drainOutbox := func() {
		if engine.Outbox == nil {
			return
		}
		for round := 0; round < 64; round++ {
			if ctx.Err() != nil {
				return
			}
			pending, err := engine.Outbox.Pending(ctx)
			if err != nil {
				if ctx.Err() == nil {
					log.Printf("portloom background outbox pending error: %v", err)
				}
				return
			}
			if len(pending) == 0 {
				return
			}
			for _, msg := range pending {
				if ctx.Err() != nil {
					return
				}
				if _, err := subDisp.Dispatch(ctx, msg.Envelope); err != nil {
					if ctx.Err() == nil {
						log.Printf("portloom background outbox dispatch error: %v", err)
					}
					return
				}
				if err := engine.Outbox.MarkPublished(ctx, msg.Envelope.EventID); err != nil {
					if ctx.Err() == nil {
						log.Printf("portloom background outbox mark-published error: %v", err)
					}
					return
				}
			}
		}
	}

	tick := func() {
		drainOutbox()
		if engine.Timers != nil && engine.Clock != nil && ctx.Err() == nil {
			fired, err := timerDisp.FireDueTimers(ctx, engine.Clock.Now())
			if err != nil && ctx.Err() == nil {
				log.Printf("portloom background timer worker error: %v", err)
			}
			if len(fired) > 0 {
				drainOutbox()
			}
		}
	}

	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				tick()
			}
		}
	}()
	return done
}
