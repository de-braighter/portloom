import { PortloomProblemError, parseProblemDetail } from '../problem-detail.js';
import { substitutePathParams } from '../schema-utils.js';
import type {
  OperationInvokeRequest,
  OperationResult,
  ResolvedOperation,
  SessionState,
  TransportAdapter,
} from '../types.js';

export interface HttpTransportOptions {
  baseUrl: string;
  fetchFn?: typeof fetch;
  defaultHeaders?: Record<string, string>;
}

function normalizeEtag(raw: string | null): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatIfMatch(etag: string): string {
  const trimmed = etag.trim();
  if (trimmed.startsWith('W/') || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed;
  }
  return `"${trimmed}"`;
}

function extractAllowedFlows(data: unknown): string[] | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return undefined;
  }
  const record = data as Record<string, unknown>;
  const flows = record._allowedFlows ?? record.allowedTransitions ?? record.allowedFlows;
  if (Array.isArray(flows) && flows.every((v) => typeof v === 'string')) {
    return flows as string[];
  }
  return undefined;
}

function extractBlockedFlows(data: unknown): Record<string, string> | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return undefined;
  }
  const record = data as Record<string, unknown>;
  const blocked = record._blockedFlows ?? record.blockedFlows;
  if (typeof blocked === 'object' && blocked !== null && !Array.isArray(blocked)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(blocked as Record<string, unknown>)) {
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
    return out;
  }
  return undefined;
}

/**
 * Framework-neutral HTTP transport targeting any Portloom backend (Java, Go, Rust, Python, Node.js).
 * Sends Bearer auth, propagates ETag/If-Match optimistic locks, normalizes RFC 9457 ProblemDetail,
 * and surfaces `_allowedFlows` and `_blockedFlows` cleanly.
 */
export class HttpTransportAdapter implements TransportAdapter {
  readonly kind = 'http' as const;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly defaultHeaders: Record<string, string>;

  constructor(options: HttpTransportOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.defaultHeaders = options.defaultHeaders ?? {};
  }

  async execute<T = unknown>(
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    session: SessionState,
  ): Promise<OperationResult<T>> {
    const resolvedPath = substitutePathParams(operation.path, request.pathParams);
    const url = new URL(`${this.baseUrl}${resolvedPath}`);
    for (const [key, value] of Object.entries(request.queryParams ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json, application/problem+json',
      ...this.defaultHeaders,
      ...request.headers,
    };
    if (session.token) {
      headers.Authorization = `Bearer ${session.token}`;
    }
    if (request.ifMatch) {
      headers['If-Match'] = formatIfMatch(request.ifMatch);
    }

    const hasBody =
      operation.method !== 'GET' && operation.method !== 'DELETE' && request.body !== undefined;
    if (hasBody) {
      headers['Content-Type'] = 'application/json';
    }

    const response = await this.fetchFn(url.toString(), {
      method: operation.method,
      headers,
      body: hasBody ? JSON.stringify(request.body) : undefined,
    });

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });

    const contentType = response.headers.get('content-type') ?? '';
    let payload: unknown = undefined;
    if (response.status !== 204) {
      if (contentType.includes('json')) {
        payload = await response.json();
      } else {
        const text = await response.text();
        payload = text.length > 0 ? text : undefined;
      }
    }

    if (!response.ok) {
      const problem = parseProblemDetail(response.status, payload, response.statusText);
      throw new PortloomProblemError(problem);
    }

    const allowedFlows = extractAllowedFlows(payload);
    const blockedFlows = extractBlockedFlows(payload);
    if (
      allowedFlows &&
      typeof payload === 'object' &&
      payload !== null &&
      !Array.isArray(payload) &&
      !('_allowedFlows' in payload)
    ) {
      payload = { ...(payload as Record<string, unknown>), _allowedFlows: allowedFlows };
    }
    if (
      blockedFlows &&
      typeof payload === 'object' &&
      payload !== null &&
      !Array.isArray(payload) &&
      !('_blockedFlows' in payload)
    ) {
      payload = { ...(payload as Record<string, unknown>), _blockedFlows: blockedFlows };
    }

    return {
      status: response.status,
      data: payload as T,
      etag: normalizeEtag(response.headers.get('etag')),
      allowedFlows,
      blockedFlows,
      headers: responseHeaders,
    };
  }
}
