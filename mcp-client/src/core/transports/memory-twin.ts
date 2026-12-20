import { executeSearch } from '../filter-engine.js';
import { fieldErrorsToRecord, validateForm } from '../json-schema-validator.js';
import { PortloomProblemError, createProblemDetail } from '../problem-detail.js';
import type {
  OpenApiDocument,
  OperationInvokeRequest,
  OperationResult,
  ResolvedOperation,
  SearchRequest,
  SessionState,
  SortDirection,
  TransportAdapter,
} from '../types.js';

export interface StoredRecord {
  data: Record<string, unknown>;
  version: number;
}

export interface TwinFsmTransition {
  operationId: string;
  stateIn: string[];
  toState: string;
  blockedReason?: string;
  guard?: (
    record: Record<string, unknown>,
    input: unknown,
    session: SessionState,
  ) => string | undefined;
  mutate?: (
    record: Record<string, unknown>,
    input: unknown,
    session: SessionState,
  ) => Record<string, unknown>;
}

export interface TwinFsmConfig {
  collection: string;
  stateField: string;
  initialState: string;
  terminalStates?: string[];
  idField?: string;
  readOperationId?: string;
  searchOperationId?: string;
  createOperationId?: string;
  transitions: TwinFsmTransition[];
  createGuard?: (input: Record<string, unknown>, session: SessionState) => string | undefined;
}

export type TwinOperationHandler = (ctx: {
  operation: ResolvedOperation;
  request: OperationInvokeRequest;
  session: SessionState;
  adapter: MemoryTwinAdapter;
}) => Promise<OperationResult> | OperationResult;

export interface MemoryTwinOptions {
  openApi?: OpenApiDocument;
  seed?: Record<string, Array<Record<string, unknown>>>;
  fsms?: TwinFsmConfig[];
  collectionByOperation?: Record<string, string>;
  validateRequests?: boolean;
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
  return structuredClone(value);
}

/**
 * In-memory Portloom Contract Twin executing JSON Schema validation, FilterExpression search,
 * optimistic locking (ETag/If-Match), and declarative FSM transitions with `_allowedFlows`
 * and `_blockedFlows` without needing a running backend process.
 */
export class MemoryTwinAdapter implements TransportAdapter {
  readonly kind = 'memory-twin' as const;

  private readonly openApi?: OpenApiDocument;
  private readonly validateRequests: boolean;
  private readonly collections = new Map<string, StoredRecord[]>();
  private readonly handlers = new Map<string, TwinOperationHandler>();
  private readonly fsmByReadOp = new Map<string, TwinFsmConfig>();
  private readonly fsmBySearchOp = new Map<string, TwinFsmConfig>();
  private readonly fsmByCreateOp = new Map<string, TwinFsmConfig>();
  private readonly fsmByTransitionOp = new Map<
    string,
    { fsm: TwinFsmConfig; transition: TwinFsmTransition }
  >();
  private readonly collectionByOperation: Record<string, string>;

  constructor(options: MemoryTwinOptions = {}) {
    this.openApi = options.openApi;
    this.validateRequests = options.validateRequests ?? true;
    this.collectionByOperation = options.collectionByOperation ?? {};

    if (options.seed) {
      for (const [name, rows] of Object.entries(options.seed)) {
        this.collections.set(
          name,
          rows.map((data) => ({ data: clone(data), version: 1 })),
        );
      }
    }
    for (const fsm of options.fsms ?? []) {
      this.registerFsm(fsm);
    }
  }

  registerHandler(operationId: string, handler: TwinOperationHandler): this {
    this.handlers.set(operationId, handler);
    return this;
  }

