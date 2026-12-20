import { randomUUID } from "node:crypto";
import type { EventEnvelope, JsonRecord, OutboxMessage, ScheduledTimer } from "../core/types.js";
import type { InboxStore, OutboxStore, TimerStore, UnitOfWork } from "../runtime/ports.js";
import { formatIsoDuration, parseIsoDurationMs } from "../spec/duration.js";
import { parseSqlBool, parseSqlInt, parseSqlTimestamp, type SqlDatabase, type SqlRow } from "./dialect.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SqlUnitOfWork implements UnitOfWork {
  private readonly db: SqlDatabase;

  public constructor(db: SqlDatabase) {
    this.db = db;
  }

  public runInTx<T>(fn: () => Promise<T>): Promise<T> {
    return this.db.runInTx(fn);
  }
}

export class SqlOutboxStore implements OutboxStore {
  private readonly db: SqlDatabase;

  public constructor(db: SqlDatabase) {
    this.db = db;
  }

  public async append(env: EventEnvelope): Promise<void> {
    await this.insertRow(env.eventId, env, false, "");
  }

  public async appendDeadLetter(dlqChannel: string, env: EventEnvelope, reason: string): Promise<void> {
    const dlqEnv: EventEnvelope = {
      ...env,
      eventId: `${env.eventId}:dlq:${randomUUID()}`,
      channel: dlqChannel,
    };
    const truncated = reason.length > 1024 ? reason.slice(0, 1024) : reason;
    await this.insertRow(dlqEnv.eventId, dlqEnv, true, truncated);
  }

  private async insertRow(
    rowId: string,
    env: EventEnvelope,
    deadLetter: boolean,
    reason: string,
  ): Promise<void> {
    const payloadJson = env.payload !== null ? JSON.stringify(env.payload) : "null";
    const phs = Array.from({ length: 13 }, (_, idx) => this.db.placeholder(idx + 1));
    await this.db.exec(
      `INSERT INTO portloom_outbox (
        event_id, channel, event_type, ordering_key, correlation_id, traceparent,
        occurred_at, payload_type, payload_json, published, attempts, dead_letter, dead_letter_reason
      ) VALUES (${phs.join(", ")})`,
      [
        rowId,
        env.channel,
        env.eventType,
        env.orderingKey || null,
        env.correlationId || null,
        env.traceparent || null,
        this.db.timestampParam(env.occurredAt),
        null,
        payloadJson,
        this.db.boolParam(false),
        0,
        this.db.boolParam(deadLetter),
        reason || null,
      ],
    );
  }

  public async pending(): Promise<OutboxMessage[]> {
    const rows = await this.db.query(
      `SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
        occurred_at, payload_json, published, attempts
        FROM portloom_outbox
        WHERE dead_letter = ${this.db.placeholder(1)} AND published = ${this.db.placeholder(2)}
        ORDER BY occurred_at ASC, event_id ASC`,
      [this.db.boolParam(false), this.db.boolParam(false)],
    );
    return rows.map((row) => ({
      envelope: decodeOutboxEnvelope(row),
      published: parseSqlBool(row.published),
      attempts: parseSqlInt(row.attempts),
    }));
  }

  public async markPublished(eventId: string): Promise<void> {
    await this.db.exec(
      `UPDATE portloom_outbox SET published = ${this.db.placeholder(1)}, attempts = attempts + 1 WHERE event_id = ${this.db.placeholder(2)}`,
      [this.db.boolParam(true), eventId],
    );
  }

  public async allEvents(): Promise<EventEnvelope[]> {
    const rows = await this.db.query(
      `SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
        occurred_at, payload_json, published, attempts
        FROM portloom_outbox
        WHERE dead_letter = ${this.db.placeholder(1)}
        ORDER BY occurred_at ASC, event_id ASC`,
      [this.db.boolParam(false)],
    );
    return rows.map(decodeOutboxEnvelope);
  }

