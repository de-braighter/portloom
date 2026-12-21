import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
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
import { UsmSseLivePushHub } from "./sse-live-push.js";

export interface IdempotencyRecord {
  readonly key: string;
  readonly fingerprint: string;
  readonly statusCode: number;
  readonly etagVersion?: number;
  readonly responseBody: unknown;
  readonly createdAt: string;
}

export interface IdempotencyStorePort {
  get(key: string): Promise<IdempotencyRecord | null> | IdempotencyRecord | null;
  put(record: IdempotencyRecord): Promise<void> | void;
}

export class InMemoryIdempotencyStore implements IdempotencyStorePort {
  private readonly entries = new Map<string, IdempotencyRecord>();

  constructor(private readonly maxEntries = 10_000) {}

  get(key: string): IdempotencyRecord | null {
    return this.entries.get(key) ?? null;
  }

  put(record: IdempotencyRecord): void {
    if (!this.entries.has(record.key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(record.key, record);
  }
}

export class SqliteIdempotencyStore implements IdempotencyStorePort {
  constructor(private readonly db: DatabaseSync) {}

  get(key: string): IdempotencyRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM "usm_idempotency_keys" WHERE "idempotency_key" = ?`)
      .get(key) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      key: String(row["idempotency_key"]),
      fingerprint: String(row["request_fingerprint"]),
      statusCode: Number(row["status_code"]),
      ...(row["etag_version"] !== null && row["etag_version"] !== undefined
        ? { etagVersion: Number(row["etag_version"]) }
        : {}),
      responseBody: JSON.parse(String(row["response_json"])) as unknown,
      createdAt: String(row["created_at"])
    };
  }

  put(record: IdempotencyRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO "usm_idempotency_keys" (
          "idempotency_key", "request_fingerprint", "status_code", "etag_version", "response_json", "created_at"
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.key,
        record.fingerprint,
        record.statusCode,
        record.etagVersion ?? null,
        JSON.stringify(record.responseBody),
        record.createdAt
      );
  }
}

export class HttpPayloadTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`HTTP request body exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = "HttpPayloadTooLargeError";
  }
}

export class HttpInvalidJsonError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "HttpInvalidJsonError";
  }
}

interface CompiledRouteMatcher {
  readonly plan: CompiledHttpRoutePlan;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
}

const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB

export class GenericOpenApiHttpAdapter {
  public readonly sseHub: UsmSseLivePushHub;
  private readonly matchers: readonly CompiledRouteMatcher[];
  private readonly oidcVerifier?: OidcJwksVerifier;
  private readonly observability?: UsmObservabilityHub;
  private readonly maxBodyBytes: number;
  private readonly idempotencyStore: IdempotencyStorePort;
  private readonly portTarget: SkeletonMachine | InstrumentedMachineDecorator;
  private server?: Server;
  private draining = false;
  private inFlightRequests = 0;
  private readonly drainWaiters: Array<() => void> = [];

  constructor(
    private readonly machine: SkeletonMachine,
    private readonly contextAdapter: NodeBackendContextAdapter,
    options?: {
      readonly oidcVerifier?: OidcJwksVerifier;
      readonly observability?: UsmObservabilityHub;
      readonly maxBodyBytes?: number;
      readonly idempotencyStore?: IdempotencyStorePort;
      readonly sseHub?: UsmSseLivePushHub;
    }
  ) {
    const routes = machine.skeleton.adapterPlans.httpRoutes ?? [];
    this.matchers = routes.map((plan) => compilePathMatcher(plan));
    this.oidcVerifier = options?.oidcVerifier;
    this.observability = options?.observability;
    this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.idempotencyStore = options?.idempotencyStore ?? new InMemoryIdempotencyStore();
    this.sseHub = options?.sseHub ?? new UsmSseLivePushHub();
    this.portTarget = options?.observability
      ? new InstrumentedMachineDecorator(machine.skeleton.moduleId, machine, options.observability)
      : machine;
  }

