import type { DatabaseSync } from "node:sqlite";
import type { EffectMetadata, EffectOutPort } from "../../kernel/ports.js";
import type { JsonObj } from "../../kernel/skeleton-types.js";
import type { DeadLetterRecord, StoredTimerRecord } from "./event-and-timer-worker.js";
import type { BackendExternalOpenApiAdapter } from "./external-openapi-adapter.js";
import type {
  IdempotencyClaimResult,
  IdempotencyRecord,
  IdempotencyStorePort
} from "./openapi-http-server.js";
import type {
  PgPoolLike,
  PostgresTransactionalOutboxAdapter,
  PostgresUnitOfWorkAdapter
} from "./postgres-jsonb-store.js";
import { generateUuidV7 } from "./runtime-context.js";

function quotePg(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe PostgreSQL identifier '${ident}'`);
  }
  return `"${ident}"`;
}

export interface OperationalOutboxRow {
  readonly id: string;
  readonly eventName: string;
  readonly moduleId: string;
  readonly aggregateModel: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly principalSubject: string;
  readonly payload: JsonObj;
  readonly createdAt: string;
  readonly attemptCount: number;
}

export interface RetentionPruneSummary {
  readonly outboxDeleted: number;
  readonly timersDeleted: number;
  readonly processedEventsDeleted: number;
  readonly idempotencyKeysDeleted: number;
  readonly replayedDeadLettersDeleted: number;
}

export type ClaimedWorkDisposition =
  | { readonly action: "COMPLETE" }
  | { readonly action: "SKIP" }
  | {
      readonly action: "RETRY";
      readonly nextAttempts: number;
      readonly errorSummary: string;
    }
  | {
      readonly action: "QUARANTINE";
      readonly nextAttempts: number;
      readonly errorCode: string;
      readonly errorMessage: string;
      readonly deadLetterModuleId: string;
      readonly deadLetterBindingId: string;
      readonly deadLetterTargetId?: string;
      readonly deadLetterPayload: JsonObj;
    };

export interface OperationalLedgerPort {
  readonly isOperationalLedger: true;

  listTimers(): Promise<StoredTimerRecord[]> | StoredTimerRecord[];

  runDueTimersBatch(
    asOfIsoTimestamp: string,
    batchSize: number,
    processor: (timer: StoredTimerRecord) => Promise<ClaimedWorkDisposition>
  ): Promise<number>;

  runPendingOutboxBatch(
    asOfIsoTimestamp: string,
    batchSize: number,
    moduleIdFilter: string | undefined,
    processor: (row: OperationalOutboxRow) => Promise<ClaimedWorkDisposition>
  ): Promise<number>;

  hasProcessedEvent(dedupKey: string): Promise<boolean> | boolean;

  recordProcessedEvent(entry: {
    readonly dedupKey: string;
    readonly outboxId: string;
    readonly targetModule: string;
    readonly bindingId: string;
    readonly processedAt: string;
  }): Promise<boolean> | boolean;

  insertDeadLetter(entry: {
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
  }): Promise<string> | string;

  listDeadLetters(options?: {
    readonly includeReplayed?: boolean;
  }): Promise<DeadLetterRecord[]> | DeadLetterRecord[];

  getDeadLetter(deadLetterId: string): Promise<DeadLetterRecord | null> | DeadLetterRecord | null;

  markDeadLetterReplayed(entry: {
    readonly deadLetterId: string;
    readonly sourceKind: "timer" | "outbox" | "kafka";
    readonly sourceId: string;
    readonly moduleId: string;
    readonly bindingId: string;
    readonly replayedAt: string;
  }): Promise<void> | void;

  pruneCompletedHistory(olderThanIso: string): Promise<RetentionPruneSummary>;
}

export function isOperationalLedgerPort(
  candidate: DatabaseSync | OperationalLedgerPort
): candidate is OperationalLedgerPort {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    (candidate as OperationalLedgerPort).isOperationalLedger === true
  );
}

export function toOperationalLedger(
  dbOrLedger: DatabaseSync | OperationalLedgerPort
): OperationalLedgerPort {
  return isOperationalLedgerPort(dbOrLedger)
    ? dbOrLedger
    : new SqliteOperationalLedger(dbOrLedger);
}

/**
 * Single-node SQLite implementation of OperationalLedgerPort.
 */
export class SqliteOperationalLedger implements OperationalLedgerPort {
  public readonly isOperationalLedger = true as const;

  constructor(private readonly db: DatabaseSync) {}

  listTimers(): StoredTimerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM "usm_timers" ORDER BY "due_at" ASC`)
      .all() as Record<string, unknown>[];
    return rows.map(hydrateTimerRow);
  }

  async runDueTimersBatch(
    asOfIsoTimestamp: string,
    batchSize: number,
    processor: (timer: StoredTimerRecord) => Promise<ClaimedWorkDisposition>
  ): Promise<number> {
    const dueRows = this.db
      .prepare(
        `SELECT *
           FROM "usm_timers"
          WHERE "fired_at" IS NULL
            AND "cancelled_at" IS NULL
            AND "quarantined_at" IS NULL
            AND "due_at" <= ?
          ORDER BY "due_at" ASC
          LIMIT ?`
      )
      .all(asOfIsoTimestamp, batchSize) as Record<string, unknown>[];

    let completed = 0;
    for (const raw of dueRows) {
      const timer = hydrateTimerRow(raw);
      const disp = await processor(timer);
      if (disp.action === "SKIP") continue;
      if (disp.action === "COMPLETE") {
        this.db
          .prepare(
            `UPDATE "usm_timers"
                SET "fired_at" = ?, "attempt_count" = ?, "last_error" = NULL
              WHERE "id" = ?`
          )
          .run(asOfIsoTimestamp, timer.attemptCount + 1, timer.id);
        completed += 1;
      } else if (disp.action === "RETRY") {
        this.db
          .prepare(`UPDATE "usm_timers" SET "attempt_count" = ?, "last_error" = ? WHERE "id" = ?`)
          .run(disp.nextAttempts, disp.errorSummary, timer.id);
      } else if (disp.action === "QUARANTINE") {
        this.insertDeadLetter({
          sourceKind: "timer",
          sourceId: timer.id,
          moduleId: disp.deadLetterModuleId,
          bindingId: disp.deadLetterBindingId,
          targetId: disp.deadLetterTargetId,
          payload: disp.deadLetterPayload,
          errorCode: disp.errorCode,
          errorMessage: disp.errorMessage,
          attempts: disp.nextAttempts,
          quarantinedAt: asOfIsoTimestamp
        });
        this.db
          .prepare(
            `UPDATE "usm_timers"
                SET "attempt_count" = ?, "last_error" = ?, "quarantined_at" = ?
              WHERE "id" = ?`
          )
          .run(
            disp.nextAttempts,
            `${disp.errorCode}: ${disp.errorMessage}`,
            asOfIsoTimestamp,
            timer.id
          );
      }
    }
    return completed;
  }

  async runPendingOutboxBatch(
    asOfIsoTimestamp: string,
    batchSize: number,
    moduleIdFilter: string | undefined,
    processor: (row: OperationalOutboxRow) => Promise<ClaimedWorkDisposition>
  ): Promise<number> {
    const rows = (
      moduleIdFilter
        ? this.db
            .prepare(
              `SELECT *
                 FROM "usm_outbox"
                WHERE "published_at" IS NULL
                  AND "quarantined_at" IS NULL
                  AND "module_id" = ?
                ORDER BY "created_at" ASC
                LIMIT ?`
            )
            .all(moduleIdFilter, batchSize)
        : this.db
            .prepare(
              `SELECT *
                 FROM "usm_outbox"
                WHERE "published_at" IS NULL
                  AND "quarantined_at" IS NULL
                ORDER BY "created_at" ASC
                LIMIT ?`
            )
            .all(batchSize)
    ) as Record<string, unknown>[];

    let completed = 0;
    for (const raw of rows) {
      const row = hydrateOutboxRow(raw);
      const disp = await processor(row);
      if (disp.action === "SKIP") continue;
      if (disp.action === "COMPLETE") {
        this.db
          .prepare(
            `UPDATE "usm_outbox"
                SET "published_at" = ?, "attempt_count" = ?, "last_error" = NULL
              WHERE "id" = ?`
          )
          .run(asOfIsoTimestamp, row.attemptCount + 1, row.id);
        completed += 1;
      } else if (disp.action === "RETRY") {
        this.db
          .prepare(`UPDATE "usm_outbox" SET "attempt_count" = ?, "last_error" = ? WHERE "id" = ?`)
          .run(disp.nextAttempts, disp.errorSummary, row.id);
      } else if (disp.action === "QUARANTINE") {
        this.insertDeadLetter({
          sourceKind: "outbox",
          sourceId: row.id,
          moduleId: disp.deadLetterModuleId,
          bindingId: disp.deadLetterBindingId,
          targetId: disp.deadLetterTargetId,
          payload: disp.deadLetterPayload,
          errorCode: disp.errorCode,
          errorMessage: disp.errorMessage,
          attempts: disp.nextAttempts,
          quarantinedAt: asOfIsoTimestamp
        });
        this.db
          .prepare(
            `UPDATE "usm_outbox"
                SET "attempt_count" = ?, "last_error" = ?, "quarantined_at" = ?
              WHERE "id" = ?`
          )
          .run(
            disp.nextAttempts,
            `${disp.errorCode}: ${disp.errorMessage}`,
            asOfIsoTimestamp,
            row.id
          );
      }
    }
    return completed;
  }

  hasProcessedEvent(dedupKey: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM "usm_processed_events" WHERE "dedup_key" = ?`)
      .get(dedupKey);
    return Boolean(row);
  }

  recordProcessedEvent(entry: {
    readonly dedupKey: string;
    readonly outboxId: string;
    readonly targetModule: string;
    readonly bindingId: string;
    readonly processedAt: string;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO "usm_processed_events" (
          "dedup_key", "outbox_id", "target_module", "binding_id", "processed_at"
        ) VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        entry.dedupKey,
        entry.outboxId,
        entry.targetModule,
        entry.bindingId,
        entry.processedAt
      );
    return Number(res.changes) > 0;
  }

  insertDeadLetter(entry: {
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

  listDeadLetters(options?: { readonly includeReplayed?: boolean }): DeadLetterRecord[] {
    const sql = options?.includeReplayed
      ? `SELECT * FROM "usm_dead_letters" ORDER BY "quarantined_at" ASC`
      : `SELECT * FROM "usm_dead_letters" WHERE "replayed_at" IS NULL ORDER BY "quarantined_at" ASC`;
    const rows = this.db.prepare(sql).all() as Record<string, unknown>[];
    return rows.map(hydrateDeadLetterRow);
  }

  getDeadLetter(deadLetterId: string): DeadLetterRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM "usm_dead_letters" WHERE "id" = ?`)
      .get(deadLetterId) as Record<string, unknown> | undefined;
    return row ? hydrateDeadLetterRow(row) : null;
  }

  markDeadLetterReplayed(entry: {
    readonly deadLetterId: string;
    readonly sourceKind: "timer" | "outbox" | "kafka";
    readonly sourceId: string;
    readonly moduleId: string;
    readonly bindingId: string;
    readonly replayedAt: string;
  }): void {
    this.db
      .prepare(`UPDATE "usm_dead_letters" SET "replayed_at" = ? WHERE "id" = ?`)
      .run(entry.replayedAt, entry.deadLetterId);

    if (entry.sourceKind === "timer") {
      this.db
        .prepare(
          `UPDATE "usm_timers"
              SET "fired_at" = ?, "quarantined_at" = NULL, "last_error" = NULL
            WHERE "id" = ?`
        )
        .run(entry.replayedAt, entry.sourceId);
    } else if (entry.sourceKind === "kafka") {
      this.recordProcessedEvent({
        dedupKey: `kafka::${entry.sourceId}::${entry.moduleId}::${entry.bindingId}`,
        outboxId: entry.sourceId,
        targetModule: entry.moduleId,
        bindingId: entry.bindingId,
        processedAt: entry.replayedAt
      });
    } else {
      this.recordProcessedEvent({
        dedupKey: `${entry.sourceId}::${entry.moduleId}::${entry.bindingId}`,
        outboxId: entry.sourceId,
        targetModule: entry.moduleId,
        bindingId: entry.bindingId,
        processedAt: entry.replayedAt
      });
      this.db
        .prepare(
          `UPDATE "usm_outbox"
              SET "published_at" = ?, "quarantined_at" = NULL, "last_error" = NULL
            WHERE "id" = ?`
        )
        .run(entry.replayedAt, entry.sourceId);
    }
  }

  async pruneCompletedHistory(olderThanIso: string): Promise<RetentionPruneSummary> {
    const obx = this.db
      .prepare(
        `DELETE FROM "usm_outbox" WHERE "published_at" IS NOT NULL AND "published_at" < ?`
      )
      .run(olderThanIso);
    const tmr = this.db
      .prepare(
        `DELETE FROM "usm_timers"
          WHERE ("fired_at" IS NOT NULL AND "fired_at" < ?)
             OR ("cancelled_at" IS NOT NULL AND "cancelled_at" < ?)`
      )
      .run(olderThanIso, olderThanIso);
    const proc = this.db
      .prepare(`DELETE FROM "usm_processed_events" WHERE "processed_at" < ?`)
      .run(olderThanIso);
    const idem = this.db
      .prepare(
        `DELETE FROM "usm_idempotency_keys" WHERE "status_code" > 0 AND "created_at" < ?`
      )
      .run(olderThanIso);
    const dlq = this.db
      .prepare(
        `DELETE FROM "usm_dead_letters" WHERE "replayed_at" IS NOT NULL AND "replayed_at" < ?`
      )
      .run(olderThanIso);

    return {
      outboxDeleted: Number(obx.changes),
      timersDeleted: Number(tmr.changes),
      processedEventsDeleted: Number(proc.changes),
      idempotencyKeysDeleted: Number(idem.changes),
      replayedDeadLettersDeleted: Number(dlq.changes)
    };
  }
}

