import type { DatabaseSync } from "node:sqlite";
import { getPathValue } from "../../kernel/json-logic.js";
import type {
  EffectMetadata,
  EffectOutPort,
  ExecutionResult,
  PrincipalContext
} from "../../kernel/ports.js";
import type { SkeletonMachine } from "../../kernel/skeleton-machine.js";
import type { JsonObj } from "../../kernel/skeleton-types.js";
import type { BackendExternalOpenApiAdapter } from "./external-openapi-adapter.js";
import {
  toOperationalLedger,
  type ClaimedWorkDisposition,
  type OperationalLedgerPort,
  type RetentionPruneSummary
} from "./operational-ledger.js";
import { generateUuidV7 } from "./runtime-context.js";
import type { TransactionalOutboxEffectAdapter } from "./sqlite-store-and-outbox.js";
import type { UsmSseLivePushHub } from "./sse-live-push.js";

export interface StoredTimerRecord {
  readonly id: string;
  readonly moduleId: string;
  readonly modelId: string;
  readonly aggregateId: string;
  readonly state: string;
  readonly timerId: string;
  readonly bindingId: string;
  readonly dueAt: string;
  readonly cancelledAt: string | null;
  readonly firedAt: string | null;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly quarantinedAt: string | null;
}

export interface DeadLetterRecord {
  readonly id: string;
  readonly sourceKind: "timer" | "outbox" | "kafka";
  readonly sourceId: string;
  readonly moduleId: string;
  readonly bindingId: string;
  readonly targetId?: string;
  readonly payload: JsonObj;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly attempts: number;
  readonly quarantinedAt: string;
  readonly replayedAt: string | null;
}

export class SqliteBackendLifecycleEffectAdapter implements EffectOutPort {
  constructor(
    private readonly db: DatabaseSync,
    private readonly outboxAdapter: TransactionalOutboxEffectAdapter,
    private readonly externalAdapter?: BackendExternalOpenApiAdapter,
    private readonly documentAdapter?: {
      canHandle(portId: string): boolean;
      emit: EffectOutPort["emit"];
    }
  ) {}

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (portId.startsWith("outbox.")) {
      return this.outboxAdapter.emit(portId, payload, metadata);
    }

