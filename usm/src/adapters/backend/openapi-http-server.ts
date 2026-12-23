import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { getPathValue } from "../../kernel/json-logic.js";
import type {
  ErrorCode,
  PrincipalContext,
  SearchCriteria,
  SearchFilterPredicate,
  Violation
} from "../../kernel/ports.js";
import type { SkeletonMachine } from "../../kernel/skeleton-machine.js";
import type {
  CompiledHttpDocumentBindingPlan,
  CompiledHttpRoutePlan,
  JsonObj
} from "../../kernel/skeleton-types.js";
import {
  BlobStorageError,
  sanitizeDocumentFilename,
  type BlobClaimCheckPort,
  type BlobClaimReference
} from "./blob-claim-check.js";
import {
  InstrumentedMachineDecorator,
  formatTraceparent,
  parseOrCreateTraceContext,
  type ReadinessCheckResult,
  type ReadinessProbe,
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

export type IdempotencyClaimResult =
  | { readonly status: "CLAIMED" }
  | { readonly status: "COMPLETED"; readonly record: IdempotencyRecord }
  | { readonly status: "IN_FLIGHT" }
  | { readonly status: "MISMATCH" };

export interface IdempotencyStorePort {
  get(key: string): Promise<IdempotencyRecord | null> | IdempotencyRecord | null;
  put(record: IdempotencyRecord): Promise<void> | void;
  tryClaim?(
    key: string,
    fingerprint: string,
    nowIso: string
  ): Promise<IdempotencyClaimResult> | IdempotencyClaimResult;
  releaseClaim?(key: string): Promise<void> | void;
}

export class InMemoryIdempotencyStore implements IdempotencyStorePort {
  private readonly entries = new Map<string, IdempotencyRecord>();
  private readonly claims = new Map<string, { readonly fingerprint: string; readonly claimedAtMs: number }>();

  constructor(
    private readonly maxEntries = 10_000,
    private readonly claimLeaseMs = 60_000
  ) {}

  get(key: string): IdempotencyRecord | null {
    return this.entries.get(key) ?? null;
  }

  tryClaim(key: string, fingerprint: string, nowIso: string): IdempotencyClaimResult {
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return { status: "MISMATCH" };
      return { status: "COMPLETED", record: existing };
    }
    const nowMs = Number.isFinite(Date.parse(nowIso)) ? Date.parse(nowIso) : Date.now();
    const activeClaim = this.claims.get(key);
    if (activeClaim) {
      if (activeClaim.fingerprint !== fingerprint) return { status: "MISMATCH" };
      if (nowMs - activeClaim.claimedAtMs <= this.claimLeaseMs) {
        return { status: "IN_FLIGHT" };
      }
    }
    this.claims.set(key, { fingerprint, claimedAtMs: nowMs });
    return { status: "CLAIMED" };
  }

  releaseClaim(key: string): void {
    this.claims.delete(key);
  }

  put(record: IdempotencyRecord): void {
    this.claims.delete(record.key);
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
  constructor(
    private readonly db: DatabaseSync,
    private readonly claimLeaseMs = 60_000
  ) {}

  get(key: string): IdempotencyRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM "usm_idempotency_keys" WHERE "idempotency_key" = ? AND "status_code" > 0`
      )
      .get(key) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.hydrateRecord(row);
  }

  tryClaim(key: string, fingerprint: string, nowIso: string): IdempotencyClaimResult {
    const inspectExisting = (): IdempotencyClaimResult | null => {
      const row = this.db
        .prepare(`SELECT * FROM "usm_idempotency_keys" WHERE "idempotency_key" = ?`)
        .get(key) as Record<string, unknown> | undefined;
      if (!row) return null;

      if (String(row["request_fingerprint"]) !== fingerprint) {
        return { status: "MISMATCH" };
      }
      const statusCode = Number(row["status_code"]);
      if (statusCode > 0) {
        return { status: "COMPLETED", record: this.hydrateRecord(row) };
      }

      // status_code === 0 is an active distributed claim; check crash-recovery lease TTL
      const claimedMs = Date.parse(String(row["created_at"]));
      const nowMs = Number.isFinite(Date.parse(nowIso)) ? Date.parse(nowIso) : Date.now();
      if (Number.isFinite(claimedMs) && nowMs - claimedMs > this.claimLeaseMs) {
        const takeover = this.db
          .prepare(
            `UPDATE "usm_idempotency_keys"
                SET "created_at" = ?
              WHERE "idempotency_key" = ?
                AND "status_code" = 0
                AND "created_at" = ?`
          )
          .run(nowIso, key, String(row["created_at"]));
        if (Number(takeover.changes) === 1) {
          return { status: "CLAIMED" };
        }
      }
      return { status: "IN_FLIGHT" };
    };

    const pre = inspectExisting();
    if (pre) return pre;

    const ins = this.db
      .prepare(
        `INSERT INTO "usm_idempotency_keys" (
          "idempotency_key", "request_fingerprint", "status_code", "etag_version", "response_json", "created_at"
        ) VALUES (?, ?, 0, NULL, '{}', ?)
        ON CONFLICT("idempotency_key") DO NOTHING`
      )
      .run(key, fingerprint, nowIso);

    if (Number(ins.changes) === 1) {
      return { status: "CLAIMED" };
    }

    return inspectExisting() ?? { status: "IN_FLIGHT" };
  }

  releaseClaim(key: string): void {
    this.db
      .prepare(
        `DELETE FROM "usm_idempotency_keys" WHERE "idempotency_key" = ? AND "status_code" = 0`
      )
      .run(key);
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

  private hydrateRecord(row: Record<string, unknown>): IdempotencyRecord {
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

export interface CorsPolicyOptions {
  readonly allowedOrigins: readonly string[];
  readonly allowCredentials?: boolean;
  readonly maxAgeSeconds?: number;
}

interface CompiledRouteMatcher {
  readonly plan: CompiledHttpRoutePlan;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
}

interface CompiledDocumentRouteMatcher {
  readonly plan: CompiledHttpDocumentBindingPlan;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
}

type InFlightIdempotencySettlement =
  | { readonly kind: "completed"; readonly record: IdempotencyRecord }
  | { readonly kind: "mismatch" }
  | { readonly kind: "aborted" };

const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB

export class GenericOpenApiHttpAdapter {
  public readonly sseHub: UsmSseLivePushHub;
  private readonly matchers: readonly CompiledRouteMatcher[];
  private readonly docMatchers: readonly CompiledDocumentRouteMatcher[];
  private readonly oidcVerifier?: OidcJwksVerifier;
  private readonly observability?: UsmObservabilityHub;
  private readonly readinessProbes: readonly ReadinessProbe[];
  private readonly blobStore?: BlobClaimCheckPort;
  private readonly onDocumentStaged?: (
    ref: BlobClaimReference,
    bytes: Uint8Array,
    principal: PrincipalContext
  ) => Promise<void> | void;
  private readonly maxBodyBytes: number;
  private readonly idempotencyStore: IdempotencyStorePort;
  private readonly cors?: CorsPolicyOptions;
  private readonly allowedOriginSet?: ReadonlySet<string>;
  private readonly portTarget: SkeletonMachine | InstrumentedMachineDecorator;
  private server?: Server;
  private draining = false;
  private inFlightRequests = 0;
  private readonly drainWaiters: Array<() => void> = [];
  private readonly inFlightIdempotency = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly promise: Promise<InFlightIdempotencySettlement>;
    }
  >();

  constructor(
    private readonly machine: SkeletonMachine,
    private readonly contextAdapter: NodeBackendContextAdapter,
    options?: {
      readonly oidcVerifier?: OidcJwksVerifier;
      readonly observability?: UsmObservabilityHub;
      readonly readinessProbes?: readonly ReadinessProbe[];
      readonly blobStore?: BlobClaimCheckPort;
      readonly onDocumentStaged?: (
        ref: BlobClaimReference,
        bytes: Uint8Array,
        principal: PrincipalContext
      ) => Promise<void> | void;
      readonly maxBodyBytes?: number;
      readonly idempotencyStore?: IdempotencyStorePort;
      readonly sseHub?: UsmSseLivePushHub;
      readonly cors?: CorsPolicyOptions;
    }
  ) {
    const routes = machine.skeleton.adapterPlans.httpRoutes ?? [];
    this.matchers = routes.map((plan) => compilePathMatcher(plan));
    const docRoutes = machine.skeleton.adapterPlans.httpDocumentRoutes ?? [];
    this.docMatchers = docRoutes.map((plan) => compileDocumentPathMatcher(plan));
    this.oidcVerifier = options?.oidcVerifier;
    this.observability = options?.observability;
    this.readinessProbes = options?.readinessProbes ?? [];
    this.blobStore = options?.blobStore;
    this.onDocumentStaged = options?.onDocumentStaged;
    this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.idempotencyStore = options?.idempotencyStore ?? new InMemoryIdempotencyStore();
    this.sseHub = options?.sseHub ?? new UsmSseLivePushHub();
    this.cors = options?.cors;
    this.allowedOriginSet = options?.cors
      ? new Set(options.cors.allowedOrigins)
      : undefined;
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

  markDraining(): void {
    this.draining = true;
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

  canHandleRoute(method: string, pathname: string): boolean {
    const upper = method.toUpperCase();
    return Boolean(
      this.matchDocumentRoute(upper, pathname) || this.matchRoute(upper, pathname)
    );
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");

    // CORS Origin Allowlist & Preflight Gate
    if (this.cors && this.allowedOriginSet) {
      const origin = typeof req.headers["origin"] === "string" ? req.headers["origin"] : undefined;
      if (origin) {
        res.setHeader("Vary", "Origin");
        if (!this.allowedOriginSet.has(origin)) {
          this.sendProblem(
            res,
            403,
            "CORS_ORIGIN_FORBIDDEN",
            `Origin '${origin}' is not permitted by CORS allowlist`
          );
          return;
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        if (this.cors.allowCredentials) {
          res.setHeader("Access-Control-Allow-Credentials", "true");
        }
        res.setHeader(
          "Access-Control-Expose-Headers",
          "ETag, traceparent, X-Idempotent-Replay, Retry-After"
        );
      }
      if (method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Authorization, Content-Type, If-Match, Idempotency-Key, traceparent, X-Document-Filename"
        );
        res.setHeader(
          "Access-Control-Max-Age",
          String(this.cors.maxAgeSeconds ?? 600)
        );
        res.writeHead(204);
        res.end();
        return;
      }
    }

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
      const obsChecks = this.observability
        ? (await this.observability.evaluateReadiness()).checks
        : [];
      const extraChecks: ReadinessCheckResult[] = [];
      for (const probe of this.readinessProbes) {
        try {
          extraChecks.push(await probe());
        } catch (err) {
          extraChecks.push({
            name: "readiness-probe",
            ready: false,
            detail: err instanceof Error ? err.message : "Probe threw exception"
          });
        }
      }
      const allChecks = [...obsChecks, ...extraChecks];
      const ready = allChecks.every((c) => c.ready);
      this.sendJson(res, ready ? 200 : 503, {
        status: ready ? "READY" : "NOT_READY",
        checks: allChecks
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

      const matchedDoc = this.matchDocumentRoute(method, parsedUrl.pathname);
      const matched = matchedDoc ? undefined : this.matchRoute(method, parsedUrl.pathname);

      if (!matchedDoc && !matched) {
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
        const hasExplicitDevPrincipal =
          req.headers["x-usm-subject"] !== undefined ||
          req.headers["x-usm-roles"] !== undefined ||
          req.headers["x-usm-tenant"] !== undefined ||
          req.headers["x-usm-claims"] !== undefined;
        principal = hasExplicitDevPrincipal
          ? extractPrincipalFromHeaders(req)
          : this.contextAdapter.principal();
      }

      if (matchedDoc) {
        await this.contextAdapter.runWithPrincipal(principal, () =>
          this.observability
            ? this.observability.runWithTrace(traceCtx, () =>
                this.handleDocumentRoute(req, res, parsedUrl, matchedDoc.plan, matchedDoc.pathParams, principal)
              )
            : this.handleDocumentRoute(req, res, parsedUrl, matchedDoc.plan, matchedDoc.pathParams, principal)
        );
        return;
      }

      const runWork = async (): Promise<void> => {
        const { plan, pathParams } = matched!;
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

        const expectedVersion = parseIfMatchHeader(req.headers["if-match"]);
        const targetId = plan.targetIdParam ? pathParams[plan.targetIdParam] : undefined;

        if (!idempotencyKey) {
          await this.executeMutationAndRespond(res, plan, binding, targetId, expectedVersion, body);
          return;
        }

        const scopedKey = `${principal.tenantId ?? "_"}:${principal.subject}:${idempotencyKey}`;
        const requestFingerprint = createHash("sha256")
          .update(`${method}:${parsedUrl.pathname}:${rawText}`)
          .digest("hex");

        // 1. Check in-process Single-Flight registry synchronously (zero microtask race window!)
        const activeFlight = this.inFlightIdempotency.get(scopedKey);
        if (activeFlight) {
          if (activeFlight.fingerprint !== requestFingerprint) {
            this.sendProblem(
              res,
              422,
              "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
              `Idempotency-Key '${idempotencyKey}' is currently in flight with a different request route or payload`
            );
            return;
          }
          const settled = await activeFlight.promise;
          if (settled.kind === "completed") {
            res.setHeader("X-Idempotent-Replay", "true");
            this.sendJson(
              res,
              settled.record.statusCode,
              settled.record.responseBody,
              settled.record.etagVersion
            );
            return;
          }
          res.setHeader("Retry-After", "1");
          this.sendProblem(
            res,
            409,
            "IDEMPOTENCY_KEY_IN_FLIGHT",
            `Concurrent primary request for Idempotency-Key '${idempotencyKey}' did not complete; retry safely`
          );
          return;
        }

        // 2. Register this request synchronously as the local Single-Flight leader
        let settleFlight!: (outcome: InFlightIdempotencySettlement) => void;
        const flightPromise = new Promise<InFlightIdempotencySettlement>((resolve) => {
          settleFlight = resolve;
        });
        this.inFlightIdempotency.set(scopedKey, {
          fingerprint: requestFingerprint,
          promise: flightPromise
        });

        let claimHeldInStore = false;
        let flightSettled = false;
        const finishFlight = (outcome: InFlightIdempotencySettlement) => {
          if (!flightSettled) {
            flightSettled = true;
            settleFlight(outcome);
          }
        };

        try {
          const nowIso = new Date().toISOString();
          if (this.idempotencyStore.tryClaim) {
            const claim = await this.idempotencyStore.tryClaim(scopedKey, requestFingerprint, nowIso);
            if (claim.status === "MISMATCH") {
              finishFlight({ kind: "mismatch" });
              this.sendProblem(
                res,
                422,
                "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
                `Idempotency-Key '${idempotencyKey}' was already used with a different request route or payload`
              );
              return;
            }
            if (claim.status === "COMPLETED") {
              finishFlight({ kind: "completed", record: claim.record });
              res.setHeader("X-Idempotent-Replay", "true");
              this.sendJson(
                res,
                claim.record.statusCode,
                claim.record.responseBody,
                claim.record.etagVersion
              );
              return;
            }
            if (claim.status === "IN_FLIGHT") {
              finishFlight({ kind: "aborted" });
              res.setHeader("Retry-After", "1");
              this.sendProblem(
                res,
                409,
                "IDEMPOTENCY_KEY_IN_FLIGHT",
                `Idempotency-Key '${idempotencyKey}' is currently being processed by another worker`
              );
              return;
            }
            claimHeldInStore = true;
          } else {
            const cached = await this.idempotencyStore.get(scopedKey);
            if (cached) {
              if (cached.fingerprint !== requestFingerprint) {
                finishFlight({ kind: "mismatch" });
                this.sendProblem(
                  res,
                  422,
                  "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
                  `Idempotency-Key '${idempotencyKey}' was already used with a different request route or payload`
                );
                return;
              }
              finishFlight({ kind: "completed", record: cached });
              res.setHeader("X-Idempotent-Replay", "true");
              this.sendJson(res, cached.statusCode, cached.responseBody, cached.etagVersion);
              return;
            }
          }

          const record = await this.executeMutationAndRespond(
            res,
            plan,
            binding,
            targetId,
            expectedVersion,
            body,
            {
              scopedKey,
              requestFingerprint
            }
          );

          if (record) {
            claimHeldInStore = false; // put() upgraded claim to permanent record
            finishFlight({ kind: "completed", record });
          } else {
            if (claimHeldInStore) {
              await this.idempotencyStore.releaseClaim?.(scopedKey);
              claimHeldInStore = false;
            }
            finishFlight({ kind: "aborted" });
          }
        } finally {
          if (claimHeldInStore) {
            try {
              await this.idempotencyStore.releaseClaim?.(scopedKey);
            } catch {
              // ignore cleanup errors on closed DB
            }
          }
          finishFlight({ kind: "aborted" });
          this.inFlightIdempotency.delete(scopedKey);
        }
      };

      await this.contextAdapter.runWithPrincipal(principal, () =>
        this.observability ? this.observability.runWithTrace(traceCtx, runWork) : runWork()
      );
    } catch (err) {
      if (err instanceof BlobStorageError) {
        this.sendProblem(res, err.httpStatus, err.code, err.message);
        return;
      }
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

  private async executeMutationAndRespond(
    res: ServerResponse,
    plan: CompiledHttpRoutePlan,
    binding: NonNullable<SkeletonMachine["skeleton"]["bindings"][string]>,
    targetId: string | undefined,
    expectedVersion: number | undefined,
    body: JsonObj,
    idempotencyMeta?: {
      readonly scopedKey: string;
      readonly requestFingerprint: string;
    }
  ): Promise<IdempotencyRecord | null> {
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
      return null;
    }

    let savedRecord: IdempotencyRecord | null = null;
    if (idempotencyMeta) {
      savedRecord = {
        key: idempotencyMeta.scopedKey,
        fingerprint: idempotencyMeta.requestFingerprint,
        statusCode: plan.successStatus,
        etagVersion: result.version,
        responseBody: result.data,
        createdAt: new Date().toISOString()
      };
      await this.idempotencyStore.put(savedRecord);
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
    return savedRecord;
  }

  private matchDocumentRoute(
    method: string,
    pathname: string
  ): {
    readonly plan: CompiledHttpDocumentBindingPlan;
    readonly pathParams: Record<string, string>;
  } | null {
    for (const m of this.docMatchers) {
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

  private async handleDocumentRoute(
    req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL,
    plan: CompiledHttpDocumentBindingPlan,
    pathParams: Readonly<Record<string, string>>,
    principal: PrincipalContext
  ): Promise<void> {
    if (!this.blobStore) {
      this.sendProblem(
        res,
        501,
        "BLOB_STORE_NOT_CONFIGURED",
        `Document route '${plan.portRef}' requires a configured BlobClaimCheckPort`
      );
      return;
    }

    if (plan.kind === "upload") {
      const capBytes = plan.maxBytes ?? this.maxBodyBytes;
      const rawBytes = await readBinaryBodyWithLimit(req, capBytes);
      const rawContentType =
        typeof req.headers["content-type"] === "string"
          ? req.headers["content-type"].split(";")[0]!.trim().toLowerCase()
          : "application/octet-stream";

      let filename =
        (typeof req.headers["x-document-filename"] === "string"
          ? decodeURIComponent(req.headers["x-document-filename"])
          : typeof req.headers["x-usm-filename"] === "string"
            ? decodeURIComponent(req.headers["x-usm-filename"])
            : undefined) ??
        parsedUrl.searchParams.get("filename") ??
        "document.bin";
      let mimeType = rawContentType || "application/octet-stream";
      let uploadBytes = rawBytes;

      // Support optional JSON envelope { filename, mimeType, base64 } for non-binary HTTP clients
      if (rawContentType === "application/json") {
        let parsedEnv: JsonObj;
        try {
          parsedEnv = JSON.parse(Buffer.from(rawBytes).toString("utf8")) as JsonObj;
        } catch (err) {
          throw new HttpInvalidJsonError(
            `Invalid JSON upload envelope: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        if (typeof parsedEnv["filename"] === "string") filename = parsedEnv["filename"];
        if (typeof parsedEnv["mimeType"] === "string") mimeType = parsedEnv["mimeType"];
        if (typeof parsedEnv["base64"] === "string") {
          uploadBytes = new Uint8Array(Buffer.from(parsedEnv["base64"], "base64"));
        }
      }

      const staged = await this.blobStore.stageUpload({
        filename,
        mimeType,
        bytes: uploadBytes,
        uploadedBy: principal.subject,
        initialScanStatus: plan.requireScan ? "PENDING_SCAN" : "CLEAN",
        maxBytesOverride: plan.maxBytes,
        allowedMimeTypesOverride: plan.allowedMimeTypes
      });

      if (this.onDocumentStaged) {
        void Promise.resolve(this.onDocumentStaged(staged, uploadBytes, principal)).catch(() => {
          // background scanner errors are handled inside scanner / DLQ
        });
      }

      this.sendJson(res, plan.successStatus, staged);
      return;
    }

    // kind === "download" (enforces parent aggregate Tenant + Row-Level Security + Blob Attachment Ownership!)
    const blobId = plan.blobIdParam ? (pathParams[plan.blobIdParam] ?? "") : "";
    if (!blobId) {
      this.sendProblem(res, 404, "NOT_FOUND", "Missing blobId parameter");
      return;
    }

    let expectedSha256: string | undefined;
    let resolvedAggregateTargetId: string | undefined;
    let loadedParentEntity: JsonObj | undefined;
    if (plan.readBindingId && plan.targetIdParam) {
      const targetId = pathParams[plan.targetIdParam] ?? "";
      resolvedAggregateTargetId = targetId;
      const readRes = await this.portTarget.read({
        bindingId: plan.readBindingId,
        targetId
      });
      if (!readRes.ok) {
        this.sendProblem(res, mapErrorStatus(readRes.code), readRes.code, readRes.message);
        return;
      }
      loadedParentEntity = readRes.data;

      // Verify requested blobId is genuinely attached to this aggregate (prevents IDOR / BOLA!)
      const attachedRef = findAttachedBlobRef(
        readRes.data,
        blobId,
        plan.documentFields
      );
      if (!attachedRef) {
        this.sendProblem(
          res,
          404,
          "NOT_FOUND",
          `Document '${blobId}' is not attached to '${plan.aggregate}/${targetId}'`
        );
        return;
      }
      if (typeof attachedRef["sha256"] === "string") {
        expectedSha256 = attachedRef["sha256"];
      }
      if (attachedRef["scanStatus"] === "QUARANTINED") {
        this.sendProblem(
          res,
          423,
          "BLOB_QUARANTINED",
          `Document '${blobId}' failed malware scan and is quarantined`
        );
        return;
      }
      if (attachedRef["scanStatus"] === "PENDING_SCAN" && !plan.allowPendingDownload) {
        this.sendProblem(
          res,
          409,
          "BLOB_SCAN_PENDING",
          `Document '${blobId}' malware scan is still pending`
        );
        return;
      }
    }

    const verified = this.blobStore.readVerifiedBytes
      ? await this.blobStore.readVerifiedBytes(blobId, {
          expectedSha256,
          allowPendingScan: plan.allowPendingDownload
        })
      : await this.blobStore.downloadWithToken(
          this.blobStore.createPreSignedDownloadToken(blobId, Math.floor(Date.now() / 1000) + 60)
        );

    if (plan.onDownloadBindingId) {
      const downloadEventPayload: JsonObj = {
        portRef: plan.portRef,
        operationId: plan.operationId,
        aggregate: plan.aggregate ?? null,
        aggregateId: resolvedAggregateTargetId ?? null,
        entity: loadedParentEntity ?? {},
        blob: {
          blobId,
          filename: verified.metadata.filename,
          mimeType: verified.metadata.mimeType,
          sha256: verified.metadata.sha256,
          sizeBytes: verified.bytes.byteLength
        },
        principal: {
          subject: principal.subject,
          tenantId: principal.tenantId ?? null,
          roles: principal.roles,
          claims: principal.claims
        },
        timestamp: this.contextAdapter.now()
      };
      let onDownloadTargetId: string | undefined;
      if (plan.onDownloadTargetIdPath) {
        const extracted = getPathValue(downloadEventPayload, plan.onDownloadTargetIdPath);
        if (extracted !== undefined && extracted !== null && extracted !== "") {
          onDownloadTargetId = String(extracted);
        }
      }
      const auditRes = await this.portTarget.dispatch({
        bindingId: plan.onDownloadBindingId,
        targetId: onDownloadTargetId,
        payload: downloadEventPayload
      });
      if (!auditRes.ok && auditRes.code !== "STATE_CONFLICT") {
        this.sendProblem(
          res,
          mapErrorStatus(auditRes.code),
          auditRes.code,
          auditRes.message,
          auditRes.violations
        );
        return;
      }
    }

    const safeName = sanitizeDocumentFilename(verified.metadata.filename);
    const SAFE_INLINE_MIMES = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp"]);
    const disposition =
      parsedUrl.searchParams.get("disposition") === "inline" &&
      SAFE_INLINE_MIMES.has(verified.metadata.mimeType)
        ? "inline"
        : "attachment";

    res.writeHead(plan.successStatus, {
      "Content-Type": verified.metadata.mimeType,
      "Content-Length": String(verified.bytes.byteLength),
      "Content-Disposition": `${disposition}; filename="${safeName}"`,
      ETag: `"${verified.metadata.sha256}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store"
    });
    res.end(Buffer.from(verified.bytes));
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

function compileDocumentPathMatcher(
  plan: CompiledHttpDocumentBindingPlan
): CompiledDocumentRouteMatcher {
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

function findAttachedBlobRef(
  entityData: JsonObj,
  targetBlobId: string,
  candidateFields?: readonly string[]
): JsonObj | undefined {
  const keys = candidateFields ?? Object.keys(entityData);
  for (const key of keys) {
    const val = entityData[key];
    if (!val) continue;
    if (typeof val === "object" && !Array.isArray(val)) {
      if ((val as JsonObj)["blobId"] === targetBlobId) return val as JsonObj;
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          if ((item as JsonObj)["blobId"] === targetBlobId) return item as JsonObj;
        }
      }
    }
  }
  return undefined;
}

async function readBinaryBodyWithLimit(
  req: IncomingMessage,
  maxBytes: number
): Promise<Uint8Array> {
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
    throw new BlobStorageError(
      "BLOB_TOO_LARGE",
      413,
      `Binary upload size (${totalBytes} bytes) exceeds maximum allowed ${maxBytes} bytes`
    );
  }
  return new Uint8Array(Buffer.concat(chunks));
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
  let extraClaims: JsonObj = {};
  if (typeof req.headers["x-usm-claims"] === "string" && req.headers["x-usm-claims"].trim()) {
    try {
      const parsed = JSON.parse(req.headers["x-usm-claims"]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        extraClaims = parsed as JsonObj;
      }
    } catch {
      // ignore malformed dev claims header
    }
  }
  return {
    subject,
    roles,
    tenantId,
    claims: { ...extraClaims, ...(tenantId ? { tenantId } : {}) }
  };
}

function parseIfMatchHeader(header: string | string[] | undefined): number | undefined {
  if (typeof header !== "string") return undefined;
  const cleaned = header.replace(/^W\//, "").replace(/^"|"$/g, "");
  const num = Number(cleaned);
  return Number.isInteger(num) ? num : undefined;
}

const QUERY_OP_SUFFIXES = new Set([
  "eq",
  "neq",
  "in",
  "like",
  "gt",
  "gte",
  "lt",
  "lte",
  "subtreeOf"
]);

function buildSearchCriteriaFromQuery(params: URLSearchParams): SearchCriteria {
  const reserved = new Set(["pageNumber", "pageSize", "sortBy", "sortDirection", "asOf"]);
  const filters: SearchFilterPredicate[] = [];
  for (const [rawKey, val] of params.entries()) {
    if (reserved.has(rawKey) || val === "") continue;
    let field = rawKey;
    let op: SearchFilterPredicate["op"] = "eq";
    const colonIdx = rawKey.lastIndexOf(":");
    const dunderIdx = rawKey.lastIndexOf("__");
    if (colonIdx > 0 && QUERY_OP_SUFFIXES.has(rawKey.slice(colonIdx + 1))) {
      field = rawKey.slice(0, colonIdx);
      op = rawKey.slice(colonIdx + 1) as SearchFilterPredicate["op"];
    } else if (dunderIdx > 0 && QUERY_OP_SUFFIXES.has(rawKey.slice(dunderIdx + 2))) {
      field = rawKey.slice(0, dunderIdx);
      op = rawKey.slice(dunderIdx + 2) as SearchFilterPredicate["op"];
    }
    const parsedVal: unknown =
      op === "in" ? val.split(",").map((s) => s.trim()).filter(Boolean) : val;
    filters.push({ field, op, value: parsedVal });
  }
  return {
    pageNumber: params.has("pageNumber") ? Number(params.get("pageNumber")) : 0,
    pageSize: params.has("pageSize") ? Number(params.get("pageSize")) : 20,
    sortBy: params.get("sortBy") ?? undefined,
    sortDirection: params.get("sortDirection") === "DESC" ? "DESC" : "ASC",
    ...(params.get("asOf") ? { asOf: params.get("asOf")! } : {}),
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