  async listen(port = 0, host = "127.0.0.1"): Promise<{ readonly port: number; readonly baseUrl: string }> {
    this.draining = false;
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

  async drainAndClose(timeoutMs = 5_000): Promise<void> {
    this.draining = true;
    this.sseHub.closeAll();

    if (this.inFlightRequests > 0) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        this.drainWaiters.push(finish);
      });
    }

    if (!this.server) return;
    this.server.closeIdleConnections?.();
    if (this.inFlightRequests > 0) {
      this.server.closeAllConnections();
    }
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
  }

  async close(): Promise<void> {
    this.draining = true;
    this.sseHub.closeAll();
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");

    // Liveness probe always responds even while draining
    if (method === "GET" && parsedUrl.pathname === "/healthz") {
      this.sendJson(res, 200, {
        status: "UP",
        draining: this.draining,
        module: this.machine.skeleton.moduleId
      });
      return;
    }

    if (method === "GET" && parsedUrl.pathname === "/readyz") {
      if (this.draining) {
        this.sendJson(res, 503, { status: "DRAINING", checks: [] });
        return;
      }
      const readiness = this.observability
        ? await this.observability.evaluateReadiness()
        : { ready: true, checks: [] };
      this.sendJson(res, readiness.ready ? 200 : 503, {
        status: readiness.ready ? "READY" : "NOT_READY",
        checks: readiness.checks
      });
      return;
    }

    if (this.draining) {
      this.sendProblem(
        res,
        503,
        "SERVICE_DRAINING",
        `Module '${this.machine.skeleton.moduleId}' is draining in-flight requests for shutdown`
      );
      return;
    }

    // Long-lived Server-Sent Events subscription (tracked in sseHub, not inFlightRequests)
    if (method === "GET" && parsedUrl.pathname === "/__usm/events") {
      this.sseHub.handleSseSubscribe(req, res);
      return;
    }

    this.inFlightRequests += 1;
    try {
      if (method === "GET" && parsedUrl.pathname === "/metrics" && this.observability) {
        res.writeHead(200, {
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store"
        });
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

        const { rawText, parsed: body } = await readJsonBodyWithLimit(req, this.maxBodyBytes);
        const rawIdempotencyHeader = req.headers["idempotency-key"];
        const idempotencyKey =
          typeof rawIdempotencyHeader === "string" && rawIdempotencyHeader.trim().length > 0
            ? rawIdempotencyHeader.trim()
            : undefined;

        let scopedIdempotencyKey: string | undefined;
        let requestFingerprint: string | undefined;

        if (idempotencyKey) {
          scopedIdempotencyKey = `${principal.tenantId ?? "_"}:${principal.subject}:${idempotencyKey}`;
          requestFingerprint = createHash("sha256")
            .update(`${method}:${parsedUrl.pathname}:${rawText}`)
            .digest("hex");

          const cached = await this.idempotencyStore.get(scopedIdempotencyKey);
          if (cached) {
            if (cached.fingerprint !== requestFingerprint) {
              this.sendProblem(
                res,
                422,
                "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
                `Idempotency-Key '${idempotencyKey}' was already used with a different request route or payload`
              );
              return;
            }
            res.setHeader("X-Idempotent-Replay", "true");
            this.sendJson(res, cached.statusCode, cached.responseBody, cached.etagVersion);
            return;
          }
        }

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

        if (scopedIdempotencyKey && requestFingerprint) {
          await this.idempotencyStore.put({
            key: scopedIdempotencyKey,
            fingerprint: requestFingerprint,
            statusCode: plan.successStatus,
            etagVersion: result.version,
            responseBody: result.data,
            createdAt: new Date().toISOString()
          });
        }

        const machinePlan = this.machine.skeleton.machines[binding.machineId];
        const stateField = machinePlan?.stateField;
        const nextState =
          stateField && typeof result.data[stateField] === "string"
            ? String(result.data[stateField])
            : undefined;

        this.sseHub.broadcastMutation({
          moduleId: this.machine.skeleton.moduleId,
          bindingId: plan.bindingId,
          modelId: binding.modelId,
          aggregateId: result.id,
          version: result.version,
          state: nextState,
          source: "http"
        });

        this.sendJson(res, plan.successStatus, result.data, result.version);
      };

      await this.contextAdapter.runWithPrincipal(principal, () =>
        this.observability ? this.observability.runWithTrace(traceCtx, runWork) : runWork()
      );
    } catch (err) {
      if (err instanceof HttpPayloadTooLargeError) {
        this.sendProblem(res, 413, "PAYLOAD_TOO_LARGE", err.message);
        return;
      }
      if (err instanceof HttpInvalidJsonError) {
        this.sendProblem(res, 400, "INVALID_JSON_PAYLOAD", err.message);
        return;
      }
      const msg = err instanceof Error ? err.message : "Internal server error";
      this.sendProblem(res, 500, "INTERNAL_ERROR", msg);
    } finally {
      this.inFlightRequests -= 1;
      if (this.inFlightRequests === 0 && this.drainWaiters.length > 0) {
        for (const notify of this.drainWaiters.splice(0)) {
          notify();
        }
      }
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
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store"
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
      "Content-Type": "application/problem+json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store"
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

async function readJsonBodyWithLimit(
  req: IncomingMessage,
  maxBytes: number
): Promise<{ readonly rawText: string; readonly parsed: JsonObj }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;
  const hardDrainCap = Math.max(maxBytes * 4, 65_536);

  for await (const rawChunk of req) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      exceeded = true;
      if (totalBytes > hardDrainCap) {
        req.destroy();
        break;
      }
      continue;
    }
    chunks.push(buf);
  }

  if (exceeded) {
    throw new HttpPayloadTooLargeError(maxBytes);
  }

  if (chunks.length === 0) {
    return { rawText: "", parsed: {} };
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return { rawText: "", parsed: {} };
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(text);
  } catch (err) {
    throw new HttpInvalidJsonError(
      `Invalid JSON request body: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (typeof parsedUnknown !== "object" || parsedUnknown === null || Array.isArray(parsedUnknown)) {
    throw new HttpInvalidJsonError("JSON request body must be a JSON object");
  }

  return { rawText: text, parsed: parsedUnknown as JsonObj };
}