/**
 * Multi-Pod PostgreSQL implementation of OperationalLedgerPort using
 * `FOR UPDATE SKIP LOCKED` for contention-free horizontal worker scaling across K8s pods.
 */
export class PostgresOperationalLedger implements OperationalLedgerPort {
  public readonly isOperationalLedger = true as const;
  private readonly qSchema: string;

  constructor(
    private readonly pool: PgPoolLike,
    schemaName = "public"
  ) {
    this.qSchema = quotePg(schemaName);
  }

  async listTimers(): Promise<StoredTimerRecord[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM ${this.qSchema}."usm_timers" ORDER BY "due_at" ASC`
    );
    return res.rows.map(hydrateTimerRow);
  }

  async runDueTimersBatch(
    asOfIsoTimestamp: string,
    batchSize: number,
    processor: (timer: StoredTimerRecord) => Promise<ClaimedWorkDisposition>
  ): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const claimed = await client.query<Record<string, unknown>>(
        `SELECT *
           FROM ${this.qSchema}."usm_timers"
          WHERE "fired_at" IS NULL
            AND "cancelled_at" IS NULL
            AND "quarantined_at" IS NULL
            AND "due_at" <= $1::timestamptz
          ORDER BY "due_at" ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED`,
        [asOfIsoTimestamp, batchSize]
      );

      let completed = 0;
      for (const raw of claimed.rows) {
        const timer = hydrateTimerRow(raw);
        const disp = await processor(timer);
        if (disp.action === "SKIP") continue;

        if (disp.action === "COMPLETE") {
          await client.query(
            `UPDATE ${this.qSchema}."usm_timers"
                SET "fired_at" = $1::timestamptz, "attempt_count" = $2, "last_error" = NULL
              WHERE "id" = $3`,
            [asOfIsoTimestamp, timer.attemptCount + 1, timer.id]
          );
          completed += 1;
        } else if (disp.action === "RETRY") {
          await client.query(
            `UPDATE ${this.qSchema}."usm_timers"
                SET "attempt_count" = $1, "last_error" = $2
              WHERE "id" = $3`,
            [disp.nextAttempts, disp.errorSummary, timer.id]
          );
        } else if (disp.action === "QUARANTINE") {
          await client.query(
            `INSERT INTO ${this.qSchema}."usm_dead_letters" (
              "id", "source_kind", "source_id", "module_id", "binding_id", "target_id",
              "payload", "error_code", "error_message", "attempts", "quarantined_at"
            ) VALUES ($1, 'timer', $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::timestamptz)`,
            [
              generateUuidV7(),
              timer.id,
              disp.deadLetterModuleId,
              disp.deadLetterBindingId,
              disp.deadLetterTargetId ?? null,
              JSON.stringify(disp.deadLetterPayload),
              disp.errorCode,
              disp.errorMessage,
              disp.nextAttempts,
              asOfIsoTimestamp
            ]
          );
          await client.query(
            `UPDATE ${this.qSchema}."usm_timers"
                SET "attempt_count" = $1, "last_error" = $2, "quarantined_at" = $3::timestamptz
              WHERE "id" = $4`,
            [
              disp.nextAttempts,
              `${disp.errorCode}: ${disp.errorMessage}`,
              asOfIsoTimestamp,
              timer.id
            ]
          );
        }
      }

      await client.query("COMMIT");
      return completed;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async runPendingOutboxBatch(
    asOfIsoTimestamp: string,
    batchSize: number,
    moduleIdFilter: string | undefined,
    processor: (row: OperationalOutboxRow) => Promise<ClaimedWorkDisposition>
  ): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const claimed = moduleIdFilter
        ? await client.query<Record<string, unknown>>(
            `SELECT *
               FROM ${this.qSchema}."usm_outbox"
              WHERE "published_at" IS NULL
                AND "quarantined_at" IS NULL
                AND "module_id" = $1
              ORDER BY "created_at" ASC
              LIMIT $2
              FOR UPDATE SKIP LOCKED`,
            [moduleIdFilter, batchSize]
          )
        : await client.query<Record<string, unknown>>(
            `SELECT *
               FROM ${this.qSchema}."usm_outbox"
              WHERE "published_at" IS NULL
                AND "quarantined_at" IS NULL
              ORDER BY "created_at" ASC
              LIMIT $1
              FOR UPDATE SKIP LOCKED`,
            [batchSize]
          );

      let completed = 0;
      for (const raw of claimed.rows) {
        const row = hydrateOutboxRow(raw);
        const disp = await processor(row);
        if (disp.action === "SKIP") continue;

        if (disp.action === "COMPLETE") {
          await client.query(
            `UPDATE ${this.qSchema}."usm_outbox"
                SET "published_at" = $1::timestamptz, "attempt_count" = $2, "last_error" = NULL
              WHERE "id" = $3`,
            [asOfIsoTimestamp, row.attemptCount + 1, row.id]
          );
          completed += 1;
        } else if (disp.action === "RETRY") {
          await client.query(
            `UPDATE ${this.qSchema}."usm_outbox"
                SET "attempt_count" = $1, "last_error" = $2
              WHERE "id" = $3`,
            [disp.nextAttempts, disp.errorSummary, row.id]
          );
        } else if (disp.action === "QUARANTINE") {
          await client.query(
            `INSERT INTO ${this.qSchema}."usm_dead_letters" (
              "id", "source_kind", "source_id", "module_id", "binding_id", "target_id",
              "payload", "error_code", "error_message", "attempts", "quarantined_at"
            ) VALUES ($1, 'outbox', $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::timestamptz)`,
            [
              generateUuidV7(),
              row.id,
              disp.deadLetterModuleId,
              disp.deadLetterBindingId,
              disp.deadLetterTargetId ?? null,
              JSON.stringify(disp.deadLetterPayload),
              disp.errorCode,
              disp.errorMessage,
              disp.nextAttempts,
              asOfIsoTimestamp
            ]
          );
          await client.query(
            `UPDATE ${this.qSchema}."usm_outbox"
                SET "attempt_count" = $1, "last_error" = $2, "quarantined_at" = $3::timestamptz
              WHERE "id" = $4`,
            [
              disp.nextAttempts,
              `${disp.errorCode}: ${disp.errorMessage}`,
              asOfIsoTimestamp,
              row.id
            ]
          );
        }
      }

      await client.query("COMMIT");
      return completed;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async hasProcessedEvent(dedupKey: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM ${this.qSchema}."usm_processed_events" WHERE "dedup_key" = $1`,
      [dedupKey]
    );
    return res.rows.length > 0;
  }

  async recordProcessedEvent(entry: {
    readonly dedupKey: string;
    readonly outboxId: string;
    readonly targetModule: string;
    readonly bindingId: string;
    readonly processedAt: string;
  }): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO ${this.qSchema}."usm_processed_events" (
        "dedup_key", "outbox_id", "target_module", "binding_id", "processed_at"
      ) VALUES ($1, $2, $3, $4, $5::timestamptz)
      ON CONFLICT ("dedup_key") DO NOTHING`,
      [
        entry.dedupKey,
        entry.outboxId,
        entry.targetModule,
        entry.bindingId,
        entry.processedAt
      ]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async insertDeadLetter(entry: {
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
  }): Promise<string> {
    const id = generateUuidV7();
    await this.pool.query(
      `INSERT INTO ${this.qSchema}."usm_dead_letters" (
        "id", "source_kind", "source_id", "module_id", "binding_id", "target_id",
        "payload", "error_code", "error_message", "attempts", "quarantined_at"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::timestamptz)`,
      [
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
      ]
    );
    return id;
  }

  async listDeadLetters(options?: {
    readonly includeReplayed?: boolean;
  }): Promise<DeadLetterRecord[]> {
    const sql = options?.includeReplayed
      ? `SELECT * FROM ${this.qSchema}."usm_dead_letters" ORDER BY "quarantined_at" ASC`
      : `SELECT * FROM ${this.qSchema}."usm_dead_letters" WHERE "replayed_at" IS NULL ORDER BY "quarantined_at" ASC`;
    const res = await this.pool.query<Record<string, unknown>>(sql);
    return res.rows.map(hydrateDeadLetterRow);
  }

  async getDeadLetter(deadLetterId: string): Promise<DeadLetterRecord | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM ${this.qSchema}."usm_dead_letters" WHERE "id" = $1`,
      [deadLetterId]
    );
    return res.rows[0] ? hydrateDeadLetterRow(res.rows[0]) : null;
  }

  async markDeadLetterReplayed(entry: {
    readonly deadLetterId: string;
    readonly sourceKind: "timer" | "outbox" | "kafka";
    readonly sourceId: string;
    readonly moduleId: string;
    readonly bindingId: string;
    readonly replayedAt: string;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.qSchema}."usm_dead_letters" SET "replayed_at" = $1::timestamptz WHERE "id" = $2`,
      [entry.replayedAt, entry.deadLetterId]
    );

    if (entry.sourceKind === "timer") {
      await this.pool.query(
        `UPDATE ${this.qSchema}."usm_timers"
            SET "fired_at" = $1::timestamptz, "quarantined_at" = NULL, "last_error" = NULL
          WHERE "id" = $2`,
        [entry.replayedAt, entry.sourceId]
      );
    } else if (entry.sourceKind === "kafka") {
      await this.recordProcessedEvent({
        dedupKey: `kafka::${entry.sourceId}::${entry.moduleId}::${entry.bindingId}`,
        outboxId: entry.sourceId,
        targetModule: entry.moduleId,
        bindingId: entry.bindingId,
        processedAt: entry.replayedAt
      });
    } else {
      await this.recordProcessedEvent({
        dedupKey: `${entry.sourceId}::${entry.moduleId}::${entry.bindingId}`,
        outboxId: entry.sourceId,
        targetModule: entry.moduleId,
        bindingId: entry.bindingId,
        processedAt: entry.replayedAt
      });
      await this.pool.query(
        `UPDATE ${this.qSchema}."usm_outbox"
            SET "published_at" = $1::timestamptz, "quarantined_at" = NULL, "last_error" = NULL
          WHERE "id" = $2`,
        [entry.replayedAt, entry.sourceId]
      );
    }
  }

  async pruneCompletedHistory(olderThanIso: string): Promise<RetentionPruneSummary> {
    const obx = await this.pool.query(
      `DELETE FROM ${this.qSchema}."usm_outbox"
        WHERE "published_at" IS NOT NULL AND "published_at" < $1::timestamptz`,
      [olderThanIso]
    );
    const tmr = await this.pool.query(
      `DELETE FROM ${this.qSchema}."usm_timers"
        WHERE ("fired_at" IS NOT NULL AND "fired_at" < $1::timestamptz)
           OR ("cancelled_at" IS NOT NULL AND "cancelled_at" < $1::timestamptz)`,
      [olderThanIso]
    );
    const proc = await this.pool.query(
      `DELETE FROM ${this.qSchema}."usm_processed_events"
        WHERE "processed_at" < $1::timestamptz`,
      [olderThanIso]
    );
    const idem = await this.pool.query(
      `DELETE FROM ${this.qSchema}."usm_idempotency_keys"
        WHERE "status_code" > 0 AND "created_at" < $1::timestamptz`,
      [olderThanIso]
    );
    const dlq = await this.pool.query(
      `DELETE FROM ${this.qSchema}."usm_dead_letters"
        WHERE "replayed_at" IS NOT NULL AND "replayed_at" < $1::timestamptz`,
      [olderThanIso]
    );

    return {
      outboxDeleted: obx.rowCount ?? 0,
      timersDeleted: tmr.rowCount ?? 0,
      processedEventsDeleted: proc.rowCount ?? 0,
      idempotencyKeysDeleted: idem.rowCount ?? 0,
      replayedDeadLettersDeleted: dlq.rowCount ?? 0
    };
  }
}

/**
 * Multi-Pod PostgreSQL Idempotency-Key Store (`ON CONFLICT DO NOTHING` distributed claim + lease recovery).
 */
export class PostgresIdempotencyStore implements IdempotencyStorePort {
  private readonly qSchema: string;

  constructor(
    private readonly pool: PgPoolLike,
    schemaName = "public",
    private readonly claimLeaseMs = 60_000
  ) {
    this.qSchema = quotePg(schemaName);
  }

  async get(key: string): Promise<IdempotencyRecord | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT *
         FROM ${this.qSchema}."usm_idempotency_keys"
        WHERE "idempotency_key" = $1
          AND "status_code" > 0`,
      [key]
    );
    return res.rows[0] ? hydratePgIdempotencyRow(res.rows[0]) : null;
  }

  async tryClaim(key: string, fingerprint: string, nowIso: string): Promise<IdempotencyClaimResult> {
    const inspect = async (): Promise<IdempotencyClaimResult | null> => {
      const res = await this.pool.query<Record<string, unknown>>(
        `SELECT * FROM ${this.qSchema}."usm_idempotency_keys" WHERE "idempotency_key" = $1`,
        [key]
      );
      const row = res.rows[0];
      if (!row) return null;

      if (String(row["request_fingerprint"]) !== fingerprint) {
        return { status: "MISMATCH" };
      }
      if (Number(row["status_code"]) > 0) {
        return { status: "COMPLETED", record: hydratePgIdempotencyRow(row) };
      }

      const claimedMs = Date.parse(String(row["created_at"]));
      const nowMs = Number.isFinite(Date.parse(nowIso)) ? Date.parse(nowIso) : Date.now();
      if (Number.isFinite(claimedMs) && nowMs - claimedMs > this.claimLeaseMs) {
        const takeover = await this.pool.query(
          `UPDATE ${this.qSchema}."usm_idempotency_keys"
              SET "created_at" = $1::timestamptz
            WHERE "idempotency_key" = $2
              AND "status_code" = 0`,
          [nowIso, key]
        );
        if ((takeover.rowCount ?? 0) === 1) {
          return { status: "CLAIMED" };
        }
      }
      return { status: "IN_FLIGHT" };
    };

    const pre = await inspect();
    if (pre) return pre;

    const ins = await this.pool.query(
      `INSERT INTO ${this.qSchema}."usm_idempotency_keys" (
        "idempotency_key", "request_fingerprint", "status_code", "etag_version", "response", "created_at"
      ) VALUES ($1, $2, 0, NULL, '{}'::jsonb, $3::timestamptz)
      ON CONFLICT ("idempotency_key") DO NOTHING`,
      [key, fingerprint, nowIso]
    );
    if ((ins.rowCount ?? 0) === 1) {
      return { status: "CLAIMED" };
    }
    return (await inspect()) ?? { status: "IN_FLIGHT" };
  }

  async releaseClaim(key: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.qSchema}."usm_idempotency_keys"
        WHERE "idempotency_key" = $1 AND "status_code" = 0`,
      [key]
    );
  }

  async put(record: IdempotencyRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.qSchema}."usm_idempotency_keys" (
        "idempotency_key", "request_fingerprint", "status_code", "etag_version", "response", "created_at"
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
      ON CONFLICT ("idempotency_key") DO UPDATE SET
        "request_fingerprint" = EXCLUDED."request_fingerprint",
        "status_code" = EXCLUDED."status_code",
        "etag_version" = EXCLUDED."etag_version",
        "response" = EXCLUDED."response",
        "created_at" = EXCLUDED."created_at"`,
      [
        record.key,
        record.fingerprint,
        record.statusCode,
        record.etagVersion ?? null,
        JSON.stringify(record.responseBody),
        record.createdAt
      ]
    );
  }
}

