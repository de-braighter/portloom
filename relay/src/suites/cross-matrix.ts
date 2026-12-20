import { httpRequestJson, normalizeDecimal, normalizeEtag, roundMs } from '../http-utils.ts';
import type { RelayClientDriver } from '../clients.ts';
import type { OidcJwtIssuer, SharedDatabaseHost, UpstreamStubServer } from '../infra.ts';
import {
  RELAY_CONSTANTS,
  type ClientDescriptor,
  type CreateOrderPayload,
  type CrossMatrixReport,
  type MatrixCellResult,
  type OrderDto,
  type RunningBackend,
} from '../types.ts';

function assertRenderedUiProof(
  descriptor: ClientDescriptor,
  stepLabel: string,
  domProof: string | undefined,
  expectedStatus: 'DRAFT' | 'SUBMITTED' | 'APPROVED',
): void {
  if (descriptor.kind === 'http') {
    return;
  }
  const trimmed = (domProof ?? '').trim();
  if (!trimmed) {
    throw new Error(`${stepLabel}: client '${descriptor.id}' returned empty domProof`);
  }
  if (descriptor.kind === 'browser') {
    if (!trimmed.toUpperCase().includes(`BADGE=${expectedStatus}`)) {
      throw new Error(
        `${stepLabel}: browser client '${descriptor.id}' domProof missing rendered badge=${expectedStatus} (got '${trimmed}')`,
      );
    }
  } else if (descriptor.id === 'win32-uiclient') {
    if (!trimmed.startsWith('win32kit.HWND(') || !trimmed.toUpperCase().includes(`BADGE=${expectedStatus}`)) {
      throw new Error(
        `${stepLabel}: Win32 HWND client domProof invalid for ${expectedStatus} (got '${trimmed}')`,
      );
    }
  } else if (descriptor.id === 'tui') {
    if (!trimmed.startsWith('tuikit.ScreenBuffer(120x40)') || !trimmed.toUpperCase().includes(`STATUS=${expectedStatus}`)) {
      throw new Error(
        `${stepLabel}: TUI ScreenBuffer domProof invalid for ${expectedStatus} (got '${trimmed}')`,
      );
    }
  }
}

/**
 * Suite B: Cross-Matrix Compatibility Sweep (M Clients x N Backends).
 * Exercises createDraft -> read -> submit -> stale ETag 409 -> outbox drain -> approve
 * for every active (Client_i, Backend_j) pair.
 */
