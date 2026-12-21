import type { DatabaseSync } from "node:sqlite";
import { getPathValue } from "../../kernel/json-logic.js";
import type { EffectMetadata, EffectOutPort, PrincipalContext } from "../../kernel/ports.js";
import type { SkeletonMachine } from "../../kernel/skeleton-machine.js";
import type { JsonObj } from "../../kernel/skeleton-types.js";
import type { BackendExternalOpenApiAdapter } from "./external-openapi-adapter.js";
import { generateUuidV7 } from "./runtime-context.js";
import type { TransactionalOutboxEffectAdapter } from "./sqlite-store-and-outbox.js";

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
              AND "cancelled_at" IS NULL`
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
      firedAt: r["fired_at"] ? String(r["fired_at"]) : null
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

  constructor(private readonly db: DatabaseSync) {}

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

      await participant.runAsSystemPrincipal(sysPrincipal, async () => {
        await participant.machine.dispatch({
          bindingId,
          targetId,
          payload: {}
        });
      });

      this.db
        .prepare(`UPDATE "usm_timers" SET "fired_at" = ? WHERE "id" = ?`)
        .run(asOfIsoTimestamp, timerPk);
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
          ORDER BY "created_at" ASC`
      )
      .all() as Record<string, unknown>[];

    let relayedCount = 0;

    for (const evRow of pendingEvents) {
      const outboxId = String(evRow["id"]);
      const eventName = String(evRow["event_name"]);
      const payload = JSON.parse(String(evRow["payload_json"])) as JsonObj;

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

          // Unwrap `{ entity, diff }` envelope seamlessly if requestDelta expects flat entity fields,
          // while also keeping `entity.*` & `diff.*` accessible for dotted renames!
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

          await participant.runAsSystemPrincipal(sysPrincipal, async () => {
            await participant.machine.dispatch({
              bindingId: trig.bindingId,
              targetId,
              payload: mergedEventInput
            });
          });

          this.db
            .prepare(
              `INSERT INTO "usm_processed_events" (
                "dedup_key", "outbox_id", "target_module", "binding_id", "processed_at"
              ) VALUES (?, ?, ?, ?, ?)`
            )
            .run(dedupKey, outboxId, targetModuleId, trig.bindingId, asOfIsoTimestamp);
        }
      }

      this.db
        .prepare(`UPDATE "usm_outbox" SET "published_at" = ? WHERE "id" = ?`)
        .run(asOfIsoTimestamp, outboxId);
      relayedCount += 1;
    }

    return relayedCount;
  }
}
