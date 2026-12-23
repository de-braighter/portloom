import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import {
  computeTotalPages,
  hasNextPage,
  type FilterComparison,
  type FilterOp,
  type JsonRecord,
  type SearchRequest,
  type SearchResponse,
  type SortCriteria,
} from "../core/types.js";
import {
  createFieldValidationError,
  createNotFoundError,
  createPayloadTooLargeError,
  createProblemResponse,
} from "../errors/problem.js";
import type { Engine, FlowResult } from "../runtime/executor.js";
import { isRecord, mapDomainToWire } from "../runtime/mapper.js";
import { resolveSchemaRef, type PathOperation, type SpecDocument } from "../spec/model.js";
import { sanitizedDocumentJson } from "../spec/sanitize.js";
import { Authenticator, type SecurityConfig } from "./auth.js";
import { validatePathParams, validateRequestBody } from "./schema-validator.js";

export type RouteHandler = (
  request: Request,
  pathParams: Record<string, string>,
) => Promise<Response> | Response;

interface CompiledRoute {
  method: string;
  pattern: string;
  segments: string[];
  staticCount: number;
  handler: RouteHandler;
}

export interface ServerConfig {
  basePath?: string;
  openApiPath?: string;
  corsOrigin?: string;
  security?: SecurityConfig;
}

export interface BinaryResponsePayload {
  readonly dataBytes: Uint8Array | Buffer | string;
  readonly contentType?: string;
  readonly filename?: string;
}

function normalizeBasePath(raw?: string): string {
  if (!raw || raw.trim() === "" || raw.trim() === "/") {
    return "";
  }
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function isBinaryResponsePayload(value: unknown): value is BinaryResponsePayload {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.dataBytes instanceof Uint8Array ||
    Buffer.isBuffer(value.dataBytes) ||
    typeof value.dataBytes === "string"
  );
}

