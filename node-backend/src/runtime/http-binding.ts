import type { RetryPolicy, SpecDocument, HttpOp, HttpBinding } from "../spec/model.js";
import type { ExecutionContext } from "../core/types.js";
import {
  createDomainError,
  createFieldValidationError,
  createInvalidStateError,
  createOptimisticLockError,
  createUpstreamError,
} from "../errors/problem.js";
import { isRecord, readPath } from "./mapper.js";
import type { HttpBindingInvoker, HttpBindingResult } from "./ports.js";

const PATH_PLACEHOLDER_PATTERN = /\{([^}]+)\}/g;

export interface UpstreamClientConfig {
  baseUrl: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Web-Standard fetch()-based outbound HTTP binding invoker with per-upstream
 * timeout (AbortSignal.timeout) and bounded exponential retry ONLY for idempotent
 * verbs (GET/PUT/DELETE) or POST/PATCH carrying an Idempotency-Key.
 */
export class FetchHttpBindingInvoker implements HttpBindingInvoker {
  private readonly doc: SpecDocument;
  private readonly upstreams: Record<string, UpstreamClientConfig>;
  private readonly fetchFn: typeof fetch;

  public constructor(
    doc: SpecDocument,
    upstreams: Record<string, UpstreamClientConfig>,
    fetchFn: typeof fetch = globalThis.fetch,
  ) {
    this.doc = doc;
    this.upstreams = upstreams;
    this.fetchFn = fetchFn;
  }

  public async invoke(params: {
    sliceName: string;
    flowName: string;
    binding: HttpBinding;
    op: HttpOp;
    key: string;
    requestPayload: unknown;
    idempotencyKey: string;
    execCtx: ExecutionContext;
  }): Promise<HttpBindingResult> {
    const upstreamName = params.binding.upstream;
    const cfg = this.upstreams[upstreamName];
    if (!cfg || cfg.baseUrl.trim() === "") {
      throw createUpstreamError(
        upstreamName,
        503,
        false,
        `no base URL configured for upstream '${upstreamName}'`,
      );
    }

    const upSpec = this.doc.extension.upstreams.get(upstreamName);
    const { method, pathTemplate } = this.resolveMethodAndPath(upstreamName, params.op);
    const resolvedPath = substitutePathParams(pathTemplate, params.key, params.requestPayload);
    const targetUrl = `${cfg.baseUrl.replace(/\/+$/, "")}${resolvedPath}`;

    const timeoutMs = cfg.timeoutMs ?? upSpec?.resilience?.timeoutMs ?? 2000;
    const retryPolicy = upSpec?.resilience?.retry ?? null;
    const isIdempotent =
      method === "GET" ||
      method === "PUT" ||
      method === "DELETE" ||
      params.idempotencyKey.trim() !== "";
    const maxAttempts =
      retryPolicy && retryPolicy.maxAttempts > 1 && isIdempotent ? retryPolicy.maxAttempts : 1;

    const hasBody = method !== "GET" && method !== "DELETE" && params.requestPayload !== null && params.requestPayload !== undefined;
    const bodyText = hasBody ? JSON.stringify(params.requestPayload) : undefined;

    const headers: Record<string, string> = {
      accept: "application/json, application/problem+json",
      ...cfg.defaultHeaders,
    };
    if (bodyText !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (params.idempotencyKey) {
      headers["idempotency-key"] = params.idempotencyKey;
    }
    if (params.execCtx.correlationId) {
      headers["x-correlation-id"] = params.execCtx.correlationId;
    }
    if (params.execCtx.traceparent) {
      headers.traceparent = params.execCtx.traceparent;
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const init: RequestInit = {
          method,
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        };
        if (bodyText !== undefined) {
          init.body = bodyText;
        }
        const response = await this.fetchFn(targetUrl, init);
        const text = await response.text();
        const status = response.status;

        if (status === 404) {
          return { found: false, value: null };
        }
        if (status >= 200 && status < 300) {
          if (status === 204 || text.trim() === "") {
            return { found: true, value: null };
          }
          return { found: true, value: JSON.parse(text) as unknown };
        }
        if (isRetryableStatus(status) && attempt < maxAttempts) {
          await sleepBackoff(retryPolicy, attempt);
          continue;
        }
        throw translateUpstreamError(upstreamName, status, text);
      } catch (err) {
        if (err instanceof Error && err.name === "ProblemError") {
          throw err;
        }
        lastError = err;
        console.error(
          `upstream '${upstreamName}' transport error:`,
          err instanceof Error ? err.message : String(err),
        );
        if (attempt < maxAttempts) {
          await sleepBackoff(retryPolicy, attempt);
          continue;
        }
        throw createUpstreamError(upstreamName, 503, true, "upstream request failed", err);
      }
    }

    throw createUpstreamError(upstreamName, 503, true, "upstream call failed after retries", lastError);
  }