/**
 * Multi-Pod PostgreSQL Lifecycle Effect Adapter participating atomically in `PostgresUnitOfWorkAdapter`
 * for `outbox.*`, `timer.schedule`, `timer.cancel`, and external OpenAPI calls.
 */
export class PostgresBackendLifecycleEffectAdapter implements EffectOutPort {
  private readonly qSchema: string;

  constructor(
    private readonly uow: PostgresUnitOfWorkAdapter,
    private readonly outboxAdapter: PostgresTransactionalOutboxAdapter,
    private readonly externalAdapter?: BackendExternalOpenApiAdapter,
    schemaName = "public",
    private readonly documentAdapter?: {
      canHandle(portId: string): boolean;
      emit: EffectOutPort["emit"];
    }
  ) {
    this.qSchema = quotePg(schemaName);
  }

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (portId.startsWith("outbox.")) {
      return this.outboxAdapter.emit(portId, payload, metadata);
    }

    if (portId === "timer.schedule") {
      const id = generateUuidV7();
      await this.uow.currentClientOrPool().query(
        `INSERT INTO ${this.qSchema}."usm_timers" (
          "id", "module_id", "model_id", "aggregate_id", "state",
          "timer_id", "binding_id", "due_at", "created_at"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)`,
        [
          id,
          metadata.moduleId,
          metadata.modelId,
          String(payload["targetId"] ?? metadata.aggregateId),
          String(payload["state"]),
          String(payload["timerId"]),
          String(payload["bindingId"]),
          String(payload["dueAt"]),
          metadata.timestamp
        ]
      );
      return { scheduledTimerId: id };
    }

