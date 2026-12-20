import { randomUUID } from "node:crypto";
import type { EventEnvelope, JsonRecord } from "../core/types.js";
import { jsonResponse, listenFetchServer, type BoundNodeServer } from "../httpserver/server.js";
import { SubscriptionDispatcher, TimerDispatcher } from "../runtime/dispatchers.js";
import type { Engine } from "../runtime/executor.js";
import { isRecord } from "../runtime/mapper.js";
import type { MutableControlClock } from "../runtime/ports.js";
import { parseIsoDurationMs } from "../spec/duration.js";

/**
 * Isolated /__portloom/* Test-Control HTTP server (never mounted on the public
 * application port), matching Go testcontrol/server.go and Java PortloomTestControlServer 1:1.
 */
export class TestControlServer {
  private readonly engine: Engine;
  private readonly clock: MutableControlClock;
  private readonly resetFn: () => Promise<void>;
  private readonly subDispatcher: SubscriptionDispatcher;
  private readonly timerDispatcher: TimerDispatcher;
  private drainedOutbox = new Set<string>();
  private drainedDlq = new Set<string>();
  private seenInjectKeys = new Set<string>();
  private serialQueue: Promise<void> = Promise.resolve();
  private bound: BoundNodeServer | null = null;

  public constructor(
    engine: Engine,
    clock: MutableControlClock,
    resetFn: () => Promise<void>,
  ) {
    this.engine = engine;
    this.clock = clock;
    this.resetFn = resetFn;
    this.subDispatcher = new SubscriptionDispatcher(engine);
    this.timerDispatcher = new TimerDispatcher(engine);
  }

  public async start(host: string, port: number): Promise<string> {
    this.bound = await listenFetchServer((req) => this.fetch(req), host, port);
    return this.bound.baseUrl;
  }

  public get baseUrl(): string {
    return this.bound?.baseUrl ?? "";
  }