  private resolveMethodAndPath(
    upstreamName: string,
    op: HttpOp,
  ): { method: string; pathTemplate: string } {
    if (op.method && op.path) {
      return { method: op.method.toUpperCase(), pathTemplate: op.path };
    }
    if (op.operationId) {
      const upOp = this.doc.upstreamDocuments.get(upstreamName)?.operationsById.get(op.operationId);
      if (upOp) {
        return { method: upOp.method.toUpperCase(), pathTemplate: upOp.path };
      }
    }
    throw new Error(`cannot resolve HTTP method/path for upstream '${upstreamName}' op '${op.name}'`);
  }
}

function substitutePathParams(pathTemplate: string, key: string, payload: unknown): string {
  let missing = "";
  const resolved = pathTemplate.replace(PATH_PLACEHOLDER_PATTERN, (match, param: string) => {
    let val = "";
    if (key) {
      val = key;
    } else if (isRecord(payload)) {
      const raw = readPath(payload, param);
      if (raw !== undefined && raw !== null) {
        val = String(raw);
      }
    }
    if (!val) {
      missing = param;
      return match;
    }
    return encodeURIComponent(val);
  });
  if (missing) {
    throw new Error(`missing path parameter '${missing}' for HTTP binding path '${pathTemplate}'`);
  }
  return resolved;
}

function isRetryableStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

function translateUpstreamError(upstreamName: string, status: number, bodyText: string): Error {
  const trimmed = bodyText.trim();
  if (trimmed) {
    console.error(`upstream '${upstreamName}' returned HTTP ${status}`);
  }
  let errorCode = "";
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof obj.errorCode === "string") {
        errorCode = obj.errorCode;
      }
    } catch {
      // ignore malformed upstream JSON
    }
  }
  switch (status) {
    case 400:
      return createFieldValidationError(
        upstreamName,
        "request",
        `Upstream '${upstreamName}' rejected request (HTTP 400)`,
      );
    case 409:
      if (errorCode === "OPTIMISTIC_LOCK_CONFLICT") {
        return createOptimisticLockError(upstreamName, "remote", -1, -1);
      }
      return createInvalidStateError(upstreamName, "remote", "CONFLICT", null);
    case 422:
      return createDomainError(
        errorCode || "UPSTREAM_DOMAIN_ERROR",
        `Upstream '${upstreamName}' returned domain error (HTTP 422)`,
        {
          upstream: upstreamName,
          status,
        },
      );
    default:
      return createUpstreamError(
        upstreamName,
        status,
        isRetryableStatus(status),
        `Upstream returned HTTP ${status}`,
      );
  }
}

async function sleepBackoff(policy: RetryPolicy | null, attempt: number): Promise<void> {
  const base = policy && policy.initialDelayMs > 0 ? policy.initialDelayMs : 200;
  const shift = Math.min(attempt - 1, 10);
  const exp = base * 2 ** shift;
  let delay: number;
  if (policy?.backoff === "fixed") {
    delay = base;
  } else if (policy?.backoff === "exponential") {
    delay = exp;
  } else {
    const half = Math.max(1, Math.floor(exp / 2));
    delay = half + Math.floor(Math.random() * (exp - half + 1));
  }
  delay = Math.min(delay, 2000);
  await new Promise((resolve) => setTimeout(resolve, delay));
}