export async function runCrossMatrixSweep(params: {
  db: SharedDatabaseHost;
  jwt: OidcJwtIssuer;
  stubs: UpstreamStubServer;
  backends: RunningBackend[];
  clients: RelayClientDriver[];
}): Promise<CrossMatrixReport> {
  const { db, jwt, stubs, backends, clients } = params;
  const started = performance.now();
  const token = jwt.signDefaultManager(RELAY_CONSTANTS.TENANT_ACME, RELAY_CONSTANTS.ALL_SCOPES);
  const cells: MatrixCellResult[] = [];

  for (const client of clients) {
    for (const backend of backends) {
      await db.reset();
      stubs.clearCalls();
      const cellStart = performance.now();
      const transitionsChecked: string[] = [];

      const payload: CreateOrderPayload = {
        customerId: RELAY_CONSTANTS.CUST_ACME,
        amount: '1490.00',
        currency: 'EUR',
        lines: [
          { position: 1, productId: RELAY_CONSTANTS.PROD_VALVE, quantity: 3 },
          { position: 2, productId: RELAY_CONSTANTS.PROD_SENSOR, quantity: 1 },
        ],
      };

      try {
        const createRes = await client.createOrderDraft(backend.httpUrl, token, payload);
        if (!createRes.ok || !createRes.data?.id || createRes.data.status !== 'DRAFT') {
          throw new Error(`createOrderDraft failed (${createRes.status}): ${createRes.error ?? 'invalid response'}`);
        }
        assertRenderedUiProof(client.descriptor, 'createOrderDraft', createRes.domProof, 'DRAFT');
        const orderId = createRes.data.id;
        transitionsChecked.push('createDraft(DRAFT)');

        const readRes = await client.readOrder(backend.httpUrl, token, orderId);
        if (
          !readRes.ok ||
          readRes.data?.status !== 'DRAFT' ||
          normalizeDecimal(readRes.data.amount) !== '1490.00' ||
          (readRes.data.lines?.length ?? 0) !== 2
        ) {
          throw new Error(`readOrder mismatch (${readRes.status}): ${readRes.error ?? JSON.stringify(readRes.data)}`);
        }
        assertRenderedUiProof(client.descriptor, 'readOrder', readRes.domProof, 'DRAFT');
        transitionsChecked.push('read(DRAFT)');

        const submitRes = await client.triggerOrderFlow(backend.httpUrl, token, orderId, 'submitOrder', '"0"');
        if (!submitRes.ok || submitRes.data?.status !== 'SUBMITTED' || normalizeEtag(submitRes.etag) !== '"1"') {
          throw new Error(`submitOrder failed (${submitRes.status}): ${submitRes.error ?? JSON.stringify(submitRes.data)}`);
        }
        assertRenderedUiProof(client.descriptor, 'submitOrder', submitRes.domProof, 'SUBMITTED');
        transitionsChecked.push('submit(SUBMITTED)');

        const staleRes = await httpRequestJson({
          url: `${backend.httpUrl}/api/orders/${encodeURIComponent(orderId)}/submit`,
          method: 'POST',
          token,
          ifMatch: '"0"',
        });
        if (staleRes.status !== 409) {
          throw new Error(`stale If-Match expected 409, got ${staleRes.status}`);
        }
        transitionsChecked.push('If-Match(409)');

        const drainRes = await httpRequestJson({
          url: `${backend.controlUrl}/__portloom/channels/drain`,
          method: 'POST',
          body: {},
        });
        if (!drainRes.ok) {
          throw new Error(`outbox drain failed (${drainRes.status})`);
        }
        transitionsChecked.push('drain(UNDER_REVIEW)');

        const approveRes = await client.triggerOrderFlow(backend.httpUrl, token, orderId, 'managerApprove', '"2"');
        if (
          !approveRes.ok ||
          approveRes.data?.status !== 'APPROVED' ||
          normalizeEtag(approveRes.etag) !== '"3"'
        ) {
          throw new Error(`managerApprove failed (${approveRes.status}): ${approveRes.error ?? JSON.stringify(approveRes.data)}`);
        }
        assertRenderedUiProof(client.descriptor, 'managerApprove', approveRes.domProof, 'APPROVED');
        transitionsChecked.push('approve(APPROVED)');

        const finalRead = await httpRequestJson<OrderDto>({
          url: `${backend.httpUrl}/api/orders/${encodeURIComponent(orderId)}`,
          method: 'GET',
          token,
        });
        if (!finalRead.ok || finalRead.data?.status !== 'APPROVED') {
          throw new Error(`final GET failed (${finalRead.status})`);
        }

        cells.push({
          clientId: client.descriptor.id,
          backendId: backend.id,
          passed: true,
          transitionsChecked,
          createLatencyMs: createRes.latencyMs,
          readLatencyMs: readRes.latencyMs,
          submitLatencyMs: submitRes.latencyMs,
          staleConflictStatus: staleRes.status,
          approveLatencyMs: approveRes.latencyMs,
          totalLatencyMs: roundMs(performance.now() - cellStart),
          finalStatus: finalRead.data.status,
          finalEtag: finalRead.etag,
        });
      } catch (err) {
        cells.push({
          clientId: client.descriptor.id,
          backendId: backend.id,
          passed: false,
          transitionsChecked,
          createLatencyMs: 0,
          readLatencyMs: 0,
          submitLatencyMs: 0,
          staleConflictStatus: 0,
          approveLatencyMs: 0,
          totalLatencyMs: roundMs(performance.now() - cellStart),
          finalStatus: 'FAIL',
          finalEtag: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    passed: cells.every((c) => c.passed),
    cells,
    totalDurationMs: roundMs(performance.now() - started),
  };
}