  public async close(): Promise<void> {
    await this.bound?.close();
    this.bound = null;
  }

  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method.toUpperCase() !== "POST") {
      return jsonResponse(405, { error: "Method Not Allowed" });
    }
    return this.runExclusive(async () => {
      switch (url.pathname) {
        case "/__portloom/clock/advance":
          return this.handleClockAdvance(request);
        case "/__portloom/channels/inject":
          return this.handleChannelInject(request);
        case "/__portloom/channels/drain":
          return this.handleChannelDrain(request);
        case "/__portloom/reset":
          return this.handleReset();
        default:
          return jsonResponse(404, { error: `Unknown control endpoint: ${url.pathname}` });
      }
    });
  }

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release: () => void = () => undefined;
    const prev = this.serialQueue;
    this.serialQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async handleClockAdvance(request: Request): Promise<Response> {
    try {
      await this.relayOutboxToQuiescence();
      const body = await readBodyMap(request);
      const rawDuration = typeof body.duration === "string" ? body.duration.trim() : "";
      if (!rawDuration) {
        return jsonResponse(400, { error: "Missing 'duration' ISO-8601 string" });
      }
      const deltaMs = parseIsoDurationMs(rawDuration);
      const target = new Date(this.clock.now().getTime() + deltaMs);
      const firedTimers: string[] = [];

      for (let safety = 0; safety < 256 && this.engine.timers; safety++) {
        const due = await this.engine.timers.findDue(target);
        if (due.length === 0) break;
        let earliest = due[0]!.dueAt;
        for (const timer of due.slice(1)) {
          if (timer.dueAt.getTime() < earliest.getTime()) {
            earliest = timer.dueAt;
          }
        }
        this.clock.set(earliest);
        const fired = await this.timerDispatcher.fireDueTimers(earliest);
        firedTimers.push(...fired);
        await this.relayOutboxToQuiescence();
      }

      this.clock.set(target);
      await this.relayOutboxToQuiescence();
      return jsonResponse(200, {
        now: this.clock.now().toISOString(),
        firedTimers,
      });
    } catch (err) {
      return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async handleChannelInject(request: Request): Promise<Response> {
    try {
      await this.relayOutboxToQuiescence();
      const body = await readBodyMap(request);
      const channel = typeof body.channel === "string" ? body.channel.trim() : "";
      const eventType = typeof body.eventType === "string" ? body.eventType.trim() : "";
      if (!channel || !eventType) {
        return jsonResponse(400, { error: "Fields 'channel' and 'eventType' are required" });
      }
      const eventId =
        typeof body.eventId === "string" && body.eventId.trim()
          ? body.eventId.trim()
          : randomUUID();
      const payload: JsonRecord = isRecord(body.payload) ? body.payload : {};

      const dedupeKey = `${channel}::${eventType}::${eventId}`;
      const alreadySeen = this.seenInjectKeys.has(dedupeKey);
      this.seenInjectKeys.add(dedupeKey);

      const orderingKey =
        payload.id !== undefined && payload.id !== null ? String(payload.id) : eventId;
      const env: EventEnvelope = {
        eventId,
        eventType,
        channel,
        orderingKey,
        correlationId: randomUUID(),
        traceparent: "",
        occurredAt: this.clock.now(),
        payload,
      };
      const handled = await this.subDispatcher.dispatch(env);
      await this.relayOutboxToQuiescence();
      return jsonResponse(200, {
        accepted: true,
        deduplicated: alreadySeen || handled === 0,
        handled,
      });
    } catch (err) {
      return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async handleChannelDrain(request: Request): Promise<Response> {
    try {
      await this.relayOutboxToQuiescence();
      const body = await readBodyMap(request);
      const filterChannel = typeof body.channel === "string" ? body.channel.trim() : "";
      if (!this.engine.outbox) {
        return jsonResponse(200, { messages: [], deadLetters: [] });
      }
      const candidates = filterChannel
        ? await this.engine.outbox.eventsOnChannel(filterChannel)
        : await this.engine.outbox.allEvents();

      const messages: JsonRecord[] = [];
      for (const env of candidates) {
        if (!this.drainedOutbox.has(env.eventId)) {
          this.drainedOutbox.add(env.eventId);
          messages.push(this.toWireMessage(env));
        }
      }

      const deadLetters: JsonRecord[] = [];
      for (const chName of this.resolveChannels(filterChannel)) {
        const dlqs = await this.engine.outbox.deadLetters(chName);
        for (const env of dlqs) {
          if (!this.drainedDlq.has(env.eventId)) {
            this.drainedDlq.add(env.eventId);
            deadLetters.push(this.toWireMessage(env));
          }
        }
      }
      return jsonResponse(200, { messages, deadLetters });
    } catch (err) {
      return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async handleReset(): Promise<Response> {
    try {
      await this.resetFn();
      this.clock.reset();
      this.drainedOutbox = new Set();
      this.drainedDlq = new Set();
      this.seenInjectKeys = new Set();
      return jsonResponse(200, { reset: true });
    } catch (err) {
      return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async relayOutboxToQuiescence(): Promise<void> {
    if (!this.engine.outbox) return;
    for (let safety = 0; safety < 64; safety++) {
      const pending = await this.engine.outbox.pending();
      if (pending.length === 0) return;
      for (const msg of pending) {
        await this.engine.outbox.markPublished(msg.envelope.eventId);
        const key = `${msg.envelope.channel}::${msg.envelope.eventType}::${msg.envelope.eventId}`;
        this.seenInjectKeys.add(key);
        await this.subDispatcher.dispatch(msg.envelope);
      }
    }
  }

  private resolveChannels(filterChannel: string): string[] {
    if (filterChannel) return [filterChannel];
    const seen = new Set<string>();
    for (const name of this.engine.document.extension.channels.keys()) {
      seen.add(name);
    }
    for (const mt of this.engine.document.extension.triggers.messages) {
      if (mt.deadLetterChannel) seen.add(mt.deadLetterChannel);
    }
    return [...seen];
  }

  private toWireMessage(env: EventEnvelope): JsonRecord {
    const ch = this.engine.document.extension.channels.get(env.channel);
    const format = ch?.envelope || "cloudevents-1.0";
    const cloud: JsonRecord = {};
    if (format === "cloudevents-1.0") {
      cloud.specversion = "1.0";
      cloud.id = env.eventId;
      cloud.type = env.eventType;
      cloud.source = `urn:portloom:channel:${env.channel}`;
      cloud.time = env.occurredAt.toISOString();
      if (env.orderingKey) {
        cloud.partitionkey = env.orderingKey;
      }
    }
    return {
      eventId: env.eventId,
      channel: env.channel,
      eventType: env.eventType,
      orderingKey: env.orderingKey,
      occurredAt: env.occurredAt.toISOString(),
      envelope: cloud,
      payload: env.payload ?? {},
    };
  }
}

async function readBodyMap(request: Request): Promise<JsonRecord> {
  const text = await request.text();
  if (!text.trim()) return {};
  const parsed = JSON.parse(text) as unknown;
  return isRecord(parsed) ? parsed : {};
}
