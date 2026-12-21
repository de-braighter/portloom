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
    private readonly externalAdapter?: BackendExternalOpenApiAdapter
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
  private readonly maxAttempts: number;
  private readonly sseHub?: UsmSseLivePushHub;

  constructor(
    private readonly db: DatabaseSync,
    options?: {
      readonly maxAttempts?: number;
      readonly sseHub?: UsmSseLivePushHub;
    }
  ) {
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.sseHub = options?.sseHub;
  }

  registerModule(participant: RegisteredBackendParticipant): this {
    this.participants.set(participant.machine.skeleton.moduleId, participant);
    return this;
  }

  async processDueTimers(asOfIsoTimestamp: string): Promise<number> {
    const dueRows = this.db
      .prepare(
        `SELECT *
           FROM "usm_timers"
          WHERE "fired_at" IS NULL
            AND "cancelled_at" IS NULL
            AND "quarantined_at" IS NULL
            AND "due_at" <= ?
          ORDER BY "due_at" ASC`
      )
      .all(asOfIsoTimestamp) as Record<string, unknown>[];

    let firedCount = 0;
    for (const row of dueRows) {
      const timerPk = String(row["id"]);
      const moduleId = String(row["module_id"]);
      const bindingId = String(row["binding_id"]);
      const targetId = String(row["aggregate_id"]);
      const participant = this.participants.get(moduleId);
      if (!participant) continue;

      const sysPrincipal: PrincipalContext = {
        subject: `system:timer:${String(row["timer_id"])}`,
        roles: ["SYSTEM_TIMER"],
        claims: {}
      };

      const dispatchOutcome = await this.safeDispatch(participant, sysPrincipal, {
        bindingId,
        targetId,
        payload: {}
      });

      const nextAttempts = Number(row["attempt_count"] ?? 0) + 1;

      if (!dispatchOutcome.ok) {
        const errSummary = `${dispatchOutcome.code}: ${dispatchOutcome.message}`;
        if (nextAttempts >= this.maxAttempts) {
          this.insertDeadLetter({
            sourceKind: "timer",
            sourceId: timerPk,
            moduleId,
            bindingId,
            targetId,
            payload: {},
            errorCode: dispatchOutcome.code,
            errorMessage: dispatchOutcome.message,
            attempts: nextAttempts,
            quarantinedAt: asOfIsoTimestamp
          });
          this.db
            .prepare(
              `UPDATE "usm_timers"
                  SET "attempt_count" = ?, "last_error" = ?, "quarantined_at" = ?
                WHERE "id" = ?`
            )
            .run(nextAttempts, errSummary, asOfIsoTimestamp, timerPk);
        } else {
          this.db
            .prepare(
              `UPDATE "usm_timers"
                  SET "attempt_count" = ?, "last_error" = ?
                WHERE "id" = ?`
            )
            .run(nextAttempts, errSummary, timerPk);
        }
        continue;
      }

      this.db
        .prepare(
          `UPDATE "usm_timers"
              SET "fired_at" = ?, "attempt_count" = ?, "last_error" = NULL
            WHERE "id" = ?`
        )
        .run(asOfIsoTimestamp, nextAttempts, timerPk);

      this.emitSseForParticipant(participant, bindingId, dispatchOutcome.result, "timer");
      firedCount += 1;
    }
    return firedCount;
  }

  async relayOutboxEvents(asOfIsoTimestamp = new Date().toISOString()): Promise<number> {
    const pendingEvents = this.db
      .prepare(
        `SELECT *
           FROM "usm_outbox"
          WHERE "published_at" IS NULL
            AND "quarantined_at" IS NULL
          ORDER BY "created_at" ASC`
      )
      .all() as Record<string, unknown>[];

    let relayedCount = 0;

    for (const evRow of pendingEvents) {
      const outboxId = String(evRow["id"]);
      const eventName = String(evRow["event_name"]);
      const payload = JSON.parse(String(evRow["payload_json"])) as JsonObj;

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
          const alreadyProcessed = this.db
            .prepare(`SELECT 1 FROM "usm_processed_events" WHERE "dedup_key" = ?`)
            .get(dedupKey);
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

          this.db
            .prepare(
              `INSERT INTO "usm_processed_events" (
                "dedup_key", "outbox_id", "target_module", "binding_id", "processed_at"
              ) VALUES (?, ?, ?, ?, ?)`
            )
            .run(dedupKey, outboxId, targetModuleId, trig.bindingId, asOfIsoTimestamp);

          this.emitSseForParticipant(participant, trig.bindingId, outcome.result, "saga");
        }
      }

      const nextAttempts = Number(evRow["attempt_count"] ?? 0) + 1;

      if (lastFailure) {
        const errSummary = `${lastFailure.code}: ${lastFailure.message}`;
        if (nextAttempts >= this.maxAttempts) {
          this.insertDeadLetter({
            sourceKind: "outbox",
            sourceId: outboxId,
            moduleId: lastFailure.moduleId,
            bindingId: lastFailure.bindingId,
            targetId: lastFailure.targetId,
            payload: lastFailure.payload,
            errorCode: lastFailure.code,
            errorMessage: lastFailure.message,
            attempts: nextAttempts,
            quarantinedAt: asOfIsoTimestamp
          });
          this.db
            .prepare(
              `UPDATE "usm_outbox"
                  SET "attempt_count" = ?, "last_error" = ?, "quarantined_at" = ?
                WHERE "id" = ?`
            )
            .run(nextAttempts, errSummary, asOfIsoTimestamp, outboxId);
        } else {
          this.db
            .prepare(
              `UPDATE "usm_outbox"
                  SET "attempt_count" = ?, "last_error" = ?
                WHERE "id" = ?`
            )
            .run(nextAttempts, errSummary, outboxId);
        }
        continue;
      }

      this.db
        .prepare(
          `UPDATE "usm_outbox"
              SET "published_at" = ?, "attempt_count" = ?, "last_error" = NULL
            WHERE "id" = ?`
        )
        .run(asOfIsoTimestamp, nextAttempts, outboxId);
      relayedCount += 1;
    }

    return relayedCount;
  }

  listDeadLetters(options?: { readonly includeReplayed?: boolean }): DeadLetterRecord[] {
    const sql = options?.includeReplayed
      ? `SELECT * FROM "usm_dead_letters" ORDER BY "quarantined_at" ASC`
      : `SELECT * FROM "usm_dead_letters" WHERE "replayed_at" IS NULL ORDER BY "quarantined_at" ASC`;
    const rows = this.db.prepare(sql).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r["id"]),
      sourceKind: String(r["source_kind"]) as "timer" | "outbox" | "kafka",
      sourceId: String(r["source_id"]),
      moduleId: String(r["module_id"]),
      bindingId: String(r["binding_id"]),
      ...(r["target_id"] !== null && r["target_id"] !== undefined
        ? { targetId: String(r["target_id"]) }
        : {}),
      payload: JSON.parse(String(r["payload_json"])) as JsonObj,
      errorCode: String(r["error_code"]),
      errorMessage: String(r["error_message"]),
      attempts: Number(r["attempts"]),
      quarantinedAt: String(r["quarantined_at"]),
      replayedAt: r["replayed_at"] ? String(r["replayed_at"]) : null
    }));
  }

  async replayDeadLetter(
    deadLetterId: string,
    replayedAt = new Date().toISOString()
  ): Promise<ExecutionResult> {
    const row = this.db
      .prepare(`SELECT * FROM "usm_dead_letters" WHERE "id" = ?`)
      .get(deadLetterId) as Record<string, unknown> | undefined;

    if (!row) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `Dead-letter record '${deadLetterId}' not found`
      };
    }

    const moduleId = String(row["module_id"]);
    const bindingId = String(row["binding_id"]);
    const targetId =
      row["target_id"] !== null && row["target_id"] !== undefined
        ? String(row["target_id"])
        : undefined;
    const payload = JSON.parse(String(row["payload_json"])) as JsonObj;
    const sourceKind = String(row["source_kind"]) as "timer" | "outbox" | "kafka";
    const sourceId = String(row["source_id"]);

    const participant = this.participants.get(moduleId);
    if (!participant) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `Target module '${moduleId}' is not registered in orchestrator`
      };
    }

    const sysPrincipal: PrincipalContext = {
      subject: `system:dlq-replay:${deadLetterId}`,
      roles: ["SYSTEM_DLQ_REPLAY", "SYSTEM_TIMER", "SYSTEM_EVENT"],
      claims: {}
    };

    const result = await participant.runAsSystemPrincipal(sysPrincipal, () =>
      participant.machine.dispatch({
        bindingId,
        targetId,
        payload
      })
    );

    if (!result.ok) {
      return result;
    }

    this.db
      .prepare(`UPDATE "usm_dead_letters" SET "replayed_at" = ? WHERE "id" = ?`)
      .run(replayedAt, deadLetterId);

    if (sourceKind === "timer") {
      this.db
        .prepare(
          `UPDATE "usm_timers"
              SET "fired_at" = ?, "quarantined_at" = NULL, "last_error" = NULL
            WHERE "id" = ?`
        )
        .run(replayedAt, sourceId);
    } else if (sourceKind === "kafka") {
      const dedupKey = `kafka::${sourceId}::${moduleId}::${bindingId}`;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO "usm_processed_events" (
            "dedup_key", "outbox_id", "target_module", "binding_id", "processed_at"
          ) VALUES (?, ?, ?, ?, ?)`
        )
        .run(dedupKey, sourceId, moduleId, bindingId, replayedAt);
    } else {
      const dedupKey = `${sourceId}::${moduleId}::${bindingId}`;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO "usm_processed_events" (
            "dedup_key", "outbox_id", "target_module", "binding_id", "processed_at"
          ) VALUES (?, ?, ?, ?, ?)`
        )
        .run(dedupKey, sourceId, moduleId, bindingId, replayedAt);

      this.db
        .prepare(
          `UPDATE "usm_outbox"
              SET "published_at" = ?, "quarantined_at" = NULL, "last_error" = NULL
            WHERE "id" = ?`
        )
        .run(replayedAt, sourceId);
    }

    this.emitSseForParticipant(participant, bindingId, result, "replay");
    return result;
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

  private insertDeadLetter(entry: {
    readonly sourceKind: "timer" | "outbox";
    readonly sourceId: string;
    readonly moduleId: string;
    readonly bindingId: string;
    readonly targetId?: string;
    readonly payload: JsonObj;
    readonly errorCode: string;
    readonly errorMessage: string;
    readonly attempts: number;
    readonly quarantinedAt: string;
  }): string {
    const id = generateUuidV7();
    this.db
      .prepare(
        `INSERT INTO "usm_dead_letters" (
          "id", "source_kind", "source_id", "module_id", "binding_id", "target_id",
          "payload_json", "error_code", "error_message", "attempts", "quarantined_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        entry.sourceKind,
        entry.sourceId,
        entry.moduleId,
        entry.bindingId,
        entry.targetId ?? null,
        JSON.stringify(entry.payload),
        entry.errorCode,
        entry.errorMessage,
        entry.attempts,
        entry.quarantinedAt
      );
    return id;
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
