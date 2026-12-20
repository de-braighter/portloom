export type AvailabilityStatus = 'ACTIVE' | 'UNAVAILABLE' | 'FAILED_START';

export interface OrderLinePayload {
  position: number;
  productId: string;
  quantity: number;
}

export interface CreateOrderPayload {
  customerId: string;
  amount: string;
  currency: string;
  lines: OrderLinePayload[];
}

export interface OrderDto {
  id: string;
  customerId: string;
  status: string;
  amount: string;
  currency: string;
  lines: OrderLinePayload[];
  _allowedFlows?: string[];
  _blockedFlows?: Record<string, string>;
  allowedTransitions?: string[];
}

export interface NormalizedOrder {
  id: string;
  customerId: string;
  status: string;
  amount: string;
  currency: string;
  lines: OrderLinePayload[];
  allowedFlows: string[];
  rawKeys: string[];
  etag: string | null;
}

export interface ActorTokenInput {
  userId: string;
  tenantId: string;
  email: string;
  displayName: string;
  roles: string[];
  scopes: string[];
  ttlSeconds?: number;
}

export interface RecordedUpstreamCall {
  opRef: string;
  method: string;
  path: string;
  idempotencyKey: string | null;
  body: unknown;
  timestampIso: string;
}

export interface BackendDescriptor {
  id: string;
  language: string;
  label: string;
  status: AvailabilityStatus;
  reason?: string;
  binaryOrEntry?: string;
}

export interface RunningBackend extends BackendDescriptor {
  status: 'ACTIVE';
  httpUrl: string;
  controlUrl: string;
  startupMs: number;
  stop: () => Promise<void>;
  stderrTail: () => string;
}

export interface ClientDescriptor {
  id: string;
  kind: 'browser' | 'native' | 'cli' | 'mcp' | 'http';
  label: string;
  status: AvailabilityStatus;
  reason?: string;
  targetPath?: string;
}

export interface ClientOperationResult<T = unknown> {
  ok: boolean;
  status: number;
  etag: string | null;
  latencyMs: number;
  data: T | null;
  rawText: string;
  contentType: string;
  error?: string;
  domProof?: string;
}

export interface RelayStageRecord {
  stage: number;
  title: string;
  clientId: string;
  backendId: string;
  operation: string;
  statusCode: number;
  orderStatus: string;
  etag: string | null;
  latencyMs: number;
  assertions: string[];
  passed: boolean;
  detail?: string;
}

export interface ParityEntry {
  backendId: string;
  httpStatus: number;
  etag: string | null;
  orderStatus: string;
  amount: string;
  currency: string;
  lineCount: number;
  allowedFlows: string[];
  latencyMs: number;
  matchesCanonical: boolean;
  diff?: string;
}

export interface OlympicRelayReport {
  orderId: string;
  autoApproveOrderId: string;
  passed: boolean;
  stages: RelayStageRecord[];
  parity: ParityEntry[];
  upstreamCalls: RecordedUpstreamCall[];
  outboxEventTypes: string[];
  totalDurationMs: number;
}

export interface MatrixCellResult {
  clientId: string;
  backendId: string;
  passed: boolean;
  transitionsChecked: string[];
  createLatencyMs: number;
  readLatencyMs: number;
  submitLatencyMs: number;
  staleConflictStatus: number;
  approveLatencyMs: number;
  totalLatencyMs: number;
  finalStatus: string;
  finalEtag: string | null;
  error?: string;
}

export interface CrossMatrixReport {
  passed: boolean;
  cells: MatrixCellResult[];
  totalDurationMs: number;
}

export const RELAY_CONSTANTS = {
  CUST_ACME: '11111111-1111-4111-8111-111111111101',
  CUST_NORDIC: '11111111-1111-4111-8111-111111111102',
  PROD_VALVE: '33333333-3333-4333-8333-333333333301',
  PROD_SENSOR: '33333333-3333-4333-8333-333333333302',
  TENANT_ACME: '11111111-1111-4111-8111-111111111111',
  TENANT_OTHER: '22222222-2222-4222-8222-222222222222',
  ACTOR_MANAGER_ID: '99999999-9999-4999-8999-999999999901',
  ACTOR_CLERK_ID: '99999999-9999-4999-8999-999999999903',
  ALL_SCOPES: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
  READ_WRITE_SCOPES: ['orders:read', 'orders:write'],
} as const;
