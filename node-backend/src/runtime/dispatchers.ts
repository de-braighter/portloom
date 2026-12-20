import {
  advanceTimerAfterFiring,
  cancelTimer,
  createTimerContext,
  type EventEnvelope,
} from "../core/types.js";
import { isErrorCode } from "../errors/problem.js";
import type { MessageTrigger } from "../spec/model.js";
import type { Engine } from "./executor.js";
import { readPath } from "./mapper.js";

/**
 * Routes inbound EventEnvelopes to matching triggers.messages with atomic inbox
 * deduplication, bounded retries, and DLQ routing.
 */
export class SubscriptionDispatcher {
  private readonly engine: Engine;

  public constructor(engine: Engine) {
    this.engine = engine;
  }

  public async dispatch(env: EventEnvelope): Promise<number> {
    let handled = 0;
    for (const trigger of this.engine.document.extension.triggers.messages) {
      if (trigger.channel !== env.channel || trigger.eventType !== env.eventType) continue;
      if (await this.dispatchSingle(trigger, env)) {
        handled++;
      }
    }
    return handled;
  }

  private async dispatchSingle(trigger: MessageTrigger, env: EventEnvelope): Promise<boolean> {
    let idempotencyKey = env.eventId;
    if (trigger.idempotentBy && trigger.idempotentBy !== "eventId") {
      const extracted = readPath(env.payload, trigger.idempotentBy);
      if (extracted !== undefined && extracted !== null) {
        idempotencyKey = String(extracted);
      }
    }

    const maxAttempts = Math.max(1, trigger.resilience?.retry?.maxAttempts ?? 1);
    let lastErr: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const ran = await this.engine.runTx(async () => {
          if (this.engine.inbox) {
            const fresh = await this.engine.inbox.markIfAbsent(trigger.id, idempotencyKey);
            if (!fresh) return false;
          }
          let key = "";
          if (trigger.target.keyFrom) {
            const val = readPath(env.payload, trigger.target.keyFrom);
            if (val !== undefined && val !== null) {
              key = String(val);
            }
          }
          await this.engine.executeFlow({
            ref: trigger.target.flow,
            key,
            input: env.payload,
            execCtx: { correlationId: env.correlationId, isSystem: true },
          });
          return true;
        });
        return ran;
      } catch (err) {
        if (isErrorCode(err, "DOMAIN_VALIDATION_FAILED")) {
          const reason = err instanceof Error ? err.message : String(err);
          await this.recordDeadLetter(trigger, env, idempotencyKey, reason);
          return true;
        }
        lastErr = err;
      }
    }

    if (lastErr !== null) {
      const reason = lastErr instanceof Error ? lastErr.message : String(lastErr);
      await this.recordDeadLetter(trigger, env, idempotencyKey, reason);
    }
    return true;
  }

  private async recordDeadLetter(
    trigger: MessageTrigger,
    env: EventEnvelope,
    idempotencyKey: string,
    reason: string,
  ): Promise<void> {
    await this.engine.runTx(async () => {
      if (this.engine.inbox) {
        await this.engine.inbox.markIfAbsent(trigger.id, idempotencyKey);
      }
      if (trigger.deadLetterChannel && this.engine.outbox) {
        await this.engine.outbox.appendDeadLetter(trigger.deadLetterChannel, env, reason);
      }
    });
  }
}

/**
 * Fires due FSM timers chronologically through Engine.executeFlow.
 */
export class TimerDispatcher {
  private readonly engine: Engine;

  public constructor(engine: Engine) {
    this.engine = engine;
  }

  public async fireDueTimers(now: Date): Promise<string[]> {
    if (!this.engine.timers) return [];
    const fired: string[] = [];
    for (;;) {
      const due = await this.engine.timers.findDue(now);
      if (due.length === 0) break;
      due.sort((a, b) => {
        const diff = a.dueAt.getTime() - b.dueAt.getTime();
        return diff !== 0 ? diff : a.timerId.localeCompare(b.timerId);
      });
      const timer = due[0];
      if (!timer) break;
      await this.engine.timers.update(advanceTimerAfterFiring(timer));
      try {
        await this.engine.executeFlow({
          ref: { slice: timer.sliceName, flow: timer.flowName },
          key: timer.aggregateId,
          execCtx: createTimerContext(timer.timerId),
        });
        fired.push(timer.timerName);
      } catch (err) {
        if (
          isErrorCode(err, "INVALID_STATE_TRANSITION") ||
          isErrorCode(err, "OPTIMISTIC_LOCK_CONFLICT") ||
          isErrorCode(err, "RESOURCE_NOT_FOUND")
        ) {
          await this.engine.timers.update(cancelTimer(timer));
          continue;
        }
        throw err;
      }
    }
    return fired;
  }
}
