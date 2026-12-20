import type {
  EventEnvelope,
  ExecutionContext,
  JsonRecord,
  OutboxMessage,
  ScheduledTimer,
  SearchRequest,
  SearchResponse,
  Versioned,
} from "../core/types.js";
import type { HttpBinding, HttpOp } from "../spec/model.js";

export interface Clock {
  now(): Date;
}

export class RealClock implements Clock {
  public now(): Date {
    return new Date();
  }
}

export class MutableControlClock implements Clock {
  private current: Date;

  public constructor() {
    this.current = new Date(Date.now());
  }

  public now(): Date {
    return new Date(this.current.getTime());
  }

  public set(instant: Date): void {
    this.current = new Date(instant.getTime());
  }

  public reset(): void {
    this.current = new Date(Date.now());
  }
}

export interface PersistencePort {
  insert(entity: JsonRecord): Promise<Versioned>;
  readVersioned(id: string): Promise<Versioned | null>;
  updateVersioned(entity: JsonRecord, expectedVersion: number): Promise<Versioned>;
  upsert(entity: JsonRecord): Promise<Versioned>;
  delete(id: string): Promise<void>;
  search(req: SearchRequest): Promise<SearchResponse>;
}

export interface OutboxStore {
  append(env: EventEnvelope): Promise<void>;
  appendDeadLetter(dlqChannel: string, env: EventEnvelope, reason: string): Promise<void>;
  pending(): Promise<OutboxMessage[]>;
  markPublished(eventId: string): Promise<void>;
  allEvents(): Promise<EventEnvelope[]>;
  eventsOnChannel(channel: string): Promise<EventEnvelope[]>;
  deadLetters(channel: string): Promise<EventEnvelope[]>;
}

export interface InboxStore {
  markIfAbsent(subscriptionId: string, idempotencyKey: string): Promise<boolean>;
}

export interface TimerStore {
  arm(timer: ScheduledTimer): Promise<void>;
  cancelTimersLeavingState(sliceName: string, aggregateId: string, newState: string): Promise<void>;
  findDue(now: Date): Promise<ScheduledTimer[]>;
  update(timer: ScheduledTimer): Promise<void>;
  activeTimersFor(sliceName: string, aggregateId: string): Promise<ScheduledTimer[]>;
}

export interface UnitOfWork {
  runInTx<T>(fn: () => Promise<T>): Promise<T>;
}

export interface HttpBindingResult {
  found: boolean;
  value: unknown;
}

export interface HttpBindingInvoker {
  invoke(params: {
    sliceName: string;
    flowName: string;
    binding: HttpBinding;
    op: HttpOp;
    key: string;
    requestPayload: unknown;
    idempotencyKey: string;
    execCtx: ExecutionContext;
  }): Promise<HttpBindingResult>;
}

export class UnsupportedHttpBindingInvoker implements HttpBindingInvoker {
  public async invoke(): Promise<HttpBindingResult> {
    return { found: false, value: null };
  }
}
