import type { EffectMetadata, EffectOutPort } from "../../kernel/ports.js";
import type { ApplicationSkeleton, HttpCallPlan, JsonObj } from "../../kernel/skeleton-types.js";
import type { UsmObservabilityHub } from "./observability.js";

export class BackendExternalOpenApiAdapter implements EffectOutPort {
  private readonly callPlans: Readonly<Record<string, HttpCallPlan>>;

  constructor(
    skeleton: ApplicationSkeleton,
    private readonly options: {
      readonly baseUrls: Readonly<Record<string, string>>;
      readonly observability?: UsmObservabilityHub;
      readonly getHeaders?: (metadata: EffectMetadata) => Readonly<Record<string, string>>;
      readonly fetchImpl?: typeof globalThis.fetch;
    }
  ) {
    this.callPlans = skeleton.adapterPlans.openapiCalls ?? {};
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
    const response = await fetchFn(url.toString(), {
      method: plan.method,
      headers,
      body
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `Upstream externalPort '${portId}' failed with HTTP ${response.status}: ${text}`
      );
    }
    return text ? (JSON.parse(text) as JsonObj) : {};
  }
}

export class CompositeBackendEffectAdapter implements EffectOutPort {
  constructor(
    private readonly outboxAdapter: EffectOutPort,
    private readonly externalAdapter?: BackendExternalOpenApiAdapter
  ) {}

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (portId.startsWith("outbox.")) {
      return this.outboxAdapter.emit(portId, payload, metadata);
    }
    if (this.externalAdapter && this.externalAdapter.canHandle(portId)) {
      return this.externalAdapter.emit(portId, payload, metadata);
    }
    throw new Error(`No EffectOutPort registered for '${portId}'`);
  }
}
