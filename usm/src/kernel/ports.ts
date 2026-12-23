import type { JsonObj } from "./skeleton-types.js";

export type ErrorCode =
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "STATE_CONFLICT"
  | "VERSION_CONFLICT"
  | "INVARIANT_VIOLATION";

export interface Violation {
  readonly field?: string;
  readonly errorKey: string;
}

export interface EmittedEffectRecord {
  readonly effectId: string;
  readonly portId: string;
  readonly payload: JsonObj;
}

export interface DecisionExecutionTrace {
  readonly tableId: string;
  readonly hitPolicy: "FIRST" | "UNIQUE" | "COLLECT" | "SUM";
  readonly outcome: unknown;
  readonly matchedRuleIds: readonly string[];
}

export type ExecutionResult<T = JsonObj> =
  | {
      readonly ok: true;
      readonly status: "CREATED" | "OK";
      readonly id: string;
      readonly version: number;
      readonly state: string;
      readonly data: T;
      readonly diff: JsonObj;
      readonly emittedEffects: readonly EmittedEffectRecord[];
      readonly decisionTrace?: DecisionExecutionTrace;
    }
  | {
      readonly ok: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly violations?: readonly Violation[];
      readonly currentState?: string;
    };

export type SearchFilterOp =
  | "eq"
  | "neq"
  | "in"
  | "like"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "subtreeOf";

export interface SearchFilterPredicate {
  readonly field: string;
  readonly op: SearchFilterOp;
  readonly value: unknown;
}

export interface SearchCriteria {
  readonly pageNumber?: number;
  readonly pageSize?: number;
  readonly sortBy?: string;
  readonly sortDirection?: "ASC" | "DESC";
  readonly filters?: readonly SearchFilterPredicate[];
  readonly anyOfFilters?: readonly (readonly SearchFilterPredicate[])[];
  readonly asOf?: string;
}

export interface SearchPage<T = JsonObj> {
  readonly pageNumber: number;
  readonly pageSize: number;
  readonly totalCount: number;
  readonly data: readonly T[];
}

export type QueryResult<T = JsonObj> =
  | { readonly ok: true; readonly id: string; readonly version: number; readonly data: T }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

export type SearchResult<T = JsonObj> =
  | { readonly ok: true; readonly page: SearchPage<T> }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

// --- 2 Driving Ports (Inbound) ---

export interface DispatchEnvelope {
  readonly bindingId: string;
  readonly targetId?: string;
  readonly expectedVersion?: number;
  readonly payload?: JsonObj;
}

export interface DispatchPort {
  dispatch(envelope: DispatchEnvelope): Promise<ExecutionResult>;
}

export interface AuditHistoryEntry {
  readonly version: number;
  readonly intent: string;
  readonly state: string;
  readonly principalSubject: string;
  readonly timestamp: string;
  readonly diff: JsonObj;
  readonly decisionTrace?: DecisionExecutionTrace;
}

export type HistoryResult =
  | { readonly ok: true; readonly id: string; readonly entries: readonly AuditHistoryEntry[] }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

export interface QueryPort {
  read(envelope: { readonly bindingId: string; readonly targetId: string }): Promise<QueryResult>;
  search(envelope: { readonly bindingId: string; readonly criteria?: SearchCriteria }): Promise<SearchResult>;
  history(envelope: { readonly bindingId: string; readonly targetId: string }): Promise<HistoryResult>;
}

// --- 5 Driven Capability Ports (Outbound) ---

export interface StoredRecord {
  readonly id: string;
  readonly data: JsonObj;
  readonly version: number;
}

export class OptimisticLockConflictError extends Error {
  constructor(
    public readonly model: string,
    public readonly id: string,
    public readonly expectedVersion: number | null
  ) {
    super(`Optimistic lock conflict on ${model}/${id} (expected version ${String(expectedVersion)})`);
    this.name = "OptimisticLockConflictError";
  }
}

export interface AuditWriteContext {
  readonly intent: string;
  readonly state: string;
  readonly principalSubject: string;
  readonly timestamp: string;
  readonly decisionTrace?: DecisionExecutionTrace;
  readonly redactedDiff?: JsonObj;
}

export interface StateStorePort {
  load(model: string, id: string, options?: { readonly asOf?: string }): Promise<StoredRecord | null>;
  search(model: string, criteria: SearchCriteria): Promise<SearchPage<StoredRecord>>;
  save(
    model: string,
    id: string,
    expectedVersion: number | null,
    nextData: JsonObj,
    diff: JsonObj,
    audit?: AuditWriteContext
  ): Promise<number>;
  loadHistory?(model: string, id: string): Promise<readonly AuditHistoryEntry[]>;
  delete?(model: string, id: string, expectedVersion: number | null): Promise<boolean>;
  upsert?(model: string, id: string, nextData: JsonObj): Promise<number>;
}

export interface UnitOfWorkPort {
  executeAtomically<T>(work: () => Promise<T>): Promise<T>;
}

export interface EffectMetadata {
  readonly moduleId: string;
  readonly modelId: string;
  readonly aggregateId: string;
  readonly version: number;
  readonly principalSubject: string;
  readonly timestamp: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface EffectOutPort {
  emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown>;
}

export interface PrincipalContext {
  readonly subject: string;
  readonly roles: readonly string[];
  readonly tenantId?: string;
  readonly claims: JsonObj;
}

export interface RuntimeContextPort {
  now(): string;
  newId(strategy: "uuidv7" | "uuidv4" | "assigned", providedId?: string): string;
  principal(): PrincipalContext;
}

export interface ExtensionPort {
  has(name: string): boolean;
  callFunction(name: string, args: readonly unknown[]): unknown;
  callMapper(name: string, input: JsonObj): JsonObj;
  callHandler(name: string, scope: JsonObj): Promise<JsonObj>;
}

export interface CapabilityBundle {
  readonly store: StateStorePort;
  readonly uow: UnitOfWorkPort;
  readonly effects: EffectOutPort;
  readonly context: RuntimeContextPort;
  readonly extensions: ExtensionPort;
}
