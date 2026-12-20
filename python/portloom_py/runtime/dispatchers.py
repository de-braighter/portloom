"""Async message subscription dispatcher and chronological FSM timer dispatcher."""

from __future__ import annotations

from datetime import datetime

from .. import core, errors, spec
from .executor import Engine
from .mapper import read_path


class SubscriptionDispatcher:
    """Routes EventEnvelopes to matching triggers.messages with inbox dedupe, retries, and DLQ."""

    def __init__(self, engine: Engine) -> None:
        self._engine = engine

    def dispatch(self, env: core.EventEnvelope) -> int:
        handled = 0
        for trigger in self._engine.document.extension.triggers.messages:
            if trigger.channel != env.channel or trigger.event_type != env.event_type:
                continue
            if self._dispatch_single(trigger, env):
                handled += 1
        return handled

    def _dispatch_single(self, trigger: spec.MessageTrigger, env: core.EventEnvelope) -> bool:
        idemp_key = env.event_id
        if trigger.idempotent_by and trigger.idempotent_by != "eventId":
            val = read_path(env.payload, trigger.idempotent_by)
            if val is not None:
                idemp_key = str(val)

        max_attempts = 1
        if (
            trigger.resilience is not None
            and trigger.resilience.retry is not None
            and trigger.resilience.retry.max_attempts > 1
        ):
            max_attempts = trigger.resilience.retry.max_attempts

        last_err: BaseException | None = None
        for _ in range(max_attempts):
            try:
                def run() -> bool:
                    if self._engine.inbox is not None:
                        fresh = self._engine.inbox.mark_if_absent(trigger.id, idemp_key)
                        if not fresh:
                            return False
                    key = ""
                    if trigger.target.key_from:
                        val = read_path(env.payload, trigger.target.key_from)
                        if val is not None:
                            key = str(val)
                    exec_ctx = core.ExecutionContext(
                        correlation_id=env.correlation_id,
                        is_system=True,
                    )
                    self._engine.execute_flow(trigger.target.flow, key=key, input_data=env.payload, exec_ctx=exec_ctx)
                    return True

                return bool(self._engine.run_tx(run))
            except BaseException as exc:
                if errors.is_error_code(exc, "DOMAIN_VALIDATION_FAILED"):
                    self._record_dlq(trigger, env, idemp_key, str(exc))
                    return True
                last_err = exc

        if last_err is not None:
            self._record_dlq(trigger, env, idemp_key, str(last_err))
        return True

    def _record_dlq(
        self,
        trigger: spec.MessageTrigger,
        env: core.EventEnvelope,
        idemp_key: str,
        reason: str,
    ) -> None:
        def run() -> None:
            if self._engine.inbox is not None:
                self._engine.inbox.mark_if_absent(trigger.id, idemp_key)
            if trigger.dead_letter_channel and self._engine.outbox is not None:
                self._engine.outbox.append_dead_letter(trigger.dead_letter_channel, env, reason)

        self._engine.run_tx(run)


class TimerDispatcher:
    """Fires due FSM timers in deterministic chronological order through Engine.execute_flow."""

    def __init__(self, engine: Engine) -> None:
        self._engine = engine

    def fire_due_timers(self, now: datetime) -> list[str]:
        if self._engine.timers is None:
            return []
        fired: list[str] = []
        while True:
            due = self._engine.timers.find_due(now)
            if not due:
                break
            due.sort(key=lambda t: (t.due_at, t.timer_id))
            timer = due[0]
            self._engine.timers.update(timer.after_firing())
            ref = spec.FlowRef(slice=timer.slice_name, flow=timer.flow_name)
            try:
                self._engine.execute_flow(
                    ref,
                    key=timer.aggregate_id,
                    exec_ctx=core.ExecutionContext.timer_context(timer.timer_id),
                )
            except BaseException as exc:
                if (
                    errors.is_error_code(exc, "INVALID_STATE_TRANSITION")
                    or errors.is_error_code(exc, "OPTIMISTIC_LOCK_CONFLICT")
                    or errors.is_error_code(exc, "RESOURCE_NOT_FOUND")
                ):
                    self._engine.timers.update(timer.cancel())
                    continue
                raise
            fired.append(timer.timer_name)
        return fired
