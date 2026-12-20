import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { executeSearch } from './core/filter-engine.js';
import { fieldErrorsToRecord, validateForm } from './core/json-schema-validator.js';
import { resolveOperationMap } from './core/schema-utils.js';
import type { ResolvedOperation, SearchRequest, SortDirection } from './core/types.js';
import type { LoadedUiE2eContext, OperationExchange } from './e2e-loader.js';

interface RouteEntry {
  operation: ResolvedOperation;
  regex: RegExp;
  paramNames: string[];
}

function compileOpenApiRoutes(ctx: LoadedUiE2eContext): RouteEntry[] {
  const opMap = resolveOperationMap(ctx.openApi);
  const routes: RouteEntry[] = [];
  for (const operation of opMap.values()) {
    const paramNames: string[] = [];
    const pattern =
      '^' +
      operation.path.replace(/\{([^/]+)\}/g, (_m, name: string) => {
        paramNames.push(name);
        return '([^/]+)';
      }) +
      '$';
    routes.push({ operation, regex: new RegExp(pattern), paramNames });
  }
  routes.sort((a, b) => b.regex.source.length - a.regex.source.length);
  return routes;
}

function parseIfMatchVersion(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/^W\//, '').replace(/"/g, '').trim();
  const num = Number(cleaned);
  return Number.isInteger(num) ? num : undefined;
}

/**
 * Hermetic HTTP OpenAPI Witness Contract Simulator driven strictly by `openapi.yaml`
 * and `witnesses.operations` from an unchanged `ui-e2e.portloom.yaml`.
 */
export class OpenApiContractSimulator {
  private readonly ctx: LoadedUiE2eContext;
  private readonly routes: RouteEntry[];
  private server: Server | undefined;
  private variantOverrides: Record<string, string> = {};
  private activeCaseHint: Record<string, string> = {};
  private entityStore = new Map<string, Map<string, { data: Record<string, unknown>; version: number }>>();
  private observedRequests: Array<{ method: string; path: string; operationId: string; authorization?: string; ifMatch?: string }> = [];

  constructor(ctx: LoadedUiE2eContext) {
    this.ctx = ctx;
    this.routes = compileOpenApiRoutes(ctx);
    this.reset();
  }

  reset(variantOverrides: Record<string, string> = {}): void {
    this.variantOverrides = { ...variantOverrides };
    this.activeCaseHint = {};
    this.entityStore.clear();
    this.observedRequests = [];

    const ops = this.ctx.manifest.witnesses?.operations ?? {};
    const opMap = resolveOperationMap(this.ctx.openApi);
    for (const [opId, wit] of Object.entries(ops)) {
      const op = opMap.get(opId);
      const schemaKey = op?.responseItemSchemaName ?? op?.responseSchemaName;
      if (!schemaKey) continue;
      const resp = wit.response as Record<string, unknown> | undefined;
      if (resp && Array.isArray(resp.items)) {
        let bucket = this.entityStore.get(schemaKey);
        if (!bucket) {
          bucket = new Map();
          this.entityStore.set(schemaKey, bucket);
        }
        for (const rawItem of resp.items) {
          if (rawItem && typeof rawItem === 'object' && 'id' in rawItem) {
            const rec = structuredClone(rawItem as Record<string, unknown>);
            bucket.set(String(rec.id), { data: rec, version: 1 });
          }
        }
      }
    }
  }

  getObservedRequests() {
    return [...this.observedRequests];
  }

  setVariant(operationId: string, variantName: string): void {
    this.variantOverrides[operationId] = variantName;
  }

