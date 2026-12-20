import { executeSearch } from '../filter-engine.js';
import { validateForm } from '../json-schema-validator.js';
import { PortloomProblemError, createProblemDetail } from '../problem-detail.js';
import type {
  InvalidationCallback,
  LiveSubscription,
  OpenApiDocument,
  OperationInvokeRequest,
  OperationResult,
  ResolvedOperation,
  SearchRequest,
  SessionState,
  SortDirection,
  TransportAdapter,
} from '../types.js';

export interface MockStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface StoredRecord {
  data: Record<string, unknown>;
  version: number;
}

export interface MockFsmTransition {
  operationId: string;
  stateIn: string[];
  toState: string;
  blockedReason?: string;
  guard?: (record: Record<string, unknown>, input: unknown, session: SessionState) => string | undefined;
  mutate?: (record: Record<string, unknown>, input: unknown, session: SessionState) => Record<string, unknown>;
}

export interface MockFsmConfig {
  collection: string;
  stateField: string;
  initialState: string;
  terminalStates?: string[];
  idField?: string;
  readOperationId?: string;
  searchOperationId?: string;
  createOperationId?: string;
  transitions: MockFsmTransition[];
  createGuard?: (input: Record<string, unknown>, session: SessionState) => string | undefined;
  beforeCreate?: (input: Record<string, unknown>, session: SessionState) => Record<string, unknown>;
}

export type MockOperationHandler = (ctx: {
  operation: ResolvedOperation;
  request: OperationInvokeRequest;
  session: SessionState;
  adapter: BrowserMockAdapter;
}) => Promise<OperationResult> | OperationResult;

export interface BrowserMockAdapterOptions {
  openApi?: OpenApiDocument;
  storage?: MockStorageAdapter;
  storageKey?: string;
  seed?: Record<string, Array<Record<string, unknown>>>;
  fsms?: MockFsmConfig[];
  collectionByOperation?: Record<string, string>;
  validateRequests?: boolean;
  latencyMs?: number;
}

interface PersistedMockState {
  collections: Record<string, StoredRecord[]>;
}

