/**
 * Core Portloom execution, storage, event, timer, and search value types.
 */

export type JsonRecord = Record<string, unknown>;

export interface ExecutionContext {
  actor?: JsonRecord | null;
  correlationId?: string;
  traceparent?: string;
  ifMatch?: number | null;
  isSystem?: boolean;
  timerId?: string;
  securityEnabled?: boolean;
}

export function createSystemContext(): ExecutionContext {
  return { isSystem: true };
}

export function createTimerContext(timerId: string): ExecutionContext {
  return { isSystem: true, timerId };
}

export interface Versioned {
  value: JsonRecord;
  version: number;
}

export interface EventEnvelope {
  eventId: string;
  eventType: string;
  channel: string;
  orderingKey: string;
  correlationId: string;
  traceparent: string;
  occurredAt: Date;
  payload: JsonRecord | null;
}

export interface OutboxMessage {
  envelope: EventEnvelope;
  published: boolean;
  attempts: number;
}

export interface ScheduledTimer {
  timerId: string;
  sliceName: string;
  aggregateId: string;
  timerName: string;
  flowName: string;
  inStates: string[];
  dueAt: Date;
  repeatEveryMs: number;
  hasRepeat: boolean;
  maxOccurrences: number | null;
  occurrencesFired: number;
  cancelled: boolean;
  completed: boolean;
}

export function isTimerActive(timer: ScheduledTimer): boolean {
  return !timer.cancelled && !timer.completed;
}

export function cancelTimer(timer: ScheduledTimer): ScheduledTimer {
  return { ...timer, cancelled: true };
}

export function advanceTimerAfterFiring(timer: ScheduledTimer): ScheduledTimer {
  const nextCount = timer.occurrencesFired + 1;
  const canRepeat =
    timer.hasRepeat &&
    timer.repeatEveryMs > 0 &&
    (timer.maxOccurrences === null || nextCount < timer.maxOccurrences);
  if (canRepeat) {
    return {
      ...timer,
      occurrencesFired: nextCount,
      dueAt: new Date(timer.dueAt.getTime() + timer.repeatEveryMs),
      cancelled: false,
      completed: false,
    };
  }
  return {
    ...timer,
    occurrencesFired: nextCount,
    cancelled: false,
    completed: true,
  };
}

export type FilterOp =
  | "eq"
  | "neq"
  | "in"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "containsIgnoreCase"
  | "startsWith"
  | "isNull";

export interface FilterComparison {
  field: string;
  op: FilterOp;
  value: unknown;
}

export interface SortCriteria {
  field: string;
  direction: "ASC" | "DESC";
}

export interface SearchRequest {
  filters: FilterComparison[];
  page: number;
  size: number;
  sort: SortCriteria[];
}

export interface SearchResponse {
  items: Versioned[];
  page: number;
  size: number;
  totalElements: number;
}

export function computeTotalPages(response: SearchResponse): number {
  if (response.size <= 0) {
    return 0;
  }
  return Math.floor((response.totalElements + response.size - 1) / response.size);
}

export function hasNextPage(response: SearchResponse): boolean {
  return response.page + 1 < computeTotalPages(response);
}
