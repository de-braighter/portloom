import { resolveEffectiveFieldHint } from './json-schema-validator.js';
import { interpolateTemplate, resolveOperationMap } from './schema-utils.js';
import type {
  CompiledUiManifest,
  FieldHint,
  InvalidationCallback,
  LiveSubscription,
  OpenApiDocument,
  OperationInvokeRequest,
  OperationResult,
  ResolvedOperation,
  SearchRequest,
  SearchResponse,
  SessionActor,
  SessionState,
  TransportAdapter,
  UiPortloomManifest,
} from './types.js';
import { desugarManifest } from './workspace-desugarer.js';

export type SessionListener = (session: SessionState) => void;

export interface PortloomClientOptions {
  manifest: UiPortloomManifest | CompiledUiManifest;
  openApi: OpenApiDocument;
  transport: TransportAdapter;
  initialSession?: SessionState;
}

function isCompiled(
  manifest: UiPortloomManifest | CompiledUiManifest,
): manifest is CompiledUiManifest {
  return 'workspaceMetaByPage' in manifest;
}

export class PortloomClient {
  readonly manifest: CompiledUiManifest;
  readonly openApi: OpenApiDocument;
  readonly operations: Map<string, ResolvedOperation>;
  private transport: TransportAdapter;
  private session: SessionState;
  private readonly sessionListeners = new Set<SessionListener>();
  private readonly etagCache = new Map<string, string>();

  constructor(options: PortloomClientOptions) {
    this.manifest = isCompiled(options.manifest)
      ? options.manifest
      : desugarManifest(options.manifest);
    this.openApi = options.openApi;
    this.operations = resolveOperationMap(options.openApi);
    this.transport = options.transport;
    this.session = options.initialSession ?? {
      authenticated: false,
      scopes: [],
    };
  }

  getTransportKind(): string {
    return this.transport.kind;
  }

  setTransport(transport: TransportAdapter): void {
    this.transport = transport;
  }

  getOperation(operationId: string): ResolvedOperation {
    const op = this.operations.get(operationId);
    if (!op) {
      throw new Error(`Unknown OpenAPI operationId: '${operationId}'.`);
    }
    return op;
  }

  getSession(): SessionState {
    return this.session;
  }

  onSessionChange(listener: SessionListener): () => void {
    this.sessionListeners.add(listener);
    return () => {
      this.sessionListeners.delete(listener);
    };
  }

  establishSession(payload: unknown): SessionState {
    const record =
      typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
    const actor = (record.actor as SessionActor | undefined) ?? undefined;
    const token = typeof record.token === 'string' ? record.token : this.session.token;
    const scopes = Array.isArray(record.scopes)
      ? (record.scopes as string[])
      : Array.isArray(actor?.scopes)
        ? actor.scopes
        : [];
    this.session = {
      authenticated: true,
      token,
      actor,
      scopes,
    };
    this.notifySession();
    return this.session;
  }

  clearSession(): SessionState {
    this.session = { authenticated: false, scopes: [] };
    this.etagCache.clear();
    this.notifySession();
    return this.session;
  }

  hasScope(scope: string): boolean {
    return this.session.scopes.includes(scope) || this.session.scopes.includes('*');
  }

  getCachedEtag(resourceKey: string): string | undefined {
    return this.etagCache.get(resourceKey);
  }

  private buildResourceKey(op: ResolvedOperation, pathParams?: Record<string, string>): string | undefined {
    const keyParam = op.pathParams[0];
    if (!keyParam || !pathParams?.[keyParam]) {
      return undefined;
    }
    const baseName = op.responseSchemaName ?? op.operationId;
    return `${baseName}:${pathParams[keyParam]}`;
  }

  async invoke<T = unknown>(
    operationId: string,
    request: Omit<OperationInvokeRequest, 'operationId'> = {},
  ): Promise<OperationResult<T>> {
    const op = this.getOperation(operationId);
    const resourceKey = this.buildResourceKey(op, request.pathParams);
    const cachedEtag =
      op.method !== 'GET' && !request.ifMatch && resourceKey
        ? this.etagCache.get(resourceKey)
        : undefined;

    const result = await this.transport.execute<T>(
      op,
      {
        operationId,
        pathParams: request.pathParams,
        queryParams: request.queryParams,
        body: request.body,
        ifMatch: request.ifMatch ?? cachedEtag,
        headers: request.headers,
      },
      this.session,
    );

    if (result.etag && resourceKey) {
      this.etagCache.set(resourceKey, result.etag);
    }
    return result;
  }

  async read<T = Record<string, unknown>>(
    operationId: string,
    id: string,
  ): Promise<OperationResult<T>> {
    const op = this.getOperation(operationId);
    const keyParam = op.pathParams[0] ?? 'id';
    return this.invoke<T>(operationId, { pathParams: { [keyParam]: id } });
  }

  async search<T = Record<string, unknown>>(
    operationId: string,
    request: SearchRequest = {},
  ): Promise<SearchResponse<T>> {
    const body = {
      filters: request.filters ?? {},
      page: request.pagination?.page ?? 0,
      size: request.pagination?.size ?? 20,
      ...(request.sort && request.sort.length > 0
        ? { sortField: request.sort[0]!.field, sortDirection: request.sort[0]!.direction }
        : {}),
    };
    const result = await this.invoke<SearchResponse<T> | T[]>(operationId, { body });
    if (Array.isArray(result.data)) {
      return {
        items: result.data,
        page: 0,
        size: Math.max(1, result.data.length),
        totalElements: result.data.length,
        totalPages: result.data.length === 0 ? 0 : 1,
        hasNext: false,
      };
    }
    return result.data;
  }

  subscribeLive(topics: string[], onInvalidate: InvalidationCallback): LiveSubscription {
    if (!this.transport.subscribe) {
      return { unsubscribe: () => undefined };
    }
    return this.transport.subscribe(topics, onInvalidate);
  }

  formatLabel(schemaName: string, record: unknown): string {
    const template = this.manifest.schemas[schemaName]?.labelTemplate;
    if (template) {
      const rendered = interpolateTemplate(template, record).trim();
      if (rendered.length > 0) {
        return rendered;
      }
    }
    if (typeof record === 'object' && record !== null) {
      const obj = record as Record<string, unknown>;
      return String(obj.name ?? obj.title ?? obj.id ?? '');
    }
    return String(record ?? '');
  }

  resolveFieldHint(
    schemaName: string | undefined,
    fieldName: string,
    blockOverrides?: Record<string, FieldHint>,
  ): FieldHint {
    return resolveEffectiveFieldHint(this.manifest, schemaName, fieldName, blockOverrides);
  }

  private notifySession(): void {
    for (const listener of this.sessionListeners) {
      listener(this.session);
    }
  }
}