function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function parseIfMatchVersion(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const cleaned = raw.replace(/^W\//, '').replace(/"/g, '').trim();
  const parsed = Number(cleaned);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * In-memory / pluggable-storage Browser-Twin adapter executing JSON Schema validation,
 * driver-neutral FilterExpression search, optimistic locking (ETag/If-Match), and
 * declarative FSM transitions with `_allowedFlows` locally without a running backend.
 */
export class BrowserMockAdapter implements TransportAdapter {
  readonly kind = 'browser-mock' as const;

  private readonly openApi?: OpenApiDocument;
  private readonly storage?: MockStorageAdapter;
  private readonly storageKey: string;
  private readonly validateRequests: boolean;
  private readonly latencyMs: number;
  private readonly collections = new Map<string, StoredRecord[]>();
  private readonly handlers = new Map<string, MockOperationHandler>();
  private readonly fsmByReadOp = new Map<string, MockFsmConfig>();
  private readonly fsmBySearchOp = new Map<string, MockFsmConfig>();
  private readonly fsmByCreateOp = new Map<string, MockFsmConfig>();
  private readonly fsmByTransitionOp = new Map<string, { fsm: MockFsmConfig; transition: MockFsmTransition }>();
  private readonly collectionByOperation: Record<string, string>;
  private readonly listeners = new Map<string, Set<InvalidationCallback>>();

  constructor(options: BrowserMockAdapterOptions = {}) {
    this.openApi = options.openApi;
    this.storage = options.storage;
    this.storageKey = options.storageKey ?? 'portloom.mock.state.v1';
    this.validateRequests = options.validateRequests ?? true;
    this.latencyMs = options.latencyMs ?? 0;
    this.collectionByOperation = options.collectionByOperation ?? {};

    const loaded = this.loadFromStorage();
    if (loaded) {
      for (const [name, rows] of Object.entries(loaded.collections)) {
        this.collections.set(name, rows);
      }
      if (options.seed) {
        let backfilled = false;
        for (const [name, rows] of Object.entries(options.seed)) {
          if (!this.collections.has(name) || this.collections.get(name)!.length === 0) {
            this.collections.set(
              name,
              rows.map((data) => ({ data: clone(data), version: 1 })),
            );
            backfilled = true;
          }
        }
        if (backfilled) {
          this.persist();
        }
      }
    } else if (options.seed) {
      for (const [name, rows] of Object.entries(options.seed)) {
        this.collections.set(
          name,
          rows.map((data) => ({ data: clone(data), version: 1 })),
        );
      }
      this.persist();
    }

    for (const fsm of options.fsms ?? []) {
      this.registerFsm(fsm);
    }
  }

  registerHandler(operationId: string, handler: MockOperationHandler): this {
    this.handlers.set(operationId, handler);
    return this;
  }

  registerFsm(fsm: MockFsmConfig): this {
    if (fsm.readOperationId) {
      this.fsmByReadOp.set(fsm.readOperationId, fsm);
    }
    if (fsm.searchOperationId) {
      this.fsmBySearchOp.set(fsm.searchOperationId, fsm);
    }
    if (fsm.createOperationId) {
      this.fsmByCreateOp.set(fsm.createOperationId, fsm);
    }
    for (const transition of fsm.transitions) {
      this.fsmByTransitionOp.set(transition.operationId, { fsm, transition });
    }
    return this;
  }

  getCollection(name: string): StoredRecord[] {
    let rows = this.collections.get(name);
    if (!rows) {
      rows = [];
      this.collections.set(name, rows);
    }
    return rows;
  }

  seedCollection(name: string, records: Array<Record<string, unknown>>): this {
    this.collections.set(
      name,
      records.map((data) => ({ data: clone(data), version: 1 })),
    );
    this.persist();
    return this;
  }

  reset(seed?: Record<string, Array<Record<string, unknown>>>): void {
    this.collections.clear();
    if (seed) {
      for (const [name, rows] of Object.entries(seed)) {
        this.collections.set(
          name,
          rows.map((data) => ({ data: clone(data), version: 1 })),
        );
      }
    }
    this.persist();
  }

  emitInvalidation(topic: string, id?: string): void {
    const event = { topic, id, timestamp: new Date().toISOString() };
    for (const [key, callbacks] of this.listeners.entries()) {
      if (key === '*' || key === topic) {
        for (const cb of callbacks) {
          cb(event);
        }
      }
    }
  }

  subscribe(topics: string[], onInvalidate: InvalidationCallback): LiveSubscription {
    const effective = topics.length > 0 ? topics : ['*'];
    for (const topic of effective) {
      let set = this.listeners.get(topic);
      if (!set) {
        set = new Set();
        this.listeners.set(topic, set);
      }
      set.add(onInvalidate);
    }
    return {
      unsubscribe: () => {
        for (const topic of effective) {
          this.listeners.get(topic)?.delete(onInvalidate);
        }
      },
    };
  }

  async execute<T = unknown>(
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    session: SessionState,
  ): Promise<OperationResult<T>> {
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    }

    // 1. Validate request payload synchronously against OpenAPI JSON Schema
    if (this.validateRequests && operation.requestSchema && request.body !== undefined && !this.isSearchRequestEnvelope(operation, request.body)) {
      const validation = validateForm(request.body, operation.requestSchema, this.openApi);
      if (!validation.valid) {
        const fieldErrors: Record<string, string[]> = {};
        for (const err of validation.errors) {
          const list = fieldErrors[err.field] ?? [];
          list.push(err.message);
          fieldErrors[err.field] = list;
        }
        throw new PortloomProblemError(
          createProblemDetail(400, 'Domain Validation Failed', 'One or more fields failed validation.', {
            errorCode: 'VALIDATION_FAILED',
            fieldErrors,
          }),
        );
      }
    }

    // 2. Custom registered handler takes priority
    const customHandler = this.handlers.get(operation.operationId);
    if (customHandler) {
      return (await customHandler({ operation, request, session, adapter: this })) as OperationResult<T>;
    }

    // 3. Declarative FSM create
    const createFsm = this.fsmByCreateOp.get(operation.operationId);
    if (createFsm) {
      return this.handleFsmCreate(createFsm, operation, request, session) as OperationResult<T>;
    }

    // 4. Declarative FSM transition
    const transEntry = this.fsmByTransitionOp.get(operation.operationId);
    if (transEntry) {
      return this.handleFsmTransition(transEntry.fsm, transEntry.transition, operation, request, session) as OperationResult<T>;
    }

    // 5. Declarative FSM or generic read
    const readFsm = this.fsmByReadOp.get(operation.operationId);
    if (readFsm) {
      return this.handleRead(readFsm.collection, readFsm.idField ?? 'id', operation, request, readFsm) as OperationResult<T>;
    }

    // 6. Declarative FSM or generic search
    const searchFsm = this.fsmBySearchOp.get(operation.operationId);
    if (searchFsm) {
      return this.handleSearch(searchFsm.collection, operation, request, searchFsm) as OperationResult<T>;
    }

    // 7. Generic collection binding fallback
    const collection =
      this.collectionByOperation[operation.operationId] ??
      operation.responseItemSchemaName ??
      operation.responseSchemaName;

    if (collection && this.collections.has(collection)) {
      if (operation.method === 'GET' && operation.pathParams.length > 0) {
        return this.handleRead(collection, 'id', operation, request) as OperationResult<T>;
      }
      if (operation.responseIsPaginated || operation.operationId.toLowerCase().includes('search')) {
        return this.handleSearch(collection, operation, request) as OperationResult<T>;
      }
    }

    throw new PortloomProblemError(
      createProblemDetail(
        501,
        'Mock Operation Not Configured',
        `No BrowserMockAdapter handler or collection configured for operation '${operation.operationId}'.`,
        { errorCode: 'MOCK_NOT_CONFIGURED' },
      ),
    );
  }

  private isSearchRequestEnvelope(operation: ResolvedOperation, body: unknown): boolean {
    return (
      operation.responseIsPaginated &&
      typeof body === 'object' &&
      body !== null &&
      ('filters' in body || 'page' in body || 'size' in body || 'sort' in body || 'sortField' in body)
    );
  }

  private computeFlowAvailability(
    fsm: MockFsmConfig,
    record: Record<string, unknown>,
  ): { allowed: string[]; blocked: Record<string, string> } {
    const state = String(record[fsm.stateField] ?? '');
    const isTerminal = Boolean(fsm.terminalStates?.includes(state));
    const allowed: string[] = [];
    const blocked: Record<string, string> = {};
    const dummySession: SessionState = { authenticated: true, scopes: [] };

    for (const t of fsm.transitions) {
      if (t.stateIn.includes(state)) {
        const guardErr = t.guard?.(clone(record), undefined, dummySession);
        if (!guardErr) {
          allowed.push(t.operationId);
        } else {
          blocked[t.operationId] = t.blockedReason ?? guardErr;
        }
      } else if (!isTerminal && t.blockedReason) {
        blocked[t.operationId] = t.blockedReason;
      }
    }
    return { allowed, blocked };
  }

  private decorateRecord(
    stored: StoredRecord,
    includeAllowedFlows: boolean,
    fsm?: MockFsmConfig,
  ): Record<string, unknown> {
    const copy = clone(stored.data);
    if (fsm && (includeAllowedFlows || fsm.transitions.some((t) => Boolean(t.blockedReason)))) {
      const avail = this.computeFlowAvailability(fsm, copy);
      copy._allowedFlows = avail.allowed;
      copy._blockedFlows = avail.blocked;
    }
    return copy;
  }

  private handleRead(
    collection: string,
    idField: string,
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    fsm?: MockFsmConfig,
  ): OperationResult {
    const keyParam = operation.pathParams[0] ?? 'id';
    const id = request.pathParams?.[keyParam];
    const row = this.getCollection(collection).find((r) => String(r.data[idField]) === String(id));
    if (!row) {
      throw new PortloomProblemError(
        createProblemDetail(404, 'Resource Not Found', `${collection} '${String(id)}' not found.`, {
          errorCode: 'RESOURCE_NOT_FOUND',
        }),
      );
    }
    const data = this.decorateRecord(row, operation.includeAllowedFlows, fsm);
    return {
      status: operation.successStatus,
      data,
      etag: `"${row.version}"`,
      allowedFlows: Array.isArray(data._allowedFlows) ? (data._allowedFlows as string[]) : undefined,
    };
  }

  private handleSearch(
    collection: string,
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    fsm?: MockFsmConfig,
  ): OperationResult {
    const rawBody = (request.body ?? {}) as Record<string, unknown>;
    const qPage = request.queryParams?.page !== undefined ? Number(request.queryParams.page) : undefined;
    const qSize = request.queryParams?.size !== undefined ? Number(request.queryParams.size) : undefined;
    const qSortField = request.queryParams?.sortField ? String(request.queryParams.sortField) : undefined;
    const qSortDir = request.queryParams?.sortDirection
      ? (String(request.queryParams.sortDirection).toUpperCase() as SortDirection)
      : undefined;

    let searchReq: SearchRequest;
    if ('filters' in rawBody && typeof rawBody.filters === 'object' && rawBody.filters !== null) {
      const sort = Array.isArray(rawBody.sort)
        ? (rawBody.sort as SearchRequest['sort'])
        : rawBody.sortField
          ? [{ field: String(rawBody.sortField), direction: ((rawBody.sortDirection as SortDirection) ?? 'ASC') }]
          : qSortField
            ? [{ field: qSortField, direction: qSortDir ?? 'ASC' }]
            : operation.portloom?.defaultSort
              ? [{ field: operation.portloom.defaultSort.field, direction: operation.portloom.defaultSort.direction ?? 'ASC' }]
              : [];
      searchReq = {
        filters: rawBody.filters as Record<string, unknown>,
        pagination: {
          page: typeof rawBody.page === 'number' ? rawBody.page : (qPage ?? 0),
          size: typeof rawBody.size === 'number' ? rawBody.size : (qSize ?? 20),
        },
        sort,
      };
    } else {
      const sort = qSortField
        ? [{ field: qSortField, direction: qSortDir ?? 'ASC' }]
        : operation.portloom?.defaultSort
          ? [{ field: operation.portloom.defaultSort.field, direction: operation.portloom.defaultSort.direction ?? 'ASC' }]
          : [];
      searchReq = {
        filters: rawBody,
        pagination: { page: qPage ?? 0, size: qSize ?? 20 },
        sort,
      };
    }

    const records = this.getCollection(collection).map((r) =>
      this.decorateRecord(r, operation.includeAllowedFlows, fsm),
    );
    const result = executeSearch(records, searchReq, operation.requestSchema);
    return { status: operation.successStatus, data: result };
  }

  private handleFsmCreate(
    fsm: MockFsmConfig,
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    session: SessionState,
  ): OperationResult {
    const input = clone((request.body ?? {}) as Record<string, unknown>);
    const guardError = fsm.createGuard?.(input, session);
    if (guardError) {
      throw new PortloomProblemError(
        createProblemDetail(400, 'Domain Validation Failed', guardError, {
          errorCode: 'GUARD_REJECTED',
        }),
      );
    }
    const idField = fsm.idField ?? 'id';
    const baseRecord: Record<string, unknown> = {
      ...input,
      [idField]: input[idField] ?? createId(),
      [fsm.stateField]: fsm.initialState,
    };
    const finalRecord = fsm.beforeCreate ? fsm.beforeCreate(baseRecord, session) : baseRecord;
    const stored: StoredRecord = { data: clone(finalRecord), version: 1 };
    this.getCollection(fsm.collection).unshift(stored);
    this.persist();
    this.emitInvalidation(fsm.collection, String(stored.data[idField]));
    const data = this.decorateRecord(stored, operation.includeAllowedFlows, fsm);
    return {
      status: operation.successStatus,
      data,
      etag: `"${stored.version}"`,
      allowedFlows: Array.isArray(data._allowedFlows) ? (data._allowedFlows as string[]) : undefined,
    };
  }

  private handleFsmTransition(
    fsm: MockFsmConfig,
    transition: MockFsmTransition,
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    session: SessionState,
  ): OperationResult {
    const idField = fsm.idField ?? 'id';
    const keyParam = operation.pathParams[0] ?? 'id';
    const id = request.pathParams?.[keyParam];
    const row = this.getCollection(fsm.collection).find((r) => String(r.data[idField]) === String(id));
    if (!row) {
      throw new PortloomProblemError(
        createProblemDetail(404, 'Resource Not Found', `${fsm.collection} '${String(id)}' not found.`, {
          errorCode: 'RESOURCE_NOT_FOUND',
        }),
      );
    }

    const expectedVersion = parseIfMatchVersion(request.ifMatch);
    if (expectedVersion !== undefined && expectedVersion !== row.version) {
      throw new PortloomProblemError(
        createProblemDetail(
          409,
          'Optimistic Lock Conflict',
          `Version mismatch for ${fsm.collection} '${String(id)}': expected ${expectedVersion}, actual ${row.version}.`,
          { errorCode: 'OPTIMISTIC_LOCK_CONFLICT' },
        ),
      );
    }

    const currentState = String(row.data[fsm.stateField] ?? '');
    if (!transition.stateIn.includes(currentState)) {
      throw new PortloomProblemError(
        createProblemDetail(
          409,
          'Invalid State Transition',
          `Operation '${transition.operationId}' is not allowed from state '${currentState}'.`,
          { errorCode: 'INVALID_STATE_TRANSITION' },
        ),
      );
    }

    const guardError = transition.guard?.(clone(row.data), request.body, session);
    if (guardError) {
      throw new PortloomProblemError(
        createProblemDetail(400, 'Domain Validation Failed', guardError, {
          errorCode: 'GUARD_REJECTED',
        }),
      );
    }

    const mutated = transition.mutate
      ? transition.mutate(clone(row.data), request.body, session)
      : clone(row.data);
    mutated[fsm.stateField] = transition.toState;
    row.data = mutated;
    row.version += 1;
    this.persist();
    this.emitInvalidation(fsm.collection, String(row.data[idField]));
    const data = this.decorateRecord(row, operation.includeAllowedFlows, fsm);
    return {
      status: operation.successStatus,
      data,
      etag: `"${row.version}"`,
      allowedFlows: Array.isArray(data._allowedFlows) ? (data._allowedFlows as string[]) : undefined,
    };
  }

  private persist(): void {
    if (!this.storage) {
      return;
    }
    const payload: PersistedMockState = {
      collections: Object.fromEntries(this.collections.entries()),
    };
    this.storage.setItem(this.storageKey, JSON.stringify(payload));
  }

  private loadFromStorage(): PersistedMockState | undefined {
    if (!this.storage) {
      return undefined;
    }
    const raw = this.storage.getItem(this.storageKey);
    if (!raw) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(raw) as PersistedMockState;
      if (parsed && typeof parsed.collections === 'object') {
        return parsed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
}
