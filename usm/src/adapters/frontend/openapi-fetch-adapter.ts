import type { EffectMetadata, EffectOutPort, Violation } from "../../kernel/ports.js";
import type { ApplicationSkeleton, HttpCallPlan, JsonObj } from "../../kernel/skeleton-types.js";
import type { ReactiveSnapshotStore } from "./reactive-snapshot-store.js";

export class OpenApiProblemError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly violations: readonly Violation[] = []
  ) {
    super(message);
    this.name = "OpenApiProblemError";
  }
}

export class GenericOpenApiFetchAdapter implements EffectOutPort {
  private readonly callPlans: Readonly<Record<string, HttpCallPlan>>;

  constructor(
    skeleton: ApplicationSkeleton,
    private readonly store: ReactiveSnapshotStore,
    private readonly options: {
      readonly baseUrls: Readonly<Record<string, string>>;
      readonly getHeaders?: () => Readonly<Record<string, string>>;
      readonly fetchImpl?: typeof globalThis.fetch;
    }
  ) {
    this.callPlans = skeleton.adapterPlans.openapiCalls ?? {};
  }

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (portId === "system.notify") {
      this.store.pushNotification({
        level: (payload["level"] as "info" | "success" | "warning" | "error") ?? "info",
        key: String(payload["key"] ?? "")
      });
      return undefined;
    }

    const plan = this.callPlans[portId];
    if (!plan) {
      throw new Error(`No HttpCallPlan compiled for outbound port '${portId}'`);
    }
    const baseUrl = this.options.baseUrls[plan.contractAlias];
    if (!baseUrl) {
      throw new Error(`Missing baseUrl configuration for contract alias '${plan.contractAlias}'`);
    }

    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    const url = buildRequestUrl(baseUrl, plan, payload, metadata.params ?? {});
    const headers: Record<string, string> = {
      Accept: "application/json, application/problem+json",
      ...(this.options.getHeaders ? this.options.getHeaders() : {})
    };

    let bodyStr: string | undefined;
    if (plan.hasRequestBody && plan.method !== "GET") {
      headers["Content-Type"] = "application/json";
      if (typeof payload[plan.versionField] === "number") {
        headers["If-Match"] = `"${String(payload[plan.versionField])}"`;
      }
      bodyStr = JSON.stringify(payload);
    }

    this.store.setPortPending(portId, true);
    try {
      const response = await fetchFn(url, {
        method: plan.method,
        headers,
        body: bodyStr
      });

      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as JsonObj) : {};

      if (!response.ok) {
        const code = typeof parsed["code"] === "string" ? parsed["code"] : `HTTP_${response.status}`;
        const detail = typeof parsed["detail"] === "string" ? parsed["detail"] : response.statusText;
        const errors = Array.isArray(parsed["errors"])
          ? (parsed["errors"] as readonly Violation[])
          : [];
        this.store.recordServerProblem(metadata.modelId, code, errors);
        throw new OpenApiProblemError(response.status, code, detail, errors);
      }

      return parsed;
    } finally {
      this.store.setPortPending(portId, false);
    }
  }
}

function buildRequestUrl(
  baseUrl: string,
  plan: HttpCallPlan,
  payload: JsonObj,
  params: Readonly<Record<string, string>>
): string {
  let path = plan.pathTemplate;
  for (const pName of plan.pathParams) {
    const val = params[pName] ?? payload[pName];
    path = path.replace(`{${pName}}`, encodeURIComponent(String(val ?? "")));
  }

  const pathParamSet = new Set(plan.pathParams);
  const fullUrl = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  if (plan.method === "GET") {
    for (const qName of plan.queryParams) {
      const val = payload[qName] ?? params[qName];
      if (val !== undefined && val !== null && val !== "") {
        fullUrl.searchParams.set(qName, Array.isArray(val) ? val.join(",") : String(val));
      }
    }
    for (const [k, val] of Object.entries(payload)) {
      if (pathParamSet.has(k) || fullUrl.searchParams.has(k)) continue;
      if (val !== undefined && val !== null && val !== "" && typeof val !== "object") {
        fullUrl.searchParams.set(k, String(val));
      } else if (Array.isArray(val) && val.length > 0) {
        fullUrl.searchParams.set(k, val.map(String).join(","));
      }
    }
  }
  return fullUrl.toString();
}