function sanitizeAttachmentFilename(raw: string): string {
  const cleaned = raw.replace(/[\r\n"\\/]+/g, "_").trim();
  return cleaned || "download.bin";
}

function inferBinaryOperationContentType(op: PathOperation): string | undefined {
  const responses = isRecord(op.rawOperation.responses) ? op.rawOperation.responses : null;
  const statusObj = responses && isRecord(responses[String(op.successStatus)])
    ? (responses[String(op.successStatus)] as Record<string, unknown>)
    : null;
  const content = statusObj && isRecord(statusObj.content) ? statusObj.content : null;
  if (!content) {
    return undefined;
  }
  const firstKey = Object.keys(content)[0];
  return firstKey || undefined;
}

export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Web-Standard Fetch-API HTTP router mounting GET /openapi.json, every
 * x-portloom path operation, and optional demo/custom routes.
 */
export class PortloomHttpServer {
  private readonly engine: Engine;
  private readonly auth: Authenticator;
  private readonly basePath: string;
  private readonly openApiPath: string;
  private readonly corsOrigin: string;
  private readonly sanitizedOpenApi: string;
  private readonly routes: CompiledRoute[] = [];

  public constructor(engine: Engine, cfg: ServerConfig = {}) {
    this.engine = engine;
    this.basePath = normalizeBasePath(cfg.basePath);
    this.openApiPath = cfg.openApiPath || "/openapi.json";
    this.corsOrigin = cfg.corsOrigin || "http://localhost:4200";
    this.auth = new Authenticator(
      cfg.security ?? { enabled: false, jwksUrl: "", hmacSecret: "" },
    );
    this.sanitizedOpenApi = sanitizedDocumentJson(engine.document);

    this.registerRoute("GET", this.openApiPath, () =>
      new Response(this.sanitizedOpenApi, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    for (const op of engine.document.pathOperations) {
      this.registerRoute(op.method, op.path, (req, params) =>
        this.handleOperation(req, params, op),
      );
    }
  }

  public get securityEnabled(): boolean {
    return this.auth.enabled;
  }

  public matchesRequest(method: string, pathname: string): boolean {
    const upper = method.toUpperCase();
    if (upper === "OPTIONS") {
      if (!this.basePath) {
        return true;
      }
      return pathname === this.basePath || pathname.startsWith(`${this.basePath}/`);
    }
    return this.matchRoute(upper, pathname) !== null;
  }

  public async authenticateScopes(
    operationId: string,
    requiredScopes: string[],
    request: Request,
  ): Promise<JsonRecord | null> {
    return this.auth.authenticateScopes(operationId, requiredScopes, request);
  }

  public registerRoute(method: string, pattern: string, handler: RouteHandler): void {
    const segments = splitPathSegments(pattern);
    const staticCount = segments.filter((s) => !(s.startsWith("{") && s.endsWith("}"))).length;
    this.routes.push({
      method: method.toUpperCase(),
      pattern,
      segments,
      staticCount,
      handler,
    });
    this.routes.sort((a, b) => {
      if (b.staticCount !== a.staticCount) return b.staticCount - a.staticCount;
      return b.segments.length - a.segments.length;
    });
  }

  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const corsHeaders = buildCorsHeaders(request, this.corsOrigin);

    if (request.method.toUpperCase() === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const match = this.matchRoute(request.method.toUpperCase(), url.pathname);
    let response: Response;
    if (!match) {
      response = createProblemResponse(createNotFoundError("Route", `${request.method} ${url.pathname}`));
    } else {
      try {
        enforceContentLengthHeader(request.headers.get("content-length"));
        response = await match.route.handler(request, match.params);
      } catch (err) {
        response = createProblemResponse(err);
      }
    }

    const merged = new Headers(response.headers);
    for (const [k, v] of Object.entries(corsHeaders)) {
      merged.set(k, v);
    }
    if (merged.has("content-disposition")) {
      merged.set("access-control-expose-headers", "ETag, Content-Disposition");
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: merged,
    });
  }

  private matchRoute(
    method: string,
    pathname: string,
  ): { route: CompiledRoute; params: Record<string, string> } | null {
    let localPath = pathname;
    if (this.basePath) {
      if (pathname === this.basePath) {
        localPath = "/";
      } else if (pathname.startsWith(`${this.basePath}/`)) {
        localPath = pathname.slice(this.basePath.length);
      } else {
        return null;
      }
    }
    const pathSegments = splitPathSegments(localPath);
    for (const route of this.routes) {
      if (route.method !== method || route.segments.length !== pathSegments.length) {
        continue;
      }
      const params: Record<string, string> = {};
      let matched = true;
      for (let i = 0; i < route.segments.length; i++) {
        const expected = route.segments[i] ?? "";
        const actual = pathSegments[i] ?? "";
        if (expected.startsWith("{") && expected.endsWith("}")) {
          params[expected.slice(1, -1)] = decodeURIComponent(actual);
        } else if (expected !== actual) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return { route, params };
      }
    }
    return null;
  }

  private async handleOperation(
    request: Request,
    pathParams: Record<string, string>,
    op: PathOperation,
  ): Promise<Response> {
    const actor = await this.auth.authenticateAndAuthorize(op, request);
    validatePathParams(op, pathParams);

    const isSearch = op.binding.flow.flow === "search";
    const key = pathParams[op.binding.keyParam] ?? "";

    let bodyAny: unknown = null;
    let inputMap: JsonRecord | null = null;
    let searchReq: SearchRequest | null = null;

    if (isSearch || op.requestSchemaRef) {
      bodyAny = await readJsonBody(request, op.operationId);
      validateRequestBody(this.engine.document, op, isSearch, bodyAny);
    }

    if (isSearch) {
      searchReq = parseSearchRequest(this.engine.document, op, new URL(request.url), bodyAny);
    } else if (isRecord(bodyAny)) {
      inputMap = bodyAny;
    }

    const res = await this.engine.executeFlow({
      ref: op.binding.flow,
      key,
      input: inputMap,
      searchReq,
      execCtx: {
        actor,
        correlationId: request.headers.get("x-correlation-id") ?? "",
        traceparent: request.headers.get("traceparent") ?? "",
        ifMatch: parseIfMatch(request.headers.get("if-match")),
        securityEnabled: this.auth.enabled,
      },
    });

    if (res.searchPage) {
      return this.buildSearchResponse(op, res.searchPage);
    }
    return this.buildFlowResponse(op, res);
  }

  private buildSearchResponse(op: PathOperation, page: SearchResponse): Response {
    const sl = this.engine.document.extension.slices.get(op.binding.flow.slice);
    if (!sl) {
      return createProblemResponse(createNotFoundError("slice", op.binding.flow.slice));
    }
    const itemSchemaRef =
      op.responseSchemaRef && !op.responseSchemaRef.endsWith("PageDto")
        ? op.responseSchemaRef
        : sl.model.fromSchema;
    const items = page.items.map((entry) => {
      if (sl.http) {
        return isRecord(entry) && "value" in entry && isRecord(entry.value)
          ? entry.value
          : entry;
      }
      return mapDomainToWire(
        this.engine.document,
        sl,
        this.engine.hooks,
        entry.value,
        itemSchemaRef,
      );
    });
    return jsonResponse(200, {
      items,
      page: page.page,
      size: page.size,
      totalElements: page.totalElements,
      totalPages: computeTotalPages(page),
      hasNext: hasNextPage(page),
    });
  }

  private buildFlowResponse(op: PathOperation, res: FlowResult): Response {
    const sl = this.engine.document.extension.slices.get(op.binding.flow.slice);
    if (!sl) {
      return createProblemResponse(createNotFoundError("slice", op.binding.flow.slice));
    }

    if (res.outOverrideValue !== undefined) {
      if (res.outOverrideValue instanceof Uint8Array || Buffer.isBuffer(res.outOverrideValue)) {
        const rawBytes = new Uint8Array(res.outOverrideValue);
        return new Response(rawBytes, {
          status: op.successStatus,
          headers: {
            "content-type": inferBinaryOperationContentType(op) ?? "application/octet-stream",
            etag: `"${res.version}"`,
          },
        });
      }
      if (isBinaryResponsePayload(res.outOverrideValue)) {
        const rawBytes =
          typeof res.outOverrideValue.dataBytes === "string"
            ? new Uint8Array(Buffer.from(res.outOverrideValue.dataBytes, "base64"))
            : new Uint8Array(res.outOverrideValue.dataBytes);
        const headers: Record<string, string> = {
          "content-type":
            res.outOverrideValue.contentType ??
            inferBinaryOperationContentType(op) ??
            "application/octet-stream",
          etag: `"${res.version}"`,
        };
        if (res.outOverrideValue.filename) {
          headers["content-disposition"] =
            `attachment; filename="${sanitizeAttachmentFilename(res.outOverrideValue.filename)}"`;
        }
        return new Response(rawBytes, {
          status: op.successStatus,
          headers,
        });
      }
      return jsonResponse(op.successStatus, res.outOverrideValue, { etag: `"${res.version}"` });
    }

    const body = sl.http
      ? res.value
      : mapDomainToWire(
          this.engine.document,
          sl,
          this.engine.hooks,
          res.value,
          op.responseSchemaRef,
        );
    if (op.binding.includeAllowedFlows && body) {
      body._allowedFlows = this.engine.allowedHttpOperationIds(sl.name, res.allowedFlows);
      body._blockedFlows = this.engine.blockedHttpOperationIds(sl.name, res.blockedFlows);
      body.allowedTransitions = res.allowedFlows;
    }
    return jsonResponse(op.successStatus, body, { etag: `"${res.version}"` });
  }
}

export interface BoundNodeServer {
  readonly server: Server;
  readonly baseUrl: string;
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Bridges a Web-Standard fetch handler onto Node.js `node:http` Server.
 */
export async function listenFetchServer(
  fetchHandler: (req: Request) => Promise<Response>,
  host: string,
  port: number,
): Promise<BoundNodeServer> {
  const server = createServer((nodeReq: IncomingMessage, nodeRes: ServerResponse) => {
    void dispatchNodeRequest(fetchHandler, nodeReq, nodeRes);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const displayHost = addr.address === "::" || addr.address === "0.0.0.0" ? "127.0.0.1" : addr.address;
  return {
    server,
    host: displayHost,
    port: addr.port,
    baseUrl: `http://${displayHost}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export interface DispatchNodeRequestOptions {
  readonly maxBodyBytes?: number;
}

export async function dispatchNodeRequest(
  fetchHandler: (req: Request) => Promise<Response>,
  nodeReq: IncomingMessage,
  nodeRes: ServerResponse,
  options?: DispatchNodeRequestOptions,
): Promise<void> {
  const maxBodyBytes = options?.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES;
  try {
    const method = (nodeReq.method ?? "GET").toUpperCase();
    const hostHeader = nodeReq.headers.host ?? "127.0.0.1";
    const fullUrl = `http://${hostHeader}${nodeReq.url ?? "/"}`;

    const headers = new Headers();
    for (const [k, v] of Object.entries(nodeReq.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }

    const init: RequestInit = { method, headers };
    if (method !== "GET" && method !== "HEAD") {
      const contentLengthLimitExceeded = checkContentLengthExceeds(
        headers.get("content-length"),
        maxBodyBytes,
      );
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let exceededBodyCap = contentLengthLimitExceeded;
      for await (const chunk of nodeReq) {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        totalBytes += buf.length;
        if (totalBytes > MAX_REQUEST_BODY_BYTES) {
          throw createPayloadTooLargeError(maxBodyBytes);
        }
        if (totalBytes > maxBodyBytes) {
          exceededBodyCap = true;
        } else if (!exceededBodyCap) {
          chunks.push(buf);
        }
      }
      if (exceededBodyCap) {
        throw createPayloadTooLargeError(maxBodyBytes);
      }
      if (chunks.length > 0) {
        init.body = Buffer.concat(chunks);
      }
    }

    const response = await fetchHandler(new Request(fullUrl, init));
    nodeRes.statusCode = response.status;
    response.headers.forEach((val, key) => {
      nodeRes.setHeader(key, val);
    });
    const bodyBytes = Buffer.from(await response.arrayBuffer());
    nodeRes.end(bodyBytes);
  } catch (err) {
    const problem = createProblemResponse(err);
    nodeRes.statusCode = problem.status;
    nodeRes.setHeader("content-type", "application/problem+json");
    nodeRes.end(await problem.text());
  }
}

function parseSearchRequest(
  doc: SpecDocument,
  op: PathOperation,
  url: URL,
  body: unknown,
): SearchRequest {
  const q = url.searchParams;
  let page = parseOptionalInt(q.get("page")) ?? 0;
  let size = parseOptionalInt(q.get("size")) ?? 20;
  let sortField = q.get("sortField") ?? "";
  let sortDir = q.get("sortDirection") ?? "";

  let rawFilters: Record<string, unknown> = {};
  if (isRecord(body)) {
    if (isRecord(body.filters)) {
      rawFilters = body.filters;
      if (typeof body.page === "number" && Number.isFinite(body.page)) page = Math.trunc(body.page);
      if (typeof body.size === "number" && Number.isFinite(body.size)) size = Math.trunc(body.size);
      if (typeof body.sortField === "string" && body.sortField) sortField = body.sortField;
      if (typeof body.sortDirection === "string" && body.sortDirection) sortDir = body.sortDirection;
    } else {
      rawFilters = body;
    }
  }

  let filterSchemas = op.searchFilterSchemas;
  if (filterSchemas.size === 0 && op.requestSchemaRef) {
    const reqSchema = resolveSchemaRef(doc, op.requestSchemaRef);
    if (reqSchema) {
      filterSchemas = reqSchema.properties;
    }
  }

  const filters: FilterComparison[] = [];
  for (const [key, val] of Object.entries(rawFilters)) {
    if (val === null || val === undefined) continue;
    const ps = filterSchemas.get(key);
    if (!ps) {
      throw createFieldValidationError(
        op.binding.flow.slice,
        key,
        "is not an allowed search filter",
      );
    }
    const targetField = ps.filter?.field || key;
    const filterOp = (ps.filter?.op || "eq") as FilterOp;
    filters.push({ field: targetField, op: filterOp, value: val });
  }

  if (page < 0) page = 0;
  if (size < 1) size = 1;
  const maxPageSize = op.binding.maxPageSize > 0 ? op.binding.maxPageSize : 100;
  if (size > maxPageSize) size = maxPageSize;

  const sort: SortCriteria[] = [];
  if (sortField.trim()) {
    sort.push({
      field: sortField,
      direction: sortDir.toUpperCase() === "DESC" ? "DESC" : "ASC",
    });
  } else if (op.binding.defaultSort?.field) {
    sort.push({
      field: op.binding.defaultSort.field,
      direction: op.binding.defaultSort.direction,
    });
  }

  return { filters, page, size, sort };
}

function checkContentLengthExceeds(rawHeader: string | null, limitBytes: number): boolean {
  if (rawHeader === null || rawHeader.trim() === "") return false;
  const trimmed = rawHeader.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw createFieldValidationError("request", "Content-Length", "must be a valid non-negative integer");
  }
  const len = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(len) || len < 0) {
    throw createFieldValidationError("request", "Content-Length", "must be a valid non-negative integer");
  }
  if (len > MAX_REQUEST_BODY_BYTES) {
    throw createPayloadTooLargeError(limitBytes);
  }
  return len > limitBytes;
}

function enforceContentLengthHeader(rawHeader: string | null): void {
  if (checkContentLengthExceeds(rawHeader, MAX_REQUEST_BODY_BYTES)) {
    throw createPayloadTooLargeError(MAX_REQUEST_BODY_BYTES);
  }
}

async function readJsonBody(request: Request, operationId: string): Promise<unknown> {
  const bytes = Buffer.from(await request.arrayBuffer());
  if (bytes.byteLength > MAX_REQUEST_BODY_BYTES) {
    throw createPayloadTooLargeError(MAX_REQUEST_BODY_BYTES);
  }
  const text = bytes.toString("utf8");
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw createFieldValidationError(operationId, "payload", msg);
  }
}

function parseIfMatch(header: string | null): number | null {
  if (!header || !header.trim()) return null;
  const cleaned = header.replaceAll("W/", "").replaceAll('"', "").trim();
  if (!/^-?\d+$/.test(cleaned)) return null;
  return Number.parseInt(cleaned, 10);
}

function parseOptionalInt(raw: string | null): number | null {
  if (!raw || !/^-?\d+$/.test(raw.trim())) return null;
  return Number.parseInt(raw.trim(), 10);
}

function splitPathSegments(pathname: string): string[] {
  return pathname.split("/").filter(Boolean);
}

function buildCorsHeaders(request: Request, corsOrigin: string): Record<string, string> {
  if (corsOrigin === "none" || corsOrigin === "same-origin") {
    return {};
  }
  const origin = request.headers.get("origin") ?? "";
  let allowOrigin = "";
  if (corsOrigin === "*") {
    allowOrigin = origin || "*";
  } else if (!origin || origin === corsOrigin) {
    allowOrigin = corsOrigin;
  } else if (
    origin === "http://localhost:4200" ||
    origin === "http://localhost:4201" ||
    origin === "http://localhost:4202"
  ) {
    allowOrigin = origin;
  }
  const reqHeaders =
    request.headers.get("access-control-request-headers") ??
    "Content-Type, Authorization, If-Match, X-Correlation-Id";
  const out: Record<string, string> = {
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": reqHeaders,
    "access-control-expose-headers": "ETag",
  };
  if (allowOrigin) {
    out["access-control-allow-origin"] = allowOrigin;
    if (allowOrigin !== "*") {
      out.vary = "Origin";
    }
  }
  return out;
}

export function jsonResponse(
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json",
      ...extraHeaders,
    },
  });
}
