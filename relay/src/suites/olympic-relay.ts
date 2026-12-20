import {
  diffNormalizedOrders,
  httpRequestJson,
  normalizeDecimal,
  normalizeEtag,
  normalizeOrder,
  roundMs,
} from '../http-utils.ts';
import type { RelayClientDriver } from '../clients.ts';
import type { OidcJwtIssuer, SharedDatabaseHost, UpstreamStubServer } from '../infra.ts';
import {
  RELAY_CONSTANTS,
  type ClientDescriptor,
  type CreateOrderPayload,
  type OlympicRelayReport,
  type OrderDto,
  type ParityEntry,
  type RelayStageRecord,
  type RunningBackend,
} from '../types.ts';

function requireClient(clients: RelayClientDriver[], requiredId: string): RelayClientDriver {
  const found = clients.find((c) => c.descriptor.id === requiredId);
  if (!found) {
    const activeIds = clients.map((c) => c.descriptor.id).join(', ');
    throw new Error(`Required client '${requiredId}' is not active in Olympic Relay (active: [${activeIds}]).`);
  }
  return found;
}

function pickBackend(backends: RunningBackend[], preferredId: string, fallbackIndex: number): RunningBackend {
  return backends.find((b) => b.id === preferredId) ?? backends[fallbackIndex % backends.length]!;
}

function verifyStageUiProof(
  descriptor: ClientDescriptor,
  domProof: string | undefined,
  expectedStatus: 'DRAFT' | 'SUBMITTED' | 'APPROVED',
): boolean {
  if (descriptor.kind === 'http') {
    return true;
  }
  const trimmed = (domProof ?? '').trim();
  if (!trimmed) {
    return false;
  }
  if (descriptor.kind === 'browser') {
    return trimmed.toUpperCase().includes(`BADGE=${expectedStatus}`);
  }
  if (descriptor.id === 'win32-uiclient') {
    return trimmed.startsWith('win32kit.HWND(') && trimmed.toUpperCase().includes(`BADGE=${expectedStatus}`);
  }
  if (descriptor.id === 'tui') {
    return trimmed.startsWith('tuikit.ScreenBuffer(120x40)') && trimmed.toUpperCase().includes(`STATUS=${expectedStatus}`);
  }
  return trimmed.length > 0;
}

/**
 * Suite A: "Olympic Polyglot Relay"
 * Passes ONE single Order step-by-step across different UI technologies AND backend languages
 * over a single shared relational H2 PgServer/TCP database with zero contract changes.
 */
