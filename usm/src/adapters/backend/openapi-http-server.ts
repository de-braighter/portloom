import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type {
  ErrorCode,
  PrincipalContext,
  SearchCriteria,
  SearchFilterPredicate,
  Violation
} from "../../kernel/ports.js";
import type { SkeletonMachine } from "../../kernel/skeleton-machine.js";
import type { CompiledHttpRoutePlan, JsonObj } from "../../kernel/skeleton-types.js";
import {
  InstrumentedMachineDecorator,
  formatTraceparent,
  parseOrCreateTraceContext,
  type UsmObservabilityHub
} from "./observability.js";
import { OidcSecurityError, type OidcJwksVerifier } from "./oidc-jwks-security.js";
import type { NodeBackendContextAdapter } from "./runtime-context.js";

interface CompiledRouteMatcher {
  readonly plan: CompiledHttpRoutePlan;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
}

export class GenericOpenApiHttpAdapter {
  private readonly matchers: readonly CompiledRouteMatcher[];
  private readonly oidcVerifier?: OidcJwksVerifier;
  private readonly observability?: UsmObservabilityHub;
  private readonly portTarget: SkeletonMachine | InstrumentedMachineDecorator;
  private server?: Server;

  constructor(
    private readonly machine: SkeletonMachine,
    private readonly contextAdapter: NodeBackendContextAdapter,
    options?: {
      readonly oidcVerifier?: OidcJwksVerifier;
      readonly observability?: UsmObservabilityHub;
    }
  ) {
    const routes = machine.skeleton.adapterPlans.httpRoutes ?? [];
    this.matchers = routes.map((plan) => compilePathMatcher(plan));
    this.oidcVerifier = options?.oidcVerifier;
    this.observability = options?.observability;
    this.portTarget = options?.observability
      ? new InstrumentedMachineDecorator(machine.skeleton.moduleId, machine, options.observability)
      : machine;
  }

  async listen(port = 0, host = "127.0.0.1"): Promise<{ readonly port: number; readonly baseUrl: string }> {
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address();
    const assignedPort = typeof addr === "object" && addr ? addr.port : port;
    return { port: assignedPort, baseUrl: `http://${host}:${assignedPort}` };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");

      // Operational Probes (/healthz, /readyz, /metrics)
      if (method === "GET" && parsedUrl.pathname === "/healthz") {
        this.sendJson(res, 200, { status: "UP", module: this.machine.skeleton.moduleId });
        return;
      }
      if (method === "GET" && parsedUrl.pathname === "/readyz") {
        const readiness = this.observability
          ? await this.observability.evaluateReadiness()
          : { ready: true, checks: [] };
        this.sendJson(res, readiness.ready ? 200 : 503, {
          status: readiness.ready ? "READY" : "NOT_READY",
          checks: readiness.checks
        });
        return;
      }
      if (method === "GET" && parsedUrl.pathname === "/metrics" && this.observability) {
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
        res.end(this.observability.exportPrometheusText());
        return;
      }

      const traceCtx = parseOrCreateTraceContext(req.headers["traceparent"]);
      res.setHeader("traceparent", formatTraceparent(traceCtx));

      const matched = this.matchRoute(method, parsedUrl.pathname);

      if (!matched) {
        this.sendProblem(res, 404, "NOT_FOUND", `No OpenAPI route matched ${method} ${parsedUrl.pathname}`);
        return;
      }

      let principal: PrincipalContext;
      if (this.oidcVerifier) {
        try {
          principal = await this.oidcVerifier.verifyAuthorizationHeader(
            req.headers["authorization"]
          );
        } catch (err) {
          if (err instanceof OidcSecurityError) {
            this.sendProblem(res, err.httpStatus, err.code, err.message);
            return;
          }
          throw err;
        }
      } else {
        principal = extractPrincipalFromHeaders(req);
      }

      const runWork = async (): Promise<void> => {
        const { plan, pathParams } = matched;
        const binding = this.machine.skeleton.bindings[plan.bindingId];
        if (!binding) {
          this.sendProblem(res, 404, "NOT_FOUND", `Binding '${plan.bindingId}' not found`);
          return;
        }

        if (binding.kind === "history") {
          const targetId = plan.targetIdParam ? pathParams[plan.targetIdParam] : undefined;
          const result = await this.portTarget.history({
            bindingId: plan.bindingId,
            targetId: targetId ?? ""
          });
          if (!result.ok) {
            this.sendProblem(res, mapErrorStatus(result.code), result.code, result.message);
            return;
          }
          this.sendJson(res, plan.successStatus, { id: result.id, entries: result.entries });
          return;
        }

        if (binding.kind === "read") {
          const targetId = plan.targetIdParam ? pathParams[plan.targetIdParam] : undefined;
          const result = await this.portTarget.read({
            bindingId: plan.bindingId,
            targetId: targetId ?? ""
          });
          if (!result.ok) {
            this.sendProblem(res, mapErrorStatus(result.code), result.code, result.message);
            return;
          }
          this.sendJson(res, plan.successStatus, result.data, result.version);
          return;
        }

        if (binding.kind === "search") {
          const criteria = buildSearchCriteriaFromQuery(parsedUrl.searchParams);
          const result = await this.portTarget.search({
            bindingId: plan.bindingId,
            criteria
          });
          if (!result.ok) {
            this.sendProblem(res, mapErrorStatus(result.code), result.code, result.message);
            return;
          }
          this.sendJson(res, plan.successStatus, result.page);
          return;
        }

        const body = await readJsonBody(req);
        const expectedVersion = parseIfMatchHeader(req.headers["if-match"]);
        const targetId = plan.targetIdParam ? pathParams[plan.targetIdParam] : undefined;

        const result = await this.portTarget.dispatch({
          bindingId: plan.bindingId,
          targetId,
          expectedVersion,
          payload: body
        });

        if (!result.ok) {
          this.sendProblem(
            res,
            mapErrorStatus(result.code),
            result.code,
            result.message,
            result.violations
          );
          return;
        }

        this.sendJson(res, plan.successStatus, result.data, result.version);
      };

      await this.contextAdapter.runWithPrincipal(principal, () =>
        this.observability ? this.observability.runWithTrace(traceCtx, runWork) : runWork()
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal server error";
      this.sendProblem(res, 500, "INTERNAL_ERROR", msg);
    }
  }