  public async eventsOnChannel(channel: string): Promise<EventEnvelope[]> {
    const rows = await this.db.query(
      `SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
        occurred_at, payload_json, published, attempts
        FROM portloom_outbox
        WHERE dead_letter = ${this.db.placeholder(1)} AND channel = ${this.db.placeholder(2)}
        ORDER BY occurred_at ASC, event_id ASC`,
      [this.db.boolParam(false), channel],
    );
    return rows.map(decodeOutboxEnvelope);
  }

  public async deadLetters(channel: string): Promise<EventEnvelope[]> {
    const rows = await this.db.query(
      `SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
        occurred_at, payload_json, published, attempts
        FROM portloom_outbox
        WHERE dead_letter = ${this.db.placeholder(1)} AND channel = ${this.db.placeholder(2)}
        ORDER BY occurred_at ASC, event_id ASC`,
      [this.db.boolParam(true), channel],
    );
    return rows.map(decodeOutboxEnvelope);
  }
}

export class SqlInboxStore implements InboxStore {
  private readonly db: SqlDatabase;
  private readonly nowFn: () => Date;

  public constructor(db: SqlDatabase, nowFn: () => Date = () => new Date()) {
    this.db = db;
    this.nowFn = nowFn;
  }

  public async markIfAbsent(subscriptionId: string, idempotencyKey: string): Promise<boolean> {
    try {
      const res = await this.db.exec(
        `INSERT INTO portloom_inbox (subscription_id, idempotency_key, processed_at)
         SELECT ${this.db.placeholder(1)}, ${this.db.placeholder(2)}, ${this.db.placeholder(3)}
         WHERE NOT EXISTS (
           SELECT 1 FROM portloom_inbox
           WHERE subscription_id = ${this.db.placeholder(4)} AND idempotency_key = ${this.db.placeholder(5)}
         )`,
        [
          subscriptionId,
          idempotencyKey,
          this.db.timestampParam(this.nowFn()),
          subscriptionId,
          idempotencyKey,
        ],
      );
      return res.rowCount > 0;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      if (msg.includes("duplicate") || msg.includes("unique") || msg.includes("primary key")) {
        return false;
      }
      throw err;
    }
  }
}

export class SqlTimerStore implements TimerStore {
  private readonly db: SqlDatabase;

  public constructor(db: SqlDatabase) {
    this.db = db;
  }

  public async arm(timer: ScheduledTimer): Promise<void> {
    const phs = Array.from({ length: 13 }, (_, idx) => this.db.placeholder(idx + 1));
    const idType = UUID_PATTERN.test(timer.aggregateId) ? "java.util.UUID" : "java.lang.String";
    await this.db.exec(
      `INSERT INTO portloom_timers (
        timer_id, slice_name, aggregate_id, aggregate_id_type, timer_name, flow_name,
        in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
      ) VALUES (${phs.join(", ")})`,
      [
        timer.timerId,
        timer.sliceName,
        timer.aggregateId,
        idType,
        timer.timerName,
        timer.flowName,
        timer.inStates.join(","),
        this.db.timestampParam(timer.dueAt),
        timer.hasRepeat ? formatIsoDuration(timer.repeatEveryMs) : null,
        timer.maxOccurrences,
        timer.occurrencesFired,
        this.db.boolParam(timer.cancelled),
        this.db.boolParam(timer.completed),
      ],
    );
  }

  public async cancelTimersLeavingState(
    sliceName: string,
    aggregateId: string,
    newState: string,
  ): Promise<void> {
    const active = await this.activeTimersFor(sliceName, aggregateId);
    for (const timer of active) {
      if (!timer.inStates.includes(newState)) {
        await this.update({ ...timer, cancelled: true });
      }
    }
  }