    if (portId === "timer.cancel") {
      const targetId = String(payload["targetId"] ?? metadata.aggregateId);
      const state = String(payload["state"]);
      const res = await this.uow.currentClientOrPool().query(
        `UPDATE ${this.qSchema}."usm_timers"
            SET "cancelled_at" = $1::timestamptz
          WHERE "module_id" = $2
            AND "aggregate_id" = $3
            AND "state" = $4
            AND "fired_at" IS NULL
            AND "cancelled_at" IS NULL
            AND "quarantined_at" IS NULL`,
        [metadata.timestamp, metadata.moduleId, targetId, state]
      );
      return { cancelledCount: res.rowCount ?? 0 };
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

    throw new Error(`No PostgreSQL backend EffectOutPort registered for '${portId}'`);
  }
}

function hydrateTimerRow(r: Record<string, unknown>): StoredTimerRecord {
  return {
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
  };
}

function hydrateOutboxRow(r: Record<string, unknown>): OperationalOutboxRow {
  const rawPayload = r["payload_json"] ?? r["payload"];
  const payload =
    typeof rawPayload === "string"
      ? (JSON.parse(rawPayload) as JsonObj)
      : ((rawPayload as JsonObj) ?? {});
  return {
    id: String(r["id"]),
    eventName: String(r["event_name"]),
    moduleId: String(r["module_id"]),
    aggregateModel: String(r["aggregate_model"]),
    aggregateId: String(r["aggregate_id"]),
    aggregateVersion: Number(r["aggregate_version"]),
    principalSubject: String(r["principal_subject"]),
    payload,
    createdAt: String(r["created_at"]),
    attemptCount: Number(r["attempt_count"] ?? 0)
  };
}