  hintNextCase(operationId: string, caseName: string | undefined): void {
    if (caseName) {
      this.activeCaseHint[operationId] = caseName;
    } else {
      delete this.activeCaseHint[operationId];
    }
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl();
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolveReady) => {
      this.server!.listen(0, '127.0.0.1', () => resolveReady());
    });
    return this.baseUrl();
  }

  baseUrl(): string {
    if (!this.server) throw new Error('OpenApiContractSimulator is not started.');
    const addr = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    await new Promise<void>((res) => srv.close(() => res()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    let matched: { entry: RouteEntry; pathParams: Record<string, string> } | undefined;

    for (const entry of this.routes) {
      if (entry.operation.method !== method) continue;
      const m = entry.regex.exec(parsedUrl.pathname);
      if (m) {
        const pathParams: Record<string, string> = {};
        entry.paramNames.forEach((pName, idx) => {
          pathParams[pName] = decodeURIComponent(m[idx + 1] ?? '');
        });
        matched = { entry, pathParams };
        break;
      }
    }

    if (!matched) {
      this.sendJson(res, 404, 'application/problem+json', {
        type: 'https://portloom.dev/problems/not-found',
        title: 'Route Not Found',
        status: 404,
        detail: `No OpenAPI operation matches ${method} ${parsedUrl.pathname}`,
      });
      return;
    }

    const op = matched.entry.operation;
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const ifMatchHeader = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : undefined;
    this.observedRequests.push({
      method,
      path: parsedUrl.pathname,
      operationId: op.operationId,
      authorization: authHeader,
      ifMatch: ifMatchHeader,
    });

    const rawBody = await this.readBody(req);
    let jsonBody: unknown = undefined;
    if (rawBody.length > 0) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        this.sendJson(res, 400, 'application/problem+json', {
          type: 'https://portloom.dev/problems/domain-validation-failed',
          title: 'Malformed JSON',
          status: 400,
          errorCode: 'DOMAIN_VALIDATION_FAILED',
          detail: 'Request body is not valid JSON',
        });
        return;
      }
    }

    const isSearchEnvelope =
      op.responseIsPaginated &&
      typeof jsonBody === 'object' &&
      jsonBody !== null &&
      ('filters' in jsonBody || 'page' in jsonBody || 'size' in jsonBody);

    if (op.requestSchema && jsonBody !== undefined && !isSearchEnvelope) {
      const check = validateForm(jsonBody, op.requestSchema, this.ctx.openApi);
      if (!check.valid) {
        this.sendJson(res, 400, 'application/problem+json', {
          type: 'https://portloom.dev/problems/domain-validation-failed',
          title: 'Domain Validation Failed',
          status: 400,
          errorCode: 'DOMAIN_VALIDATION_FAILED',
          detail: check.errors.map((e) => `${e.field}: ${e.message}`).join('; '),
          fieldErrors: fieldErrorsToRecord(check.errors),
        });
        return;
      }
    }

    const exchange = this.selectExchange(op.operationId, jsonBody);
    const schemaKey = op.responseItemSchemaName ?? op.responseSchemaName;

    if (op.responseIsPaginated && schemaKey && this.entityStore.has(schemaKey)) {
      const records = [...this.entityStore.get(schemaKey)!.values()].map((e) => e.data);
      const searchReq = this.buildSearchRequest(parsedUrl, jsonBody, op);
      const pageResult = executeSearch(records, searchReq, op.requestSchema);
      this.sendJson(res, exchange?.status ?? op.successStatus, 'application/json', pageResult);
      return;
    }

    if (op.method === 'GET' && matched.pathParams.id && schemaKey && this.entityStore.has(schemaKey)) {
      const found = this.entityStore.get(schemaKey)!.get(matched.pathParams.id);
      if (found) {
        this.sendJson(
          res,
          op.successStatus,
          'application/json',
          found.data,
          `"${found.version}"`,
        );
        return;
      }
    }

    if (!exchange) {
      this.sendJson(res, 501, 'application/problem+json', {
        type: 'https://portloom.dev/problems/not-implemented',
        title: 'Missing Operation Witness',
        status: 501,
        detail: `No witness configured for operationId '${op.operationId}'`,
      });
      return;
    }

    const responseData = structuredClone(exchange.response ?? {});
    let nextEtag = '"1"';
    if (
      schemaKey &&
      this.entityStore.has(schemaKey) &&
      responseData &&
      typeof responseData === 'object' &&
      !Array.isArray(responseData)
    ) {
      const rec = responseData as Record<string, unknown>;
      const targetId = matched.pathParams.id ?? (rec.id ? String(rec.id) : undefined);
      if (targetId) {
        const bucket = this.entityStore.get(schemaKey)!;
        const existing = bucket.get(targetId);
        const expectedVersion = parseIfMatchVersion(ifMatchHeader);
        if (existing && expectedVersion !== undefined && expectedVersion !== existing.version) {
          this.sendJson(res, 409, 'application/problem+json', {
            type: 'https://portloom.dev/problems/optimistic-lock-conflict',
            title: 'Optimistic Lock Conflict',
            status: 409,
            errorCode: 'OPTIMISTIC_LOCK_CONFLICT',
            detail: `Expected version ${expectedVersion}, actual ${existing.version}.`,
          });
          return;
        }
        const nextVersion = existing ? existing.version + 1 : 1;
        rec.id = targetId;
        bucket.set(targetId, { data: rec, version: nextVersion });
        nextEtag = `"${nextVersion}"`;
      }
    }

    this.sendJson(
      res,
      exchange.status ?? op.successStatus,
      'application/json',
      responseData,
      nextEtag,
    );
  }

  private selectExchange(operationId: string, requestBody: unknown): OperationExchange | undefined {
    const wit = this.ctx.manifest.witnesses?.operations?.[operationId];
    if (!wit) return undefined;

    if (wit.variants) {
      const chosen = this.variantOverrides[operationId] ?? Object.keys(wit.variants)[0];
      return chosen ? wit.variants[chosen] : undefined;
    }

    if (wit.cases) {
      const hinted = this.activeCaseHint[operationId];
      if (hinted && wit.cases[hinted]) {
        delete this.activeCaseHint[operationId];
        return wit.cases[hinted];
      }
      if (requestBody && typeof requestBody === 'object') {
        const reqObj = requestBody as Record<string, unknown>;
        for (const branch of Object.values(wit.cases)) {
          if (branch.input && typeof branch.input === 'object') {
            const branchIn = branch.input as Record<string, unknown>;
            const allMatch = Object.entries(branchIn).every(([k, v]) => reqObj[k] === v);
            if (allMatch) return branch;
          }
        }
      }
      const firstKey = Object.keys(wit.cases)[0];
      return firstKey ? wit.cases[firstKey] : undefined;
    }

    return wit;
  }

  private buildSearchRequest(url: URL, body: unknown, op: ResolvedOperation): SearchRequest {
    const qPage = url.searchParams.has('page') ? Number(url.searchParams.get('page')) : undefined;
    const qSize = url.searchParams.has('size') ? Number(url.searchParams.get('size')) : undefined;
    const qSortField = url.searchParams.get('sortField') ?? undefined;
    const qSortDir = url.searchParams.get('sortDirection')?.toUpperCase() as
      | SortDirection
      | undefined;

    const rawObj = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    if ('filters' in rawObj && typeof rawObj.filters === 'object' && rawObj.filters !== null) {
      return {
        filters: rawObj.filters as Record<string, unknown>,
        pagination: {
          page: typeof rawObj.page === 'number' ? rawObj.page : (qPage ?? 0),
          size: typeof rawObj.size === 'number' ? rawObj.size : (qSize ?? 20),
        },
        sort: qSortField
          ? [{ field: qSortField, direction: qSortDir ?? 'ASC' }]
          : op.portloom?.defaultSort
            ? [
                {
                  field: op.portloom.defaultSort.field,
                  direction: op.portloom.defaultSort.direction ?? 'ASC',
                },
              ]
            : [],
      };
    }
    return {
      filters: rawObj,
      pagination: { page: qPage ?? 0, size: qSize ?? 20 },
      sort: qSortField
        ? [{ field: qSortField, direction: qSortDir ?? 'ASC' }]
        : op.portloom?.defaultSort
          ? [
              {
                field: op.portloom.defaultSort.field,
                direction: op.portloom.defaultSort.direction ?? 'ASC',
              },
            ]
          : [],
    };
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
      req.on('error', rejectBody);
    });
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    contentType: string,
    payload: unknown,
    etag?: string,
  ): void {
    const body = JSON.stringify(payload ?? {});
    res.setHeader('Content-Type', contentType);
    if (etag) res.setHeader('ETag', etag);
    res.writeHead(status);
    res.end(body);
  }
}
