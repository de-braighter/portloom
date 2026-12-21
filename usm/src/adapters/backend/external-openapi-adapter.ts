import type { EffectMetadata, EffectOutPort } from "../../kernel/ports.js";
import type { ApplicationSkeleton, HttpCallPlan, JsonObj } from "../../kernel/skeleton-types.js";
import type { UsmObservabilityHub } from "./observability.js";

const RETRYABLE_UPSTREAM_STATUSES = new Set([429, 502, 503, 504]);
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 25;

export class UpstreamExternalPortError extends Error {
  constructor(
    public readonly portId: string,
    public readonly attempts: number,
    message: string,
    public readonly statusCode?: number,
    options?: { readonly cause?: unknown }
  ) {
    super(message, options);
    this.name = "UpstreamExternalPortError";
  }
}

export class BackendExternalOpenApiAdapter implements EffectOutPort {
  private readonly callPlans: Readonly<Record<string, HttpCallPlan>>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(
    skeleton: ApplicationSkeleton,
    private readonly options: {
      readonly baseUrls: Readonly<Record<string, string>>;
      readonly observability?: UsmObservabilityHub;
      readonly getHeaders?: (metadata: EffectMetadata) => Readonly<Record<string, string>>;
      readonly fetchImpl?: typeof globalThis.fetch;
      readonly timeoutMs?: number;
      readonly maxRetries?: number;
      readonly retryBaseDelayMs?: number;
    }
  ) {
    this.callPlans = skeleton.adapterPlans.openapiCalls ?? {};
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  }

  canHandle(portId: string): boolean {
    return Object.hasOwn(this.callPlans, portId);
  }

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    const plan = this.callPlans[portId];
    if (!plan) {
      throw new Error(`No external HttpCallPlan configured for '${portId}'`);
    }
    const baseUrl = this.options.baseUrls[plan.contractAlias];
    if (!baseUrl) {
      throw new Error(`Missing upstream baseUrl for contract '${plan.contractAlias}'`);
    }

    let path = plan.pathTemplate;
    for (const pName of plan.pathParams) {
      const val = metadata.params?.[pName] ?? payload[pName] ?? metadata.aggregateId;
      path = path.replace(`{${pName}}`, encodeURIComponent(String(val ?? "")));
    }

    const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    if (plan.method === "GET") {
      for (const qName of plan.queryParams) {
        const val = payload[qName];
        if (val !== undefined && val !== null && val !== "") {
          url.searchParams.set(qName, String(val));
        }
      }
    }

    const idempotencyKey = `${metadata.moduleId}:${metadata.modelId}:${metadata.aggregateId}:v${metadata.version}:${plan.operationId}`;
    const childTraceparent = this.options.observability?.currentTraceparentHeader();
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Idempotency-Key": idempotencyKey,
      ...(childTraceparent ? { traceparent: childTraceparent } : {}),
      ...(this.options.getHeaders ? this.options.getHeaders(metadata) : {})
    };

    let body: string | undefined;
    if (plan.hasRequestBody && plan.method !== "GET") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    }

    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let response: Response;
      try {
        response = await fetchFn(url.toString(), {
          method: plan.method,
          headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs)
        });
      } catch (err) {
        if (attempt < this.maxRetries) {
          await sleepMs(this.retryBaseDelayMs * 2 ** attempt);
          continue;
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new UpstreamExternalPortError(
          portId,
          attempt + 1,
          `Upstream externalPort '${portId}' network/timeout failure after ${attempt + 1} attempt(s): ${reason}`,
          undefined,
          { cause: err }
        );
      }

      const text = await response.text();
      if (!response.ok) {
        if (RETRYABLE_UPSTREAM_STATUSES.has(response.status) && attempt < this.maxRetries) {
          await sleepMs(this.retryBaseDelayMs * 2 ** attempt);
          continue;
        }
        throw new UpstreamExternalPortError(
          portId,
          attempt + 1,
          `Upstream externalPort '${portId}' failed with HTTP ${response.status}: ${text}`,
          response.status
        );
      }

      return text ? (JSON.parse(text) as JsonObj) : {};
    }

    /* c8 ignore next */
    throw new Error(`Unreachable retry exit for '${portId}'`);
  }
}

export class CompositeBackendEffectAdapter implements EffectOutPort {
  constructor(
    private readonly outboxAdapter: EffectOutPort,
    private readonly externalAdapter?: BackendExternalOpenApiAdapter,
    private readonly documentAdapter?: {
      canHandle(portId: string): boolean;
      emit: EffectOutPort["emit"];
    }
  ) {}

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (portId.startsWith("outbox.")) {
      return this.outboxAdapter.emit(portId, payload, metadata);
    }
    if (this.documentAdapter && this.documentAdapter.canHandle(portId)) {
      return this.documentAdapter.emit(portId, payload, metadata);
    }
    if (portId === "blob.wormLock") {
      return { lockedCount: 0 };
    }
    if (this.externalAdapter && this.externalAdapter.canHandle(portId)) {
      return this.externalAdapter.emit(portId, payload, metadata);
    }
    throw new Error(`No EffectOutPort registered for '${portId}'`);
  }
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}