  registerFsm(fsm: TwinFsmConfig): this {
    if (fsm.readOperationId) this.fsmByReadOp.set(fsm.readOperationId, fsm);
    if (fsm.searchOperationId) this.fsmBySearchOp.set(fsm.searchOperationId, fsm);
    if (fsm.createOperationId) this.fsmByCreateOp.set(fsm.createOperationId, fsm);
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

  async execute<T = unknown>(
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    session: SessionState,
  ): Promise<OperationResult<T>> {
    if (
      this.validateRequests &&
      operation.requestSchema &&
      request.body !== undefined &&
      !this.isSearchRequestEnvelope(operation, request.body)
    ) {
      const validation = validateForm(request.body, operation.requestSchema, this.openApi);
      if (!validation.valid) {
        throw new PortloomProblemError(
          createProblemDetail(
            400,
            'Domain Validation Failed',
            'One or more fields failed validation.',
            {
              errorCode: 'VALIDATION_FAILED',
              fieldErrors: fieldErrorsToRecord(validation.errors),
            },
          ),
        );
      }
    }

    const customHandler = this.handlers.get(operation.operationId);
    if (customHandler) {
      return (await customHandler({ operation, request, session, adapter: this })) as OperationResult<T>;
    }

    const createFsm = this.fsmByCreateOp.get(operation.operationId);
    if (createFsm) {
      return this.handleFsmCreate(createFsm, operation, request, session) as OperationResult<T>;
    }

    const transEntry = this.fsmByTransitionOp.get(operation.operationId);
    if (transEntry) {
      return this.handleFsmTransition(
        transEntry.fsm,
        transEntry.transition,
        operation,
        request,
        session,
      ) as OperationResult<T>;
    }

    const readFsm = this.fsmByReadOp.get(operation.operationId);
    if (readFsm) {
      return this.handleRead(
        readFsm.collection,
        readFsm.idField ?? 'id',
        operation,
        request,
        readFsm,
      ) as OperationResult<T>;
    }

    const searchFsm = this.fsmBySearchOp.get(operation.operationId);
    if (searchFsm) {
      return this.handleSearch(searchFsm.collection, operation, request, searchFsm) as OperationResult<T>;
    }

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
        'Twin Operation Not Configured',
        `No MemoryTwinAdapter handler or collection configured for operation '${operation.operationId}'.`,
        { errorCode: 'TWIN_NOT_CONFIGURED' },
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
    fsm: TwinFsmConfig,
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
          blocked[t.operationId] = guardErr;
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
    fsm?: TwinFsmConfig,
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
    fsm?: TwinFsmConfig,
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
      blockedFlows:
        typeof data._blockedFlows === 'object' && data._blockedFlows !== null
          ? (data._blockedFlows as Record<string, string>)
          : undefined,
    };
  }