  private matchRoute(
    method: string,
    pathname: string
  ): { readonly plan: CompiledHttpRoutePlan; readonly pathParams: Record<string, string> } | null {
    for (const m of this.matchers) {
      if (m.plan.method !== method) continue;
      const exec = m.regex.exec(pathname);
      if (!exec) continue;
      const pathParams: Record<string, string> = {};
      for (let i = 0; i < m.paramNames.length; i++) {
        pathParams[m.paramNames[i]!] = decodeURIComponent(exec[i + 1] ?? "");
      }
      return { plan: m.plan, pathParams };
    }
    return null;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, etagVersion?: number): void {
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8"
    };
    if (etagVersion !== undefined) {
      headers["ETag"] = `"${etagVersion}"`;
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  }

  private sendProblem(
    res: ServerResponse,
    status: number,
    code: string,
    detail: string,
    violations?: readonly Violation[]
  ): void {
    const problem: JsonObj = {
      type: `https://portloom.de-braighter.cloud/problems/${code.toLowerCase()}`,
      title: code,
      status,
      detail,
      code,
      ...(violations ? { errors: violations } : {})
    };
    res.writeHead(status, {
      "Content-Type": "application/problem+json; charset=utf-8"
    });
    res.end(JSON.stringify(problem));
  }
}

function compilePathMatcher(plan: CompiledHttpRoutePlan): CompiledRouteMatcher {
  const paramNames: string[] = [];
  const pattern = plan.pathTemplate.replace(/\{([^}]+)\}/g, (_, pName: string) => {
    paramNames.push(pName);
    return "([^/]+)";
  });
  return {
    plan,
    regex: new RegExp(`^${pattern}$`),
    paramNames
  };
}

function extractPrincipalFromHeaders(req: IncomingMessage): PrincipalContext {
  const subject =
    typeof req.headers["x-usm-subject"] === "string"
      ? req.headers["x-usm-subject"]
      : "demo-user";
  const rolesHeader =
    typeof req.headers["x-usm-roles"] === "string" ? req.headers["x-usm-roles"] : "";
  const roles = rolesHeader
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const tenantId =
    typeof req.headers["x-usm-tenant"] === "string" ? req.headers["x-usm-tenant"] : undefined;
  return { subject, roles, tenantId, claims: tenantId ? { tenantId } : {} };
}

function parseIfMatchHeader(header: string | string[] | undefined): number | undefined {
  if (typeof header !== "string") return undefined;
  const cleaned = header.replace(/^W\//, "").replace(/^"|"$/g, "");
  const num = Number(cleaned);
  return Number.isInteger(num) ? num : undefined;
}

function buildSearchCriteriaFromQuery(params: URLSearchParams): SearchCriteria {
  const reserved = new Set(["pageNumber", "pageSize", "sortBy", "sortDirection"]);
  const filters: SearchFilterPredicate[] = [];
  for (const [key, val] of params.entries()) {
    if (reserved.has(key) || val === "") continue;
    filters.push({ field: key, op: "eq", value: val });
  }
  return {
    pageNumber: params.has("pageNumber") ? Number(params.get("pageNumber")) : 0,
    pageSize: params.has("pageSize") ? Number(params.get("pageSize")) : 20,
    sortBy: params.get("sortBy") ?? undefined,
    sortDirection: params.get("sortDirection") === "DESC" ? "DESC" : "ASC",
    filters
  };
}

function mapErrorStatus(code: ErrorCode): number {
  switch (code) {
    case "NOT_FOUND":
      return 404;
    case "FORBIDDEN":
      return 403;
    case "STATE_CONFLICT":
    case "VERSION_CONFLICT":
      return 409;
    case "INVARIANT_VIOLATION":
      return 422;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<JsonObj> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as JsonObj;
}