export async function runOlympicPolyglotRelay(params: {
  db: SharedDatabaseHost;
  jwt: OidcJwtIssuer;
  stubs: UpstreamStubServer;
  backends: RunningBackend[];
  clients: RelayClientDriver[];
}): Promise<OlympicRelayReport> {
  const { db, jwt, stubs, backends, clients } = params;
  if (backends.length < 2) {
    throw new Error(`Olympic Relay requires at least 2 active backends, found ${backends.length}.`);
  }

  const suiteStart = performance.now();
  await db.reset();
  stubs.clearCalls();

  const managerToken = jwt.signDefaultManager(RELAY_CONSTANTS.TENANT_ACME, RELAY_CONSTANTS.ALL_SCOPES);
  const clerkToken = jwt.signDefaultManager(RELAY_CONSTANTS.TENANT_ACME, RELAY_CONSTANTS.READ_WRITE_SCOPES);
  const tamperedToken = jwt.signTamperedToken({
    userId: RELAY_CONSTANTS.ACTOR_MANAGER_ID,
    tenantId: RELAY_CONSTANTS.TENANT_ACME,
    email: 'evil@portloom.dev',
    displayName: 'Tampered',
    roles: ['MANAGER'],
    scopes: [...RELAY_CONSTANTS.ALL_SCOPES],
  });

  const stages: RelayStageRecord[] = [];
  const createPayload: CreateOrderPayload = {
    customerId: RELAY_CONSTANTS.CUST_ACME,
    amount: '1490.00',
    currency: 'EUR',
    lines: [
      { position: 1, productId: RELAY_CONSTANTS.PROD_VALVE, quantity: 4 },
      { position: 2, productId: RELAY_CONSTANTS.PROD_SENSOR, quantity: 2 },
    ],
  };

  // --- Stage 1: Angular (Browser CDP) -> Go Native: createDraft (2 lines, ETag "0") using live lookup ---
  const client1 = requireClient(clients, 'angular');
  const backend1 = pickBackend(backends, 'go', 0);
  const createRes = await client1.createOrderDraft(backend1.httpUrl, managerToken, createPayload);
  const orderId = createRes.data?.id ?? '';
  const s1Assertions: string[] = [];
  const s1UiProofOk = verifyStageUiProof(client1.descriptor, createRes.domProof, 'DRAFT');
  let s1Pass = createRes.ok && createRes.status === 201 && Boolean(orderId) && s1UiProofOk;
  if (createRes.data) {
    s1Pass = s1Pass && createRes.data.status === 'DRAFT';
    s1Pass = s1Pass && normalizeEtag(createRes.etag) === '"0"';
    const flows = createRes.data._allowedFlows ?? [];
    s1Pass = s1Pass && flows.includes('submitOrder') && flows.includes('cancelOrder');
    s1Assertions.push(
      `status=${createRes.data.status}`,
      `ETag=${String(createRes.etag)}`,
      `_allowedFlows=${JSON.stringify(flows)}`,
      `uiProof=${String(s1UiProofOk)}`,
    );
  }
  const sqlLinesAfterCreate = orderId
    ? await db.query(`SELECT COUNT(*) AS cnt FROM order_lines WHERE order_id = '${orderId}'`)
    : [];
  const sqlOrdersAfterCreate = orderId
    ? await db.query(`SELECT status, total_amount, total_currency, version FROM orders WHERE id = '${orderId}'`)
    : [];
  const lineCnt1 = Number(sqlLinesAfterCreate[0]?.cnt ?? 0);
  const dbAmount1 = normalizeDecimal(sqlOrdersAfterCreate[0]?.total_amount as string | undefined);
  s1Pass = s1Pass && lineCnt1 === 2 && dbAmount1 === '1490.00' && sqlOrdersAfterCreate[0]?.total_currency === 'EUR';
  s1Assertions.push(`SQL orders=${dbAmount1} EUR v${String(sqlOrdersAfterCreate[0]?.version)}`, `SQL order_lines=${lineCnt1}`);

  stages.push({
    stage: 1,
    title: 'Create Draft Order (2 lines) via Angular Browser Lookup in shared DB',
    clientId: client1.descriptor.id,
    backendId: backend1.id,
    operation: 'createOrderDraft',
    statusCode: createRes.status,
    orderStatus: createRes.data?.status ?? 'ERR',
    etag: createRes.etag,
    latencyMs: createRes.latencyMs,
    assertions: s1Assertions,
    passed: s1Pass,
    detail: createRes.error ?? createRes.domProof,
  });

  if (!orderId) {
    throw new Error(`Stage 1 failed to create order: ${createRes.error ?? 'empty orderId'}`);
  }

  // --- Stage 2: React (Browser CDP) -> Rust: read identical order & trigger submitOrder ---
  const client2 = requireClient(clients, 'react');
  const backend2 = pickBackend(backends, 'rust', 1);
  const readRes2 = await client2.readOrder(backend2.httpUrl, managerToken, orderId);
  const s2ReadProofOk = verifyStageUiProof(client2.descriptor, readRes2.domProof, 'DRAFT');
  const s2ReadPass =
    readRes2.ok &&
    s2ReadProofOk &&
    readRes2.data?.status === 'DRAFT' &&
    normalizeDecimal(readRes2.data.amount) === '1490.00' &&
    readRes2.data.currency === 'EUR' &&
    (readRes2.data.lines?.length ?? 0) === 2 &&
    normalizeEtag(readRes2.etag) === '"0"';

  const submitRes = await client2.triggerOrderFlow(backend2.httpUrl, managerToken, orderId, 'submitOrder', '"0"');
  const s2SubmitProofOk = verifyStageUiProof(client2.descriptor, submitRes.domProof, 'SUBMITTED');
  const outboxAfterSubmit = await db.query(
    `SELECT channel, event_type, published FROM portloom_outbox WHERE ordering_key = '${orderId}'`,
  );
  const hasSubmittedEvent = outboxAfterSubmit.some((row) => row.event_type === 'order.submitted.v1');
  const s2Pass =
    s2ReadPass &&
    submitRes.ok &&
    s2SubmitProofOk &&
    submitRes.data?.status === 'SUBMITTED' &&
    normalizeEtag(submitRes.etag) === '"1"' &&
    hasSubmittedEvent;

  stages.push({
    stage: 2,
    title: 'Cross-language read (DRAFT v0) & submitOrder via React Browser UI',
    clientId: client2.descriptor.id,
    backendId: backend2.id,
    operation: 'getOrder -> submitOrder',
    statusCode: submitRes.status,
    orderStatus: submitRes.data?.status ?? 'ERR',
    etag: submitRes.etag,
    latencyMs: roundMs(readRes2.latencyMs + submitRes.latencyMs),
    assertions: [
      `readMatch=${String(s2ReadPass)}`,
      `status=${submitRes.data?.status ?? 'ERR'}`,
      `ETag=${String(submitRes.etag)}`,
      `uiProof=${String(s2ReadProofOk && s2SubmitProofOk)}`,
      `outbox(order.submitted.v1)=${String(hasSubmittedEvent)}`,
    ],
    passed: s2Pass,
    detail: submitRes.error ?? `${readRes2.domProof ?? ''} | ${submitRes.domProof ?? ''}`,
  });

  // --- Stage 3: Optimistic-Concurrency Cross-Language Guard (stale If-Match "0" -> 409) + RS256 Security Guards ---
  const guardBackend = backends.find((b) => b.id === 'python') ?? backends.find((b) => b.id !== backend2.id) ?? backend1;
  const staleRes = await httpRequestJson<Record<string, unknown>>({
    url: `${guardBackend.httpUrl}/api/orders/${encodeURIComponent(orderId)}/submit`,
    method: 'POST',
    token: managerToken,
    ifMatch: '"0"',
  });
  const unauthRes = await httpRequestJson({
    url: `${guardBackend.httpUrl}/api/orders/${encodeURIComponent(orderId)}`,
    method: 'GET',
  });
  const tamperedRes = await httpRequestJson({
    url: `${guardBackend.httpUrl}/api/orders/${encodeURIComponent(orderId)}`,
    method: 'GET',
    token: tamperedToken,
  });
  const forbiddenRes = await httpRequestJson({
    url: `${guardBackend.httpUrl}/api/orders/${encodeURIComponent(orderId)}/approve`,
    method: 'POST',
    token: clerkToken,
  });

  const staleIsProblem = staleRes.contentType.toLowerCase().includes('application/problem+json');
  const staleErrorCode = String(staleRes.data?.errorCode ?? '');
  const s3Pass =
    staleRes.status === 409 &&
    staleIsProblem &&
    staleErrorCode === 'OPTIMISTIC_LOCK_CONFLICT' &&
    unauthRes.status === 401 &&
    tamperedRes.status === 401 &&
    forbiddenRes.status === 403;

  stages.push({
    stage: 3,
    title: 'Cross-language ETag 409 Conflict + RS256 401/403 Security Guards',
    clientId: 'http-direct',
    backendId: guardBackend.id,
    operation: 'If-Match:"0" / auth probes',
    statusCode: staleRes.status,
    orderStatus: 'GUARDED',
    etag: null,
    latencyMs: staleRes.latencyMs,
    assertions: [
      `staleIfMatch=${staleRes.status} (${staleErrorCode})`,
      `problemJson=${String(staleIsProblem)}`,
      `noToken=${unauthRes.status}`,
      `tamperedJwt=${tamperedRes.status}`,
      `missingApproveScope=${forbiddenRes.status}`,
    ],
    passed: s3Pass,
    detail: staleRes.error,
  });

  // --- Stage 4: Cross-language Outbox Drain (Node) -> customer.read + scoring.creditCheck -> UNDER_REVIEW + 2 Timers ---
  const drainBackend =
    backends.find((b) => b.id === 'node') ??
    backends.find((b) => b.id !== backend2.id && b.id !== guardBackend.id) ??
    backend1;
  const drainRes = await httpRequestJson<{ messages?: Array<{ eventType: string }> }>({
    url: `${drainBackend.controlUrl}/__portloom/channels/drain`,
    method: 'POST',
    body: {},
  });
  const afterDrainRead = await httpRequestJson<OrderDto>({
    url: `${drainBackend.httpUrl}/api/orders/${encodeURIComponent(orderId)}`,
    method: 'GET',
    token: managerToken,
  });
  const timersAfterDrain = await db.query(
    `SELECT timer_name FROM portloom_timers WHERE aggregate_id = '${orderId}' AND cancelled = FALSE AND completed = FALSE`,
  );
  const recordedCalls = stubs.calls();
  const custCalls = recordedCalls.filter((c) => c.opRef === 'customer.read');
  const scoreCalls = recordedCalls.filter((c) => c.opRef === 'scoring.creditCheck');
  const hasIdempKey = scoreCalls.some((c) => Boolean(c.idempotencyKey && c.idempotencyKey.trim().length > 0));
  const s4aPass =
    drainRes.ok &&
    afterDrainRead.ok &&
    afterDrainRead.data?.status === 'UNDER_REVIEW' &&
    normalizeEtag(afterDrainRead.etag) === '"2"' &&
    custCalls.length >= 1 &&
    scoreCalls.length >= 1 &&
    hasIdempKey &&
    timersAfterDrain.length === 2;

  stages.push({
    stage: 4,
    title: 'Cross-language Outbox Relay -> Upstream Stubs -> UNDER_REVIEW + Timers',
    clientId: 'outbox-relay',
    backendId: drainBackend.id,
    operation: 'POST /__portloom/channels/drain',
    statusCode: drainRes.status,
    orderStatus: afterDrainRead.data?.status ?? 'ERR',
    etag: afterDrainRead.etag,
    latencyMs: roundMs(drainRes.latencyMs + afterDrainRead.latencyMs),
    assertions: [
      `customer.read=${custCalls.length}`,
      `scoring.creditCheck=${scoreCalls.length} (Idempotency-Key=${String(hasIdempKey)})`,
      `status=${afterDrainRead.data?.status ?? 'ERR'}`,
      `ETag=${String(afterDrainRead.etag)}`,
      `activeTimers=${timersAfterDrain.length}`,
    ],
    passed: s4aPass,
    detail: drainRes.error ?? afterDrainRead.error,
  });

  // --- Stage 5: Approve Order via Vue 3 (Browser CDP) -> Java Spring Boot ---
  const approveClient = requireClient(clients, 'vue');
  const approveBackend = pickBackend(backends, 'java', 0);
  const approveRes = await approveClient.triggerOrderFlow(
    approveBackend.httpUrl,
    managerToken,
    orderId,
    'managerApprove',
    '"2"',
  );
  const s5UiProofOk = verifyStageUiProof(approveClient.descriptor, approveRes.domProof, 'APPROVED');
  const timersAfterApprove = await db.query(
    `SELECT COUNT(*) AS cnt FROM portloom_timers WHERE aggregate_id = '${orderId}' AND cancelled = FALSE AND completed = FALSE`,
  );
  const activeTimerCountAfter = Number(timersAfterApprove[0]?.cnt ?? -1);
  const s4bPass =
    approveRes.ok &&
    s5UiProofOk &&
    approveRes.data?.status === 'APPROVED' &&
    normalizeEtag(approveRes.etag) === '"3"' &&
    (approveRes.data._allowedFlows?.length ?? -1) === 0 &&
    activeTimerCountAfter === 0;

  stages.push({
    stage: 5,
    title: 'Manager Approve via Vue 3 -> APPROVED & Cancel Review Timers',
    clientId: approveClient.descriptor.id,
    backendId: approveBackend.id,
    operation: 'managerApprove',
    statusCode: approveRes.status,
    orderStatus: approveRes.data?.status ?? 'ERR',
    etag: approveRes.etag,
    latencyMs: approveRes.latencyMs,
    assertions: [
      `status=${approveRes.data?.status ?? 'ERR'}`,
      `ETag=${String(approveRes.etag)}`,
      `_allowedFlows=${JSON.stringify(approveRes.data?._allowedFlows ?? [])}`,
      `uiProof=${String(s5UiProofOk)}`,
      `activeTimers=${activeTimerCountAfter}`,
    ],
    passed: s4bPass,
    detail: approveRes.error ?? approveRes.domProof,
  });

  // --- Stage 6: Final Cross-Backend Simultaneous Parity Sweep (including sorted top-level JSON keys) ---
  const parityReads = await Promise.all(
    backends.map(async (b) => {
      const res = await httpRequestJson<OrderDto>({
        url: `${b.httpUrl}/api/orders/${encodeURIComponent(orderId)}`,
        method: 'GET',
        token: managerToken,
      });
      return { backend: b, res };
    }),
  );

  const canonicalRaw = parityReads[0];
  const canonical =
    canonicalRaw && canonicalRaw.res.ok && canonicalRaw.res.data
      ? normalizeOrder(canonicalRaw.res.data, canonicalRaw.res.etag)
      : null;

  const parity: ParityEntry[] = parityReads.map(({ backend, res }) => {
    if (!res.ok || !res.data || !canonical) {
      return {
        backendId: backend.id,
        httpStatus: res.status,
        etag: res.etag,
        orderStatus: 'ERR',
        amount: '',
        currency: '',
        lineCount: 0,
        allowedFlows: [],
        latencyMs: res.latencyMs,
        matchesCanonical: false,
        diff: res.error ?? 'Missing canonical response',
      };
    }
    const norm = normalizeOrder(res.data, res.etag);
    const diff = diffNormalizedOrders(canonical, norm);
    return {
      backendId: backend.id,
      httpStatus: res.status,
      etag: norm.etag,
      orderStatus: norm.status,
      amount: norm.amount,
      currency: norm.currency,
      lineCount: norm.lines.length,
      allowedFlows: norm.allowedFlows,
      latencyMs: res.latencyMs,
      matchesCanonical: !diff,
      diff,
    };
  });

  const allParityGreen = parity.length > 0 && parity.every((p) => p.matchesCanonical);
  stages.push({
    stage: 6,
    title: 'Simultaneous Cross-Backend JSON + Key-Set + ETag Parity Check',
    clientId: 'http-direct',
    backendId: backends.map((b) => b.id).join('+'),
    operation: 'GET /api/orders/{id} (parallel)',
    statusCode: allParityGreen ? 200 : 500,
    orderStatus: canonical?.status ?? 'ERR',
    etag: canonical?.etag ?? null,
    latencyMs: roundMs(Math.max(...parity.map((p) => p.latencyMs))),
    assertions: parity.map((p) => `${p.backendId}=${p.matchesCanonical ? 'IDENTICAL' : `DIFF(${String(p.diff)})`}`),
    passed: allParityGreen,
  });

  // --- Stage 7: Auto-Approve Branch (120.00 EUR <= 500.00) via Native Win32 HWND (or TUI on non-Windows) + MCP + TUI ScreenBuffer ---
  const nativeClient = requireClient(clients, process.platform === 'win32' ? 'win32-uiclient' : 'tui');
  const mcpClient = requireClient(clients, 'mcp-client');
  const tuiClient = requireClient(clients, 'tui');

  const smallOrderRes = await nativeClient.createOrderDraft(guardBackend.httpUrl, managerToken, {
    customerId: RELAY_CONSTANTS.CUST_ACME,
    amount: '120.00',
    currency: 'EUR',
    lines: [{ position: 1, productId: RELAY_CONSTANTS.PROD_VALVE, quantity: 1 }],
  });
  const s7CreateProofOk = verifyStageUiProof(nativeClient.descriptor, smallOrderRes.domProof, 'DRAFT');
  const autoOrderId = smallOrderRes.data?.id ?? '';
  let autoSubmitRes: Awaited<ReturnType<RelayClientDriver['triggerOrderFlow']>> | null = null;
  let s7McpProofOk = false;
  if (autoOrderId) {
    autoSubmitRes = await mcpClient.triggerOrderFlow(
      approveBackend.httpUrl,
      managerToken,
      autoOrderId,
      'submitOrder',
      '"0"',
    );
    s7McpProofOk = verifyStageUiProof(mcpClient.descriptor, autoSubmitRes.domProof, 'SUBMITTED');
    await httpRequestJson({
      url: `${backend2.controlUrl}/__portloom/channels/drain`,
      method: 'POST',
      body: {},
    });
  }
  const autoAfter = autoOrderId
    ? await tuiClient.readOrder(backend1.httpUrl, managerToken, autoOrderId)
    : null;
  const s7TuiProofOk = autoAfter ? verifyStageUiProof(tuiClient.descriptor, autoAfter.domProof, 'APPROVED') : false;

  const s7Pass =
    smallOrderRes.ok &&
    s7CreateProofOk &&
    autoSubmitRes?.ok === true &&
    s7McpProofOk &&
    autoAfter?.ok === true &&
    s7TuiProofOk &&
    autoAfter.data?.status === 'APPROVED' &&
    normalizeEtag(autoAfter.etag) === '"2"';
  stages.push({
    stage: 7,
    title: 'Auto-Approve Branch (120.00 EUR <= 500.00 limit) via Native Win32 HWND + MCP + Terminal TUI',
    clientId: `${nativeClient.descriptor.id}+${mcpClient.descriptor.id}+${tuiClient.descriptor.id}`,
    backendId: `${guardBackend.id}->${approveBackend.id}->${backend2.id}->${backend1.id}`,
    operation: 'createDraft -> submit -> outbox evaluate -> TUI read',
    statusCode: autoAfter?.status ?? 0,
    orderStatus: autoAfter?.data?.status ?? 'ERR',
    etag: autoAfter?.etag ?? null,
    latencyMs: roundMs((smallOrderRes.latencyMs ?? 0) + (autoSubmitRes?.latencyMs ?? 0) + (autoAfter?.latencyMs ?? 0)),
    assertions: [
      `amount=120.00 EUR`,
      `create=${smallOrderRes.status}`,
      `submit=${String(autoSubmitRes?.status ?? 0)}`,
      `status=${autoAfter?.data?.status ?? 'ERR'}`,
      `ETag=${String(autoAfter?.etag)}`,
      `uiProof=${String(s7CreateProofOk && s7McpProofOk && s7TuiProofOk)}`,
    ],
    passed: s7Pass,
    detail:
      smallOrderRes.error ??
      autoSubmitRes?.error ??
      autoAfter?.error ??
      `${smallOrderRes.domProof ?? ''} | ${autoSubmitRes?.domProof ?? ''} | ${autoAfter?.domProof ?? ''}`,
  });

  const outboxRows = await db.query(`SELECT event_type FROM portloom_outbox ORDER BY occurred_at ASC, event_id ASC`);
  const outboxEventTypes = outboxRows.map((r) => String(r.event_type));
  const passed = stages.every((s) => s.passed);

  return {
    orderId,
    autoApproveOrderId: autoOrderId,
    passed,
    stages,
    parity,
    upstreamCalls: stubs.calls(),
    outboxEventTypes,
    totalDurationMs: roundMs(performance.now() - suiteStart),
  };
}