  public async findDue(now: Date): Promise<ScheduledTimer[]> {
    const rows = await this.db.query(
      `SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name,
        in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
        FROM portloom_timers
        WHERE cancelled = ${this.db.placeholder(1)} AND completed = ${this.db.placeholder(2)} AND due_at <= ${this.db.placeholder(3)}
        ORDER BY due_at ASC, timer_id ASC`,
      [this.db.boolParam(false), this.db.boolParam(false), this.db.timestampParam(now)],
    );
    return rows.map(decodeTimerRow);
  }

  public async update(timer: ScheduledTimer): Promise<void> {
    await this.db.exec(
      `UPDATE portloom_timers
       SET due_at = ${this.db.placeholder(1)}, occurrences_fired = ${this.db.placeholder(2)},
           cancelled = ${this.db.placeholder(3)}, completed = ${this.db.placeholder(4)}
       WHERE timer_id = ${this.db.placeholder(5)}`,
      [
        this.db.timestampParam(timer.dueAt),
        timer.occurrencesFired,
        this.db.boolParam(timer.cancelled),
        this.db.boolParam(timer.completed),
        timer.timerId,
      ],
    );
  }

  public async activeTimersFor(sliceName: string, aggregateId: string): Promise<ScheduledTimer[]> {
    const rows = await this.db.query(
      `SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name,
        in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
        FROM portloom_timers
        WHERE cancelled = ${this.db.placeholder(1)} AND completed = ${this.db.placeholder(2)}
          AND slice_name = ${this.db.placeholder(3)} AND aggregate_id = ${this.db.placeholder(4)}
        ORDER BY due_at ASC, timer_id ASC`,
      [this.db.boolParam(false), this.db.boolParam(false), sliceName, aggregateId],
    );
    return rows.map(decodeTimerRow);
  }
}

function decodeOutboxEnvelope(row: SqlRow): EventEnvelope {
  let payload: JsonRecord | null = null;
  const rawJson = typeof row.payload_json === "string" ? row.payload_json : "";
  if (rawJson && rawJson !== "null") {
    try {
      payload = JSON.parse(rawJson) as JsonRecord;
    } catch {
      payload = null;
    }
  }
  return {
    eventId: String(row.event_id ?? ""),
    channel: String(row.channel ?? ""),
    eventType: String(row.event_type ?? ""),
    orderingKey: typeof row.ordering_key === "string" ? row.ordering_key : "",
    correlationId: typeof row.correlation_id === "string" ? row.correlation_id : "",
    traceparent: typeof row.traceparent === "string" ? row.traceparent : "",
    occurredAt: parseSqlTimestamp(row.occurred_at),
    payload,
  };
}

function decodeTimerRow(row: SqlRow): ScheduledTimer {
  const inStatesRaw = typeof row.in_states === "string" ? row.in_states.trim() : "";
  const repeatRaw = typeof row.repeat_every === "string" ? row.repeat_every.trim() : "";
  let hasRepeat = false;
  let repeatEveryMs = 0;
  if (repeatRaw) {
    try {
      repeatEveryMs = parseIsoDurationMs(repeatRaw);
      hasRepeat = true;
    } catch {
      hasRepeat = false;
    }
  }
  return {
    timerId: String(row.timer_id ?? ""),
    sliceName: String(row.slice_name ?? ""),
    aggregateId: String(row.aggregate_id ?? ""),
    timerName: String(row.timer_name ?? ""),
    flowName: String(row.flow_name ?? ""),
    inStates: inStatesRaw ? inStatesRaw.split(",") : [],
    dueAt: parseSqlTimestamp(row.due_at),
    repeatEveryMs,
    hasRepeat,
    maxOccurrences:
      row.max_occurrences === null || row.max_occurrences === undefined
        ? null
        : parseSqlInt(row.max_occurrences),
    occurrencesFired: parseSqlInt(row.occurrences_fired),
    cancelled: parseSqlBool(row.cancelled),
    completed: parseSqlBool(row.completed),
  };
}
