use std::sync::Arc;

use chrono::{DateTime, Utc};

use crate::core::{EventEnvelope, ExecutionContext};
use crate::errors::ProblemError;
use crate::runtime::mapper::{read_path, value_to_display_string};
use crate::runtime::Engine;
use crate::spec::{FlowRef, MessageTrigger};

/// Routes inbound `EventEnvelope`s to matching `triggers.messages` with atomic
/// inbox deduplication, bounded retries, and DLQ routing.
pub struct SubscriptionDispatcher {
    engine: Arc<Engine>,
}

impl SubscriptionDispatcher {
    pub fn new(engine: Arc<Engine>) -> Self {
        Self { engine }
    }

    pub async fn dispatch(&self, env: &EventEnvelope) -> Result<usize, ProblemError> {
        let mut handled = 0usize;
        let triggers = self.engine.doc.extension.triggers.messages.clone();
        for trigger in triggers {
            if trigger.channel != env.channel || trigger.event_type != env.event_type {
                continue;
            }
            if self.dispatch_single(&trigger, env).await? {
                handled += 1;
            }
        }
        Ok(handled)
    }

    async fn dispatch_single(
        &self,
        trigger: &MessageTrigger,
        env: &EventEnvelope,
    ) -> Result<bool, ProblemError> {
        let idemp_key = if !trigger.idempotent_by.is_empty() && trigger.idempotent_by != "eventId" {
            read_path(&env.payload, &trigger.idempotent_by)
                .map(value_to_display_string)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| env.event_id.clone())
        } else {
            env.event_id.clone()
        };

        let max_attempts = trigger
            .resilience
            .as_ref()
            .and_then(|r| r.retry.as_ref())
            .map(|r| r.max_attempts.max(1))
            .unwrap_or(1);

        let mut last_err: Option<ProblemError> = None;
        for _attempt in 0..max_attempts {
            // Check inbox first (atomic check inside tx when writing local state).
            let mut tx_handle = None;
            if let Some(uow) = &self.engine.uow {
                tx_handle = Some(uow.begin().await?);
            }
            let tx_ref = tx_handle.as_deref();

            let res: Result<bool, ProblemError> = async {
                if let Some(inbox) = &self.engine.inbox {
                    let fresh = inbox
                        .mark_if_absent(tx_ref, &trigger.id, &idemp_key)
                        .await?;
                    if !fresh {
                        return Ok(false);
                    }
                }
                let key = if !trigger.target.key_from.is_empty() {
                    read_path(&env.payload, &trigger.target.key_from)
                        .map(value_to_display_string)
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                let exec_ctx = ExecutionContext {
                    correlation_id: env.correlation_id.clone(),
                    is_system: true,
                    ..Default::default()
                };
                // Execute flow WITHOUT holding open external tx during outbound HTTP loads?
                // Wait: for order.evaluate, load steps call remote HTTP stubs (never touch DB).
                // On H2 PgServer, executing SELECT/UPDATE/INSERT on the same tx connection is safe and atomic.
                self.engine
                    .execute_flow(
                        &trigger.target.flow,
                        &key,
                        Some(&env.payload),
                        None,
                        &exec_ctx,
                        tx_ref,
                    )
                    .await?;
                Ok(true)
            }
            .await;

            if let Some(tx) = tx_handle {
                if let Some(uow) = &self.engine.uow {
                    if res.is_ok() {
                        uow.commit(tx).await?;
                    } else {
                        let _ = uow.rollback(tx).await;
                    }
                }
            }

            match res {
                Ok(ran) => return Ok(ran),
                Err(err) if err.is_code("DOMAIN_VALIDATION_FAILED") => {
                    self.record_dlq(trigger, env, &idemp_key, &err.to_string())
                        .await?;
                    return Ok(true);
                }
                Err(err) => last_err = Some(err),
            }
        }
        if let Some(err) = last_err {
            self.record_dlq(trigger, env, &idemp_key, &err.to_string())
                .await?;
        }
        Ok(true)
    }

    async fn record_dlq(
        &self,
        trigger: &MessageTrigger,
        env: &EventEnvelope,
        idemp_key: &str,
        reason: &str,
    ) -> Result<(), ProblemError> {
        let mut tx_handle = None;
        if let Some(uow) = &self.engine.uow {
            tx_handle = Some(uow.begin().await?);
        }
        let tx_ref = tx_handle.as_deref();
        let res: Result<(), ProblemError> = async {
            if let Some(inbox) = &self.engine.inbox {
                inbox
                    .mark_if_absent(tx_ref, &trigger.id, idemp_key)
                    .await?;
            }
            if !trigger.dead_letter_channel.is_empty() {
                if let Some(outbox) = &self.engine.outbox {
                    outbox
                        .append_dead_letter(tx_ref, &trigger.dead_letter_channel, env, reason)
                        .await?;
                }
            }
            Ok(())
        }
        .await;
        if let Some(tx) = tx_handle {
            if let Some(uow) = &self.engine.uow {
                if res.is_ok() {
                    uow.commit(tx).await?;
                } else {
                    let _ = uow.rollback(tx).await;
                }
            }
        }
        res
    }
}

/// Fires due FSM timers chronologically through `Engine::execute_flow`.
pub struct TimerDispatcher {
    engine: Arc<Engine>,
}

impl TimerDispatcher {
    pub fn new(engine: Arc<Engine>) -> Self {
        Self { engine }
    }

    pub async fn fire_due_timers(&self, now: DateTime<Utc>) -> Result<Vec<String>, ProblemError> {
        let Some(timers) = &self.engine.timers else {
            return Ok(Vec::new());
        };
        let mut fired = Vec::new();
        loop {
            let mut due = timers.find_due(now).await?;
            if due.is_empty() {
                break;
            }
            due.sort_by(|a, b| {
                a.due_at
                    .cmp(&b.due_at)
                    .then_with(|| a.timer_id.cmp(&b.timer_id))
            });
            let timer = due[0].clone();
            let updated = timer.after_firing();
            timers.update(None, &updated).await?;
            let reference = FlowRef {
                slice: timer.slice_name.clone(),
                flow: timer.flow_name.clone(),
            };
            let exec_ctx = ExecutionContext::timer(&timer.timer_id);
            match self
                .engine
                .execute_flow(&reference, &timer.aggregate_id, None, None, &exec_ctx, None)
                .await
            {
                Ok(_) => fired.push(timer.timer_name.clone()),
                Err(err)
                    if err.is_code("INVALID_STATE_TRANSITION")
                        || err.is_code("OPTIMISTIC_LOCK_CONFLICT")
                        || err.is_code("RESOURCE_NOT_FOUND") =>
                {
                    let _ = timers.update(None, &timer.cancel()).await;
                }
                Err(err) => return Err(err),
            }
        }
        Ok(fired)
    }
}
