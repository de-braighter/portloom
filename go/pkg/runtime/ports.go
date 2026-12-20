package runtime

import (
	"context"
	"sync"
	"time"

	"portloom.dev/portloom-go/pkg/core"
	"portloom.dev/portloom-go/pkg/spec"
)

// Clock supplies timestamps to the flow kernel and test-control server.
type Clock interface {
	Now() time.Time
}

// RealClock returns wall-clock UTC time.
type RealClock struct{}

func (RealClock) Now() time.Time { return time.Now().UTC() }

// MutableControlClock is a deterministic clock controlled exclusively by /__portloom/clock/advance.
type MutableControlClock struct {
	mu      sync.RWMutex
	initial time.Time
	now     time.Time
}

// NewMutableControlClock creates a deterministic clock initialized to the current UTC instant truncated to milliseconds.
func NewMutableControlClock() *MutableControlClock {
	base := time.Now().UTC().Truncate(time.Millisecond)
	return &MutableControlClock{initial: base, now: base}
}

func (c *MutableControlClock) Now() time.Time {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.now
}

func (c *MutableControlClock) Set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = t.UTC()
}

func (c *MutableControlClock) Reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	base := time.Now().UTC().Truncate(time.Millisecond)
	c.initial = base
	c.now = base
}

// PersistencePort abstracts aggregate CRUD and search operations for a local slice.
type PersistencePort interface {
	Insert(ctx context.Context, entity map[string]any) (core.Versioned, error)
	ReadVersioned(ctx context.Context, id string) (core.Versioned, bool, error)
	UpdateVersioned(ctx context.Context, entity map[string]any, expectedVersion int64) (core.Versioned, error)
	Upsert(ctx context.Context, entity map[string]any) (core.Versioned, error)
	Delete(ctx context.Context, id string) error
	Search(ctx context.Context, req core.SearchRequest) (core.SearchResponse, error)
}

// OutboxStore persists transactional domain events and dead letters.
type OutboxStore interface {
	Append(ctx context.Context, env core.EventEnvelope) error
	AppendDeadLetter(ctx context.Context, dlqChannel string, env core.EventEnvelope, reason string) error
	Pending(ctx context.Context) ([]core.OutboxMessage, error)
	MarkPublished(ctx context.Context, eventID string) error
	AllEvents(ctx context.Context) ([]core.EventEnvelope, error)
	EventsOnChannel(ctx context.Context, channel string) ([]core.EventEnvelope, error)
	DeadLetters(ctx context.Context, channel string) ([]core.EventEnvelope, error)
}

// InboxStore deduplicates inbound asynchronous messages.
type InboxStore interface {
	MarkIfAbsent(ctx context.Context, subscriptionID, idempotencyKey string) (bool, error)
}

// TimerStore persists transactional FSM state timers.
type TimerStore interface {
	Arm(ctx context.Context, timer core.ScheduledTimer) error
	CancelTimersLeavingState(ctx context.Context, sliceName, aggregateID, newState string) error
	FindDue(ctx context.Context, now time.Time) ([]core.ScheduledTimer, error)
	Update(ctx context.Context, timer core.ScheduledTimer) error
	ActiveTimersFor(ctx context.Context, sliceName, aggregateID string) ([]core.ScheduledTimer, error)
}

// UnitOfWork executes storage, outbox, inbox, and timer mutations inside one atomic transaction.
type UnitOfWork interface {
	RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error
}

// HTTPBindingInvoker invokes outbound HTTP bindings declared in slice.binding.http.
type HTTPBindingInvoker interface {
	Invoke(
		ctx context.Context,
		sliceName string,
		flowName string,
		binding *spec.HTTPBinding,
		op *spec.HTTPOp,
		key string,
		requestPayload any,
		idempotencyKey string,
		execCtx core.ExecutionContext,
	) (any, bool, error)
}

// UnsupportedHTTPBindingInvoker returns an error for every outbound call when no HTTP invoker is wired.
type UnsupportedHTTPBindingInvoker struct{}

func (UnsupportedHTTPBindingInvoker) Invoke(
	_ context.Context,
	sliceName, flowName string,
	_ *spec.HTTPBinding,
	_ *spec.HTTPOp,
	_ string,
	_ any,
	_ string,
	_ core.ExecutionContext,
) (any, bool, error) {
	return nil, false, nil
}