  private handleSearch(
    collection: string,
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    fsm?: TwinFsmConfig,
  ): OperationResult {
    const rawBody = (request.body ?? {}) as Record<string, unknown>;
    const qPage =
      request.queryParams?.page !== undefined ? Number(request.queryParams.page) : undefined;
    const qSize =
      request.queryParams?.size !== undefined ? Number(request.queryParams.size) : undefined;
    const qSortField = request.queryParams?.sortField
      ? String(request.queryParams.sortField)
      : undefined;
    const qSortDir = request.queryParams?.sortDirection
      ? (String(request.queryParams.sortDirection).toUpperCase() as SortDirection)
      : undefined;

    let searchReq: SearchRequest;
    if ('filters' in rawBody && typeof rawBody.filters === 'object' && rawBody.filters !== null) {
      const sort = Array.isArray(rawBody.sort)
        ? (rawBody.sort as SearchRequest['sort'])
        : rawBody.sortField
          ? [
              {
                field: String(rawBody.sortField),
                direction: (rawBody.sortDirection as SortDirection) ?? 'ASC',
              },
            ]
          : qSortField
            ? [{ field: qSortField, direction: qSortDir ?? 'ASC' }]
            : operation.portloom?.defaultSort
              ? [
                  {
                    field: operation.portloom.defaultSort.field,
                    direction: operation.portloom.defaultSort.direction ?? 'ASC',
                  },
                ]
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
          ? [
              {
                field: operation.portloom.defaultSort.field,
                direction: operation.portloom.defaultSort.direction ?? 'ASC',
              },
            ]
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
    fsm: TwinFsmConfig,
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
    const record: Record<string, unknown> = {
      ...input,
      [idField]: input[idField] ?? createId(),
      [fsm.stateField]: fsm.initialState,
    };
    const stored: StoredRecord = { data: clone(record), version: 1 };
    this.getCollection(fsm.collection).unshift(stored);
    const data = this.decorateRecord(stored, operation.includeAllowedFlows, fsm);
    return {
      status: operation.successStatus,
      data,
      etag: `"${stored.version}"`,
      allowedFlows: Array.isArray(data._allowedFlows) ? (data._allowedFlows as string[]) : undefined,
      blockedFlows:
        typeof data._blockedFlows === 'object' && data._blockedFlows !== null
          ? (data._blockedFlows as Record<string, string>)
          : undefined,
    };
  }

  private handleFsmTransition(
    fsm: TwinFsmConfig,
    transition: TwinFsmTransition,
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

    const data = this.decorateRecord(row, operation.includeAllowedFlows, fsm);
    return {
      status: operation.successStatus,
      data,
      etag: `"${row.version}"`,
      allowedFlows: Array.isArray(data._allowedFlows) ? (data._allowedFlows as string[]) : undefined,
      blockedFlows:
        typeof data._blockedFlows === 'object' && data._blockedFlows !== null
          ? (data._blockedFlows as Record<string, string>)
          : undefined,
    };
  }
}

export const ORDERS_DEMO_IDS = {
  custAcme: '11111111-1111-4111-8111-111111111101',
  custNordic: '11111111-1111-4111-8111-111111111102',
  custHelvetia: '11111111-1111-4111-8111-111111111103',
  orderDraft: '22222222-2222-4222-8222-222222222201',
  orderSubmitted: '22222222-2222-4222-8222-222222222202',
  orderReview: '22222222-2222-4222-8222-222222222203',
  orderApproved: '22222222-2222-4222-8222-222222222204',
  prodValve: '33333333-3333-4333-8333-333333333301',
  prodSensor: '33333333-3333-4333-8333-333333333302',
  prodPump: '33333333-3333-4333-8333-333333333303',
} as const;

export const ORDERS_DEMO_SEED: Record<string, Array<Record<string, unknown>>> = {
  CustomerDto: [
    {
      id: ORDERS_DEMO_IDS.custAcme,
      customerNumber: 'CUST-1001',
      name: 'Acme Industrial GmbH',
      blocked: false,
      autoApproveLimit: '5000.00',
    },
    {
      id: ORDERS_DEMO_IDS.custNordic,
      customerNumber: 'CUST-1002',
      name: 'Nordic Robotics AB',
      blocked: false,
      autoApproveLimit: '12500.00',
    },
    {
      id: ORDERS_DEMO_IDS.custHelvetia,
      customerNumber: 'CUST-1003',
      name: 'Helvetia Precision AG',
      blocked: true,
      autoApproveLimit: '0.00',
    },
  ],
  OrderDto: [
    {
      id: ORDERS_DEMO_IDS.orderDraft,
      customerId: ORDERS_DEMO_IDS.custAcme,
      status: 'DRAFT',
      amount: '1490.00',
      currency: 'EUR',
      lines: [
        { position: 1, productId: ORDERS_DEMO_IDS.prodValve, quantity: 4 },
        { position: 2, productId: ORDERS_DEMO_IDS.prodSensor, quantity: 2 },
      ],
    },
    {
      id: ORDERS_DEMO_IDS.orderSubmitted,
      customerId: ORDERS_DEMO_IDS.custNordic,
      status: 'SUBMITTED',
      amount: '6400.00',
      currency: 'EUR',
      lines: [{ position: 1, productId: ORDERS_DEMO_IDS.prodPump, quantity: 1 }],
    },
    {
      id: ORDERS_DEMO_IDS.orderReview,
      customerId: ORDERS_DEMO_IDS.custHelvetia,
      status: 'UNDER_REVIEW',
      amount: '18200.00',
      currency: 'CHF',
      lines: [{ position: 1, productId: ORDERS_DEMO_IDS.prodPump, quantity: 3 }],
    },
    {
      id: ORDERS_DEMO_IDS.orderApproved,
      customerId: ORDERS_DEMO_IDS.custAcme,
      status: 'APPROVED',
      amount: '820.50',
      currency: 'EUR',
      lines: [{ position: 1, productId: ORDERS_DEMO_IDS.prodSensor, quantity: 5 }],
    },
  ],
  ChangeSetDto: [
    {
      id: 'panel-chips',
      status: 'CONFLICT',
      subtitle: 'Chips in tone · sdlc:D-212',
      metaLine: '3 nodes · fork 128',
      reason: 'Reason sdlc:D-212 "Chips show their tone"',
      testTarget: 'concept-map-test@57',
      productiveTarget: 'concept-map@134',
      forkRevision: 128,
      testRevision: 57,
      productiveRevision: 134,
      writeSummary: '3 nodes, values of test 57',
      unchangedNodes: 'skin:jacquard, markup:node-fields, app:explore',
      promotionKey: 'promote.panel-chips.57',
      nodes: [
        {
          nodeId: 'skin:jacquard',
          nodeKind: 'token role',
          removedLine: '--j-ok: step(green,6)',
          addedLine: '--j-ok: step(green,5)',
          testSummary: '1 token updated',
          productionStatus: 'equal to fork',
          conflicted: false,
        },
        {
          nodeId: 'markup:node-fields',
          nodeKind: 'component',
          addedLine: 'class: tone-{item.tone} on chip',
          testSummary: '+1 row · 0 removed',
          productionStatus: 'equal to fork',
          conflicted: false,
        },
        {
          nodeId: 'app:explore',
          nodeKind: 'page',
          addedLine: 'uses markup:node-fields for #panel',
          testSummary: 'slot binding updated',
          productionStatus: 'changed at 133 by stibos',
          conflicted: true,
          resolution: 'UNRESOLVED',
          forkValue: '#panel -> node-fields-v5',
          testValue: '#panel -> node-fields',
          productionValue: '#panel -> node-fields-v5\n#head -> node-head',
        },
      ],
      gateChecks: [
        {
          id: 'scenarios',
          label: 'Scenarios 14 of 14 green',
          verdict: 'PASS',
          detail: 'vocabulary explore, context long-titles',
        },
        {
          id: 'rules',
          label: 'Rules 0 violations',
          verdict: 'PASS',
          detail: 'cascade, contrast 4.8:1, apps 0.10.0',
        },
        {
          id: 'dry-run',
          label: 'Dry run on production',
          verdict: 'REFUSED',
          detail: 'unchanged app:explore moved at 133',
        },
      ],
    },
    {
      id: 'lead-statement',
      status: 'OPEN',
      subtitle: 'Statement as lead · sdlc:I-88',
      metaLine: '1 node · fork 131',
      reason: 'Reason sdlc:I-88 "Promote lead summary typography"',
      testTarget: 'concept-map-test@58',
      productiveTarget: 'concept-map@134',
      forkRevision: 131,
      testRevision: 58,
      productiveRevision: 134,
      writeSummary: '1 node, values of test 58',
      unchangedNodes: 'markup:lead-statement',
      promotionKey: 'promote.lead-statement.58',
      nodes: [
        {
          nodeId: 'markup:lead-statement',
          nodeKind: 'component',
          addedLine: 'font-size: var(--j-lead-lg)',
          testSummary: '+1 row · 0 removed',
          productionStatus: 'equal to fork',
          conflicted: false,
        },
      ],
      gateChecks: [
        {
          id: 'scenarios',
          label: 'Scenarios 14 of 14 green',
          verdict: 'PASS',
          detail: 'all suites passing',
        },
        { id: 'rules', label: 'Rules 0 violations', verdict: 'PASS', detail: 'contrast 5.2:1' },
        {
          id: 'dry-run',
          label: 'Dry run on production',
          verdict: 'PENDING',
          detail: 'press Ctrl+J (Judge) to verify',
        },
      ],
    },
  ],
};

export interface OrdersTwinOptions {
  maintenanceActive?: boolean;
  bannerMessage?: string;
}

export function createOrdersTwinAdapter(
  openApi: OpenApiDocument,
  options: OrdersTwinOptions = {},
): MemoryTwinAdapter {
  const maintenanceActive = options.maintenanceActive ?? true;
  const bannerMessage =
    options.bannerMessage ??
    'Scheduled Browser-Twin demo window: changes stay in local in-memory storage.';

  const adapter = new MemoryTwinAdapter({
    openApi,
    seed: ORDERS_DEMO_SEED,
    collectionByOperation: {
      searchCustomers: 'CustomerDto',
      getCustomer: 'CustomerDto',
    },
    fsms: [
      {
        collection: 'OrderDto',
        stateField: 'status',
        initialState: 'DRAFT',
        terminalStates: ['APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED'],
        readOperationId: 'getOrder',
        searchOperationId: 'searchOrders',
        createOperationId: 'createOrderDraft',
        createGuard: (input) => {
          const lines = input.lines;
          if (!Array.isArray(lines) || lines.length === 0) {
            return 'An order must contain at least one line item.';
          }
          return undefined;
        },
        transitions: [
          { operationId: 'submitOrder', stateIn: ['DRAFT'], toState: 'SUBMITTED' },
          {
            operationId: 'managerApprove',
            stateIn: ['SUBMITTED', 'UNDER_REVIEW'],
            toState: 'APPROVED',
          },
          {
            operationId: 'cancelOrder',
            stateIn: ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW'],
            toState: 'CANCELLED',
          },
        ],
      },
      {
        collection: 'ChangeSetDto',
        stateField: 'status',
        initialState: 'OPEN',
        terminalStates: ['PROMOTED', 'DROPPED'],
        readOperationId: 'getChangeSet',
        searchOperationId: 'searchChangeSets',
        transitions: [
          {
            operationId: 'judgeChangeSet',
            stateIn: ['CONFLICT', 'OPEN', 'READY'],
            toState: 'READY',
            guard: (record) => {
              const nodes = (record.nodes ?? []) as Array<Record<string, unknown>>;
              const unresolved = nodes.some(
                (n) => n.conflicted && (!n.resolution || n.resolution === 'UNRESOLVED'),
              );
              return unresolved
                ? 'Resolve all 3-way node conflicts before judging the gate.'
                : undefined;
            },
            mutate: (record) => {
              const checks = ((record.gateChecks ?? []) as Array<Record<string, unknown>>).map(
                (c) =>
                  c.id === 'dry-run'
                    ? { ...c, verdict: 'PASS', detail: 'clean merge against production verified' }
                    : c,
              );
              return { ...record, gateChecks: checks };
            },
          },
          {
            operationId: 'promoteChangeSet',
            stateIn: ['READY'],
            toState: 'PROMOTED',
            blockedReason: 'Promote waits for a green gate',
            mutate: (record) => {
              const nextProd = Number(record.productiveRevision ?? 134) + 1;
              return {
                ...record,
                productiveRevision: nextProd,
                productiveTarget: `concept-map@${nextProd}`,
                metaLine: `${(record.nodes as unknown[] | undefined)?.length ?? 0} nodes · into ${nextProd}`,
              };
            },
          },
          {
            operationId: 'revertChangeSet',
            stateIn: ['CONFLICT', 'OPEN', 'READY'],
            toState: 'DROPPED',
          },
        ],
      },
    ],
  });

  adapter.registerHandler('getPublicSystemStatus', () => ({
    status: 200,
    data: { maintenanceActive, bannerMessage },
  }));

  let pendingMfaEmail: string | undefined;

  adapter.registerHandler('loginWithPassword', ({ request }) => {
    const body = (request.body ?? {}) as { email?: string; password?: string };
    const email = (body.email ?? '').trim().toLowerCase();
    if (!email || (body.password ?? '').length < 4) {
      throw new PortloomProblemError(
        createProblemDetail(401, 'Invalid Credentials', 'Please check your email and password.', {
          errorCode: 'INVALID_CREDENTIALS',
        }),
      );
    }
    if (email === 'mfa@portloom.dev') {
      pendingMfaEmail = email;
      return {
        status: 200,
        data: { step: 'MFA_REQUIRED', mfaChallengeId: 'challenge-demo-001' },
      };
    }
    return {
      status: 200,
      data: {
        step: 'AUTHENTICATED',
        token: 'demo-jwt-direct',
        actor: {
          userId: '99999999-9999-4999-8999-999999999901',
          tenantId: '88888888-8888-4888-8888-888888888801',
          email,
          displayName: 'Alex Mercer',
          roles: ['MANAGER'],
          scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
        },
      },
    };
  });

  adapter.registerHandler('verifyMfaCode', ({ request }) => {
    const body = (request.body ?? {}) as { code?: string };
    if (body.code !== '123456') {
      throw new PortloomProblemError(
        createProblemDetail(400, 'Invalid MFA Code', 'Enter demo verification code 123456.', {
          errorCode: 'INVALID_MFA_CODE',
          fieldErrors: { code: ['Verification code must be 123456 in demo mode.'] },
        }),
      );
    }
    return {
      status: 200,
      data: {
        token: 'demo-jwt-mfa',
        actor: {
          userId: '99999999-9999-4999-8999-999999999902',
          tenantId: '88888888-8888-4888-8888-888888888801',
          email: pendingMfaEmail ?? 'mfa@portloom.dev',
          displayName: 'Jordan Vance (MFA)',
          roles: ['MANAGER'],
          scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
        },
      },
    };
  });

  adapter.registerHandler('submitSupportQuestion', () => ({
    status: 201,
    data: {
      ticketId: `SUP-${Math.floor(1000 + Math.random() * 9000)}`,
      receivedAt: new Date().toISOString(),
    },
  }));

  adapter.registerHandler('resolveChangeSetConflict', ({ request, adapter: twin }) => {
    const id = request.pathParams?.id;
    const body = (request.body ?? {}) as { nodeId?: string; resolution?: string };
    const row = twin.getCollection('ChangeSetDto').find((r) => String(r.data.id) === String(id));
    if (!row) {
      throw new PortloomProblemError(
        createProblemDetail(404, 'Not Found', `Change set '${String(id)}' not found.`),
      );
    }
    const nodes = ((row.data.nodes ?? []) as Array<Record<string, unknown>>).map((n) =>
      n.nodeId === body.nodeId
        ? {
            ...n,
            resolution: body.resolution,
            productionStatus: `resolved (${body.resolution?.toLowerCase().replace(/_/g, ' ')})`,
          }
        : n,
    );
    const anyUnresolved = nodes.some(
      (n) => n.conflicted && (!n.resolution || n.resolution === 'UNRESOLVED'),
    );
    row.data = {
      ...row.data,
      nodes,
      status: anyUnresolved ? 'CONFLICT' : 'OPEN',
    };
    row.version += 1;
    const allowedFlows = anyUnresolved ? [] : ['judgeChangeSet', 'revertChangeSet'];
    const blockedFlows: Record<string, string> = {
      ...(anyUnresolved
        ? { judgeChangeSet: 'Resolve all 3-way node conflicts before judging the gate.' }
        : {}),
      promoteChangeSet: 'Promote waits for a green gate',
    };
    return {
      status: 200,
      data: {
        ...clone(row.data),
        _allowedFlows: allowedFlows,
        _blockedFlows: blockedFlows,
      },
      etag: `"${row.version}"`,
      allowedFlows,
      blockedFlows,
    };
  });

  adapter.registerHandler('pullFromProductive', ({ adapter: twin }) => {
    let synced = 0;
    for (const r of twin.getCollection('ChangeSetDto')) {
      if (r.data.status === 'OPEN' || r.data.status === 'CONFLICT') {
        synced += 1;
      }
    }
    return {
      status: 200,
      data: { productiveRevision: 134, syncedCount: synced },
    };
  });

  return adapter;
}