    if (portId === "timer.schedule") {
      const id = generateUuidV7();
      this.db
        .prepare(
          `INSERT INTO "usm_timers" (
            "id", "module_id", "model_id", "aggregate_id", "state",
            "timer_id", "binding_id", "due_at", "created_at"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          metadata.moduleId,
          metadata.modelId,
          String(payload["targetId"] ?? metadata.aggregateId),
          String(payload["state"]),
          String(payload["timerId"]),
          String(payload["bindingId"]),
          String(payload["dueAt"]),
          metadata.timestamp
        );
      return { scheduledTimerId: id };
    }

    if (portId === "timer.cancel") {
      const targetId = String(payload["targetId"] ?? metadata.aggregateId);
      const state = String(payload["state"]);
      const res = this.db
        .prepare(
          `UPDATE "usm_timers"
              SET "cancelled_at" = ?
            WHERE "module_id" = ?
              AND "aggregate_id" = ?
              AND "state" = ?
              AND "fired_at" IS NULL
              AND "cancelled_at" IS NULL
              AND "quarantined_at" IS NULL`
        )
        .run(metadata.timestamp, metadata.moduleId, targetId, state);
      return { cancelledCount: Number(res.changes) };
    }

    if (this.documentAdapter && this.documentAdapter.canHandle(portId)) {
      return this.documentAdapter.emit(portId, payload, metadata);
    }

    if (portId === "blob.wormLock") {
      return { lockedCount: 0 };
    }

    if (this.externalAdapter && this.externalAdapter.canHandle(portId)) {
      return this.externalAdapter.emit(portId, payload, metadata);
    }

    throw new Error(`No backend EffectOutPort registered for '${portId}'`);
  }

  listTimers(): StoredTimerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM "usm_timers" ORDER BY "due_at" ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r["id"]),
      moduleId: String(r["module_id"]),
      modelId: String(r["model_id"]),
      aggregateId: String(r["aggregate_id"]),
      state: String(r["state"]),
      timerId: String(r["timer_id"]),
      bindingId: String(r["binding_id"]),
      dueAt: String(r["due_at"]),
      cancelledAt: r["cancelled_at"] ? String(r["cancelled_at"]) : null,
      firedAt: r["fired_at"] ? String(r["fired_at"]) : null,
      attemptCount: Number(r["attempt_count"] ?? 0),
      lastError: r["last_error"] ? String(r["last_error"]) : null,
      quarantinedAt: r["quarantined_at"] ? String(r["quarantined_at"]) : null
    }));
  }
}

export interface RegisteredBackendParticipant {
  readonly machine: SkeletonMachine;
  readonly runAsSystemPrincipal: <T>(
    principal: PrincipalContext,
    fn: () => Promise<T>
  ) => Promise<T>;
}

export class UsmEventAndTimerOrchestrator {
  private readonly participants = new Map<string, RegisteredBackendParticipant>();
  private readonly ledger: OperationalLedgerPort;
  private readonly maxAttempts: number;
  private readonly batchSize: number;
  private readonly sseHub?: UsmSseLivePushHub;

  constructor(
    dbOrLedger: DatabaseSync | OperationalLedgerPort,
    options?: {
      readonly maxAttempts?: number;
      readonly batchSize?: number;
      readonly sseHub?: UsmSseLivePushHub;
    }
  ) {
    this.ledger = toOperationalLedger(dbOrLedger);
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.batchSize = Math.max(1, options?.batchSize ?? 100);
    this.sseHub = options?.sseHub;
  }

  registerModule(participant: RegisteredBackendParticipant): this {
    this.participants.set(participant.machine.skeleton.moduleId, participant);
    return this;
  }

  async processDueTimers(asOfIsoTimestamp: string): Promise<number> {
    return this.ledger.runDueTimersBatch(
      asOfIsoTimestamp,
      this.batchSize,
      async (timer): Promise<ClaimedWorkDisposition> => {
        const participant = this.participants.get(timer.moduleId);
        if (!participant) return { action: "SKIP" };

        const sysPrincipal: PrincipalContext = {
          subject: `system:timer:${timer.timerId}`,
          roles: ["SYSTEM_TIMER"],
          claims: {}
        };

        const outcome = await this.safeDispatch(participant, sysPrincipal, {
          bindingId: timer.bindingId,
          targetId: timer.aggregateId,
          payload: {}
        });

        const nextAttempts = timer.attemptCount + 1;
        if (!outcome.ok) {
          if (nextAttempts >= this.maxAttempts) {
            return {
              action: "QUARANTINE",
              nextAttempts,
              errorCode: outcome.code,
              errorMessage: outcome.message,
              deadLetterModuleId: timer.moduleId,
              deadLetterBindingId: timer.bindingId,
              deadLetterTargetId: timer.aggregateId,
              deadLetterPayload: {}
            };
          }
          return {
            action: "RETRY",
            nextAttempts,
            errorSummary: `${outcome.code}: ${outcome.message}`
          };
        }

        this.emitSseForParticipant(participant, timer.bindingId, outcome.result, "timer");
        return { action: "COMPLETE" };
      }
    );
  }

  async relayOutboxEvents(asOfIsoTimestamp = new Date().toISOString()): Promise<number> {
    return this.ledger.runPendingOutboxBatch(
      asOfIsoTimestamp,
      this.batchSize,
      undefined,
      async (evRow): Promise<ClaimedWorkDisposition> => {
        const outboxId = evRow.id;
        const eventName = evRow.eventName;
        const payload = evRow.payload;

        let lastFailure:
          | {
              readonly moduleId: string;
              readonly bindingId: string;
              readonly targetId?: string;
              readonly payload: JsonObj;
              readonly code: string;
              readonly message: string;
            }
          | undefined;

        for (const [targetModuleId, participant] of this.participants.entries()) {
          const triggers = participant.machine.skeleton.adapterPlans.eventTriggers ?? [];
          for (const trig of triggers) {
            if (trig.eventName !== eventName) continue;

            const dedupKey = `${outboxId}::${targetModuleId}::${trig.bindingId}`;
            const alreadyProcessed = await this.ledger.hasProcessedEvent(dedupKey);
            if (alreadyProcessed) continue;

            const targetId = trig.targetIdPath
              ? String(getPathValue(payload, trig.targetIdPath) ?? "")
              : undefined;

            const entityPart =
              payload["entity"] && typeof payload["entity"] === "object"
                ? (payload["entity"] as JsonObj)
                : {};
            const mergedEventInput: JsonObj = {
              ...entityPart,
              ...payload
            };

            const sysPrincipal: PrincipalContext = {
              subject: `system:event:${eventName}`,
              roles: ["SYSTEM_EVENT"],
              claims: {}
            };

            const outcome = await this.safeDispatch(participant, sysPrincipal, {
              bindingId: trig.bindingId,
              targetId,
              payload: mergedEventInput
            });

            if (!outcome.ok) {
              lastFailure = {
                moduleId: targetModuleId,
                bindingId: trig.bindingId,
                targetId,
                payload: mergedEventInput,
                code: outcome.code,
                message: outcome.message
              };
              continue;
            }

            await this.ledger.recordProcessedEvent({
              dedupKey,
              outboxId,
              targetModule: targetModuleId,
              bindingId: trig.bindingId,
              processedAt: asOfIsoTimestamp
            });

            this.emitSseForParticipant(participant, trig.bindingId, outcome.result, "saga");
          }
        }

        const nextAttempts = evRow.attemptCount + 1;
        if (lastFailure) {
          if (nextAttempts >= this.maxAttempts) {
            return {
              action: "QUARANTINE",
              nextAttempts,
              errorCode: lastFailure.code,
              errorMessage: lastFailure.message,
              deadLetterModuleId: lastFailure.moduleId,
              deadLetterBindingId: lastFailure.bindingId,
              deadLetterTargetId: lastFailure.targetId,
              deadLetterPayload: lastFailure.payload
            };
          }
          return {
            action: "RETRY",
            nextAttempts,
            errorSummary: `${lastFailure.code}: ${lastFailure.message}`
          };
        }

        return { action: "COMPLETE" };
      }
    );
  }

  listDeadLetters(options?: { readonly includeReplayed?: boolean }): DeadLetterRecord[] {
    const out = this.ledger.listDeadLetters(options);
    if (out instanceof Promise) {
      throw new Error(
        "Use await listDeadLettersAsync() when UsmEventAndTimerOrchestrator is backed by an async PostgreSQL ledger"
      );
    }
    return out;
  }

  async listDeadLettersAsync(options?: {
    readonly includeReplayed?: boolean;
  }): Promise<DeadLetterRecord[]> {
    return await this.ledger.listDeadLetters(options);
  }

  async replayDeadLetter(
    deadLetterId: string,
    replayedAt = new Date().toISOString()
  ): Promise<ExecutionResult> {
    const row = await this.ledger.getDeadLetter(deadLetterId);

    if (!row) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `Dead-letter record '${deadLetterId}' not found`
      };
    }

    const participant = this.participants.get(row.moduleId);
    if (!participant) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `Target module '${row.moduleId}' is not registered in orchestrator`
      };
    }

    const sysPrincipal: PrincipalContext = {
      subject: `system:dlq-replay:${deadLetterId}`,
      roles: ["SYSTEM_DLQ_REPLAY", "SYSTEM_TIMER", "SYSTEM_EVENT", "SYSTEM_KAFKA"],
      claims: {}
    };

    const result = await participant.runAsSystemPrincipal(sysPrincipal, () =>
      participant.machine.dispatch({
        bindingId: row.bindingId,
        targetId: row.targetId,
        payload: row.payload
      })
    );

    if (!result.ok) {
      return result;
    }

    await this.ledger.markDeadLetterReplayed({
      deadLetterId,
      sourceKind: row.sourceKind,
      sourceId: row.sourceId,
      moduleId: row.moduleId,
      bindingId: row.bindingId,
      replayedAt
    });

    this.emitSseForParticipant(participant, row.bindingId, result, "replay");
    return result;
  }

  async pruneOperationalHistory(olderThanIso: string): Promise<RetentionPruneSummary> {
    return this.ledger.pruneCompletedHistory(olderThanIso);
  }

  private async safeDispatch(
    participant: RegisteredBackendParticipant,
    principal: PrincipalContext,
    cmd: { readonly bindingId: string; readonly targetId?: string; readonly payload: JsonObj }
  ): Promise<
    | { readonly ok: true; readonly result: Extract<ExecutionResult, { ok: true }> }
    | { readonly ok: false; readonly code: string; readonly message: string }
  > {
    try {
      const res = await participant.runAsSystemPrincipal(principal, () =>
        participant.machine.dispatch(cmd)
      );
      if (!res.ok) {
        return { ok: false, code: res.code, message: res.message };
      }
      return { ok: true, result: res };
    } catch (err) {
      return {
        ok: false,
        code: "ADAPTER_EXCEPTION",
        message: err instanceof Error ? err.message : String(err)
      };
    }
  }

  private emitSseForParticipant(
    participant: RegisteredBackendParticipant,
    bindingId: string,
    result: Extract<ExecutionResult, { ok: true }>,
    source: "timer" | "saga" | "replay"
  ): void {
    if (!this.sseHub) return;
    const binding = participant.machine.skeleton.bindings[bindingId];
    const machinePlan = binding
      ? participant.machine.skeleton.machines[binding.machineId]
      : undefined;
    const stateField = machinePlan?.stateField;
    const nextState =
      stateField && typeof result.data[stateField] === "string"
        ? String(result.data[stateField])
        : undefined;

    this.sseHub.broadcastMutation({
      moduleId: participant.machine.skeleton.moduleId,
      bindingId,
      modelId: binding?.modelId ?? "",
      aggregateId: result.id,
      version: result.version,
      state: nextState,
      source
    });
  }
}