function hydrateDeadLetterRow(r: Record<string, unknown>): DeadLetterRecord {
  const rawPayload = r["payload_json"] ?? r["payload"];
  const payload =
    typeof rawPayload === "string"
      ? (JSON.parse(rawPayload) as JsonObj)
      : ((rawPayload as JsonObj) ?? {});
  return {
    id: String(r["id"]),
    sourceKind: String(r["source_kind"]) as "timer" | "outbox" | "kafka",
    sourceId: String(r["source_id"]),
    moduleId: String(r["module_id"]),
    bindingId: String(r["binding_id"]),
    ...(r["target_id"] !== null && r["target_id"] !== undefined
      ? { targetId: String(r["target_id"]) }
      : {}),
    payload,
    errorCode: String(r["error_code"]),
    errorMessage: String(r["error_message"]),
    attempts: Number(r["attempts"]),
    quarantinedAt: String(r["quarantined_at"]),
    replayedAt: r["replayed_at"] ? String(r["replayed_at"]) : null
  };
}

function hydratePgIdempotencyRow(r: Record<string, unknown>): IdempotencyRecord {
  const rawResp = r["response"] ?? r["response_json"];
  const responseBody =
    typeof rawResp === "string" ? (JSON.parse(rawResp) as unknown) : rawResp;
  return {
    key: String(r["idempotency_key"]),
    fingerprint: String(r["request_fingerprint"]),
    statusCode: Number(r["status_code"]),
    ...(r["etag_version"] !== null && r["etag_version"] !== undefined
      ? { etagVersion: Number(r["etag_version"]) }
      : {}),
    responseBody,
    createdAt: String(r["created_at"])
  };
}
