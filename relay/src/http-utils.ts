import type { ClientOperationResult, NormalizedOrder, OrderDto } from './types.ts';

export function normalizeDecimal(raw: string | number | undefined | null): string {
  if (raw === undefined || raw === null) {
    return '';
  }
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed)) {
    return String(raw).trim();
  }
  return parsed.toFixed(2);
}

export function normalizeEtag(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const inner = trimmed.replace(/^W\//i, '').replace(/^"|"$/g, '');
  return `"${inner}"`;
}

export function normalizeOrder(order: OrderDto, etag: string | null): NormalizedOrder {
  const sortedLines = [...(order.lines ?? [])]
    .map((line) => ({
      position: Number(line.position),
      productId: String(line.productId).toLowerCase(),
      quantity: Number(line.quantity),
    }))
    .sort((a, b) => a.position - b.position);

  const allowedFlows = [...(order._allowedFlows ?? [])].sort();
  const rawKeys = Object.keys(order as unknown as Record<string, unknown>).sort();

  return {
    id: String(order.id).toLowerCase(),
    customerId: String(order.customerId).toLowerCase(),
    status: String(order.status),
    amount: normalizeDecimal(order.amount),
    currency: String(order.currency).toUpperCase(),
    lines: sortedLines,
    allowedFlows,
    rawKeys,
    etag: normalizeEtag(etag),
  };
}

export function diffNormalizedOrders(expected: NormalizedOrder, actual: NormalizedOrder): string | undefined {
  const diffs: string[] = [];
  if (expected.id !== actual.id) diffs.push(`id ${expected.id} != ${actual.id}`);
  if (expected.customerId !== actual.customerId) diffs.push(`customerId ${expected.customerId} != ${actual.customerId}`);
  if (expected.status !== actual.status) diffs.push(`status ${expected.status} != ${actual.status}`);
  if (expected.amount !== actual.amount) diffs.push(`amount ${expected.amount} != ${actual.amount}`);
  if (expected.currency !== actual.currency) diffs.push(`currency ${expected.currency} != ${actual.currency}`);
  if (expected.etag !== actual.etag) diffs.push(`etag ${String(expected.etag)} != ${String(actual.etag)}`);
  if (JSON.stringify(expected.lines) !== JSON.stringify(actual.lines)) {
    diffs.push(`lines ${JSON.stringify(expected.lines)} != ${JSON.stringify(actual.lines)}`);
  }
  if (JSON.stringify(expected.allowedFlows) !== JSON.stringify(actual.allowedFlows)) {
    diffs.push(`_allowedFlows ${JSON.stringify(expected.allowedFlows)} != ${JSON.stringify(actual.allowedFlows)}`);
  }
  if (JSON.stringify(expected.rawKeys) !== JSON.stringify(actual.rawKeys)) {
    diffs.push(`topLevelKeys ${JSON.stringify(expected.rawKeys)} != ${JSON.stringify(actual.rawKeys)}`);
  }
  return diffs.length > 0 ? diffs.join('; ') : undefined;
}

export async function httpRequestJson<T = unknown>(options: {
  url: string;
  method?: string;
  token?: string;
  ifMatch?: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<ClientOperationResult<T>> {
  const started = performance.now();
  const headers: Record<string, string> = {
    Accept: 'application/json, application/problem+json',
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.ifMatch) {
    headers['If-Match'] = options.ifMatch;
  }
  let payloadText: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payloadText = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15000);
  try {
    const resp = await fetch(options.url, {
      method: options.method ?? 'GET',
      headers,
      body: payloadText,
      signal: controller.signal,
    });
    const rawText = await resp.text();
    const latencyMs = roundMs(performance.now() - started);
    const contentType = resp.headers.get('content-type') ?? '';
    const etag = normalizeEtag(resp.headers.get('etag'));
    let parsed: T | null = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText) as T;
      } catch {
        parsed = null;
      }
    }
    return {
      ok: resp.ok,
      status: resp.status,
      etag,
      latencyMs,
      data: parsed,
      rawText,
      contentType,
      error: resp.ok ? undefined : rawText || resp.statusText,
    };
  } catch (err) {
    const latencyMs = roundMs(performance.now() - started);
    return {
      ok: false,
      status: 0,
      etag: null,
      latencyMs,
      data: null,
      rawText: '',
      contentType: '',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function roundMs(val: number): number {
  return Math.round(val * 10) / 10;
}

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}
