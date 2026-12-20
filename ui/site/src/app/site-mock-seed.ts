import {
  BrowserMockAdapter,
  HttpTransportAdapter,
  PortloomProblemError,
  type OpenApiDocument,
  type OperationInvokeRequest,
  type OperationResult,
  type ResolvedOperation,
  type SessionState,
  type TransportAdapter,
} from '@portloom/client-core';

export interface SiteSummaryData {
  backendPrimitives: number;
  uiPrimitives: number;
  e2eChecks: number;
  traditionalLoc: number;
  traditionalFiles: number;
  portloomLines: number;
  pureFunctions: number;
  schemasCount: number;
}

export const SITE_SUMMARY: SiteSummaryData = {
  backendPrimitives: 4,
  uiPrimitives: 4,
  e2eChecks: 21,
  traditionalLoc: 4500,
  traditionalFiles: 38,
  portloomLines: 150,
  pureFunctions: 3,
  schemasCount: 4,
};

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Live HTTP transport talking to `portloom-site-server` (Go 1.26 + SQLite) over `/api/site/*`.
 * - `getSiteSummary`: reads from `/api/site/summary`, falling back gracefully to `SITE_SUMMARY`
 *   when served from a static-only preview server.
 * - `submitSiteFeedback`: requires a genuine JSON `201` receipt from `portloom-site-server`
 *   (never fakes persistence in browser memory; surfaces an explicit RFC 9457 error if offline).
 */
export function createSiteTransportAdapter(): TransportAdapter {
  const origin =
    typeof globalThis.location?.origin === 'string' && globalThis.location.origin.startsWith('http')
      ? globalThis.location.origin
      : 'http://127.0.0.1:8791';

  const http = new HttpTransportAdapter({ baseUrl: origin });

  return {
    kind: 'http',
    async execute<T = unknown>(
      operation: ResolvedOperation,
      request: OperationInvokeRequest,
      session: SessionState,
    ): Promise<OperationResult<T>> {
      if (operation.operationId === 'getSiteSummary') {
        try {
          const res = await http.execute<T>(operation, request, session);
          if (isJsonObject(res.data) && typeof res.data.backendPrimitives === 'number') {
            return res;
          }
        } catch {
          // Static preview fallback for read-only architecture counters
        }
        return {
          status: 200,
          data: { ...SITE_SUMMARY } as unknown as T,
        };
      }

      try {
        const res = await http.execute<T>(operation, request, session);
        if (!isJsonObject(res.data) || typeof res.data.receiptId !== 'string') {
          throw new PortloomProblemError({
            type: 'https://portloom.dev/problems/service-unavailable',
            title: 'Feedback Backend Unreachable',
            status: 503,
            detail:
              'The Portloom feedback API (/api/site/feedback) is not active on this host yet. Please open a GitHub Issue at github.com/de-braighter/portloom/issues.',
            errorCode: 'FEEDBACK_BACKEND_UNAVAILABLE',
          });
        }
        return res;
      } catch (err) {
        if (err instanceof PortloomProblemError && err.problem.status < 500) {
          throw err;
        }
        if (
          err instanceof PortloomProblemError &&
          err.problem.errorCode === 'FEEDBACK_BACKEND_UNAVAILABLE'
        ) {
          throw err;
        }
        throw new PortloomProblemError({
          type: 'https://portloom.dev/problems/service-unavailable',
          title: 'Feedback Service Unavailable',
          status: 503,
          detail:
            'Could not reach the Portloom feedback runtime (/api/site/feedback). Please try again shortly or open an issue on GitHub.',
          errorCode: 'FEEDBACK_SERVICE_UNAVAILABLE',
        });
      }
    },
    subscribe(topics, onInvalidate) {
      return http.subscribe(topics, onInvalidate);
    },
  };
}

/**
 * Retained for isolated unit tests requiring an in-memory twin without network calls.
 */
export function createSiteMockAdapter(openApi: OpenApiDocument): BrowserMockAdapter {
  const adapter = new BrowserMockAdapter({
    openApi,
    seed: {
      SiteSummaryDto: [{ ...SITE_SUMMARY }],
      FeedbackReceiptDto: [],
    },
  });

  adapter.registerHandler('getSiteSummary', () => ({
    status: 200,
    data: { ...SITE_SUMMARY },
  }));

  adapter.registerHandler('submitSiteFeedback', ({ request }) => {
    const body = (request.body ?? {}) as { topic?: string };
    const receipt = {
      receiptId: `PL-${Math.floor(1000 + Math.random() * 9000)}`,
      topic: body.topic ?? 'DOCUMENTATION',
      receivedAt: new Date().toISOString(),
    };
    adapter.getCollection('FeedbackReceiptDto').push({ data: receipt, version: 1 });
    return {
      status: 201,
      data: receipt,
    };
  });

  return adapter;
}
