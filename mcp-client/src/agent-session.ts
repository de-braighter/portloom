import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import {
  DEFAULT_ORDERS_CATALOG,
  createTranslator,
  type I18nTranslator,
  type MessageCatalog,
} from './core/i18n.js';
import {
  fieldErrorsToRecord,
  inferWidgetForSchema,
  resolveEffectiveFieldHint,
  validateForm,
} from './core/json-schema-validator.js';
import { loadAndValidateManifest } from './core/parser-validator.js';
import { PortloomProblemError } from './core/problem-detail.js';
import {
  evaluateConditionRule,
  getPathValue,
  inlineJsonSchemaRefs,
  interpolateTemplate,
  isSafeInternalRoute,
  matchRoutePattern,
  resolveOperationMap,
  resolveSchema,
} from './core/schema-utils.js';
import { HttpTransportAdapter } from './core/transports/http-transport.js';
import { createOrdersTwinAdapter } from './core/transports/memory-twin.js';
import type {
  ActionBinding,
  Block,
  CompiledUiManifest,
  FieldHint,
  FieldValidationError,
  FieldWidget,
  FlowUxHint,
  OpenApiDocument,
  PageDefinition,
  Reaction,
  ResolvedOperation,
  SemanticTone,
  SessionActor,
  SessionState,
  TransportAdapter,
  UiPortloomManifest,
} from './core/types.js';
import {
  DEFAULT_CUSTOM_BLOCK_DESCRIPTORS,
  type CustomBlockDescriptorFn,
  type SemanticAriaNode,
} from './custom-blocks.js';

export interface ToastEntry {
  key?: string;
  tone: SemanticTone;
  message: string;
}

export interface SnapshotFieldDescriptor {
  field: string;
  label: string;
  placeholder?: string;
  help?: string;
  widget: FieldWidget;
  hidden: boolean;
  readOnly: boolean;
  required: boolean;
  type?: string | string[];
  format?: string;
  enum?: string[];
  tones?: Record<string, SemanticTone>;
  lookup?: { schema: string; searchOperationId: string };
  columns?: string[];
}

export interface SnapshotSection {
  title?: string;
  columns?: number;
  fields: Array<{
    field: string;
    label: string;
    value: unknown;
    displayValue?: string;
    widget: FieldWidget;
    tone?: SemanticTone;
  }>;
}

export interface SnapshotCustomAction {
  actionKey: string;
  operationId: string;
  label: string;
  tone?: SemanticTone;
  shortcut?: string;
  confirmRequired: boolean;
  confirmMessage?: string;
  inputSchema?: Record<string, unknown>;
}

export interface SnapshotBlock {
  index: number;
  slot?: string;
  kind: Block['kind'];
  variant?: string;
  title?: string;
  subtitle?: string;
  tone?: SemanticTone;
  text?: string;
  markdown?: string;
  markdownRef?: string;
  links?: Array<{ label: string; to?: string; externalHref?: string; openDialog?: string }>;
  operationId?: string;
  schema?: string;
  columns?: string[];
  quickFilters?: string[];
  activeFilters?: Record<string, unknown>;
  items?: Array<Record<string, unknown>>;
  totalElements?: number;
  selectedId?: string;
  detail?: {
    record: Record<string, unknown>;
    label: string;
    sections: SnapshotSection[];
  };
  fields?: SnapshotFieldDescriptor[];
  inputSchema?: Record<string, unknown>;
  submitLabel?: string;
  confirmRequired?: boolean;
  confirmMessage?: string;
  allowedFlows?: string[];
  blockedFlows?: Record<string, string>;
  customHook?: string;
  customSummary?: string;
  ariaNodes?: SemanticAriaNode[];
  actions?: SnapshotCustomAction[];
}

export interface SnapshotFlowDescriptor {
  operationId: string;
  label: string;
  tone?: SemanticTone;
  shortcut?: string;
  confirmRequired: boolean;
  confirmMessage?: string;
  source: 'flow-bar' | 'act-block' | 'custom-action';
  actionKey?: string;
  customHook?: string;
  inputSchema?: Record<string, unknown>;
}

export interface SnapshotBlockedFlow {
  operationId: string;
  blockedReason: string;
  label: string;
  source: 'flow-bar' | 'scope';
}

export interface BadgeSnapshot {
  field: string;
  value: string;
  tone?: SemanticTone;
}

export interface PageSnapshot {
  pageKey: string;
  route: string;
  requestedRoute: string;
  redirectedFrom?: string;
  redirectReason?: string;
  returnUrl?: string;
  pageTitle: string;
  pageState?: string;
  locale: string;
  session: {
    authenticated: boolean;
    actor?: SessionActor;
    scopes: string[];
  };
  navigation: Array<{ label: string; to?: string; icon?: string }>;
  hiddenNavigation: string[];
  toasts: ToastEntry[];
  data: Record<string, unknown>;
  badges: BadgeSnapshot[];
  blocks: SnapshotBlock[];
  flowBar: {
    allowedFlows: string[];
    blockedFlows: Record<string, string>;
  };
  allowedFlows: SnapshotFlowDescriptor[];
  blockedFlows: Record<string, SnapshotBlockedFlow>;
  quickFilterState: Record<string, Record<string, unknown>>;
  selectedItemId?: string;
  etag?: string;
  warnings: string[];
}

export interface ActResult {
  ok: boolean;
  operationId: string;
  actionKey?: string;
  status?: number;
  etag?: string;
  data?: unknown;
  errorCode?: string;
  message?: string;
  blockedReason?: string;
  confirmationRequired?: boolean;
  confirmationDismissed?: boolean;
  confirmKey?: string;
  confirmMessage?: string;
  fieldErrors?: Record<string, string[]>;
  validationErrors?: FieldValidationError[];
  problem?: Record<string, unknown>;
  reactionApplied?: string[];
  snapshot: PageSnapshot;
}

export interface PortloomAgentSessionOptions {
  manifest: CompiledUiManifest;
  rawManifest: UiPortloomManifest;
  openApi: OpenApiDocument;
  transport: TransportAdapter;
  baseDir?: string;
  locale?: string;
  i18nCatalog?: MessageCatalog;
  initialSession?: SessionState;
  customBlockDescriptors?: Record<string, CustomBlockDescriptorFn>;
}

interface MatchedRoute {
  pageKey: string;
  page: PageDefinition;
  params: Record<string, string>;
}

interface ResolvedOperationContext {
  operationId: string;
  source: 'flow-bar' | 'act-block' | 'custom-action';
  block: Block;
  actionKey?: string;
  actionBinding?: ActionBinding;
  flowUx?: FlowUxHint;
  blockedReason?: string;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function loadPortloomContractsFromFiles(
  uiManifestPath: string,
  openApiPath?: string,
): {
  rawManifest: UiPortloomManifest;
  manifest: CompiledUiManifest;
  openApi: OpenApiDocument;
  baseDir: string;
} {
  const absUi = resolve(uiManifestPath);
  const uiYaml = readFileSync(absUi, 'utf8');
  const baseDir = dirname(absUi);
  const prelim = loadAndValidateManifest(
    uiYaml,
    openApiPath ? readFileSync(resolve(openApiPath), 'utf8') : readOpenApiFromManifest(uiYaml, baseDir),
  );
  if (!prelim.valid || !prelim.compiled) {
    const msgs = prelim.diagnostics.map((d) => `[${d.code}] ${d.path}: ${d.message}`).join('\n');
    throw new Error(`Portloom contract validation failed:\n${msgs}`);
  }
  return {
    rawManifest: prelim.manifest,
    manifest: prelim.compiled,
    openApi: prelim.openApi,
    baseDir,
  };
}

function readOpenApiFromManifest(uiYaml: string, baseDir: string): string {
  const match = /^\s*contract\s*:\s*(.+)\s*$/m.exec(uiYaml);
  if (!match?.[1]) {
    throw new Error('ui.portloom.yaml must declare a contract path.');
  }
  const rel = match[1].trim().replace(/^['"]|['"]$/g, '');
  return readFileSync(resolve(baseDir, rel), 'utf8');
}

export function createSessionFromFiles(options: {
  uiPath: string;
  openApiPath?: string;
  apiBaseUrl?: string;
  locale?: string;
  i18nCatalog?: MessageCatalog;
  initialSession?: SessionState;
  maintenanceActive?: boolean;
}): PortloomAgentSession {
  const loaded = loadPortloomContractsFromFiles(options.uiPath, options.openApiPath);
  const transport: TransportAdapter = options.apiBaseUrl
    ? new HttpTransportAdapter({ baseUrl: options.apiBaseUrl })
    : createOrdersTwinAdapter(loaded.openApi, { maintenanceActive: options.maintenanceActive });
  return new PortloomAgentSession({
    manifest: loaded.manifest,
    rawManifest: loaded.rawManifest,
    openApi: loaded.openApi,
    transport,
    baseDir: loaded.baseDir,
    locale: options.locale,
    i18nCatalog: options.i18nCatalog ?? DEFAULT_ORDERS_CATALOG,
    initialSession: options.initialSession,
  });
}

export class PortloomAgentSession {
  readonly manifest: CompiledUiManifest;
  readonly rawManifest: UiPortloomManifest;
  readonly openApi: OpenApiDocument;
  readonly operations: Map<string, ResolvedOperation>;
  readonly baseDir?: string;

  private readonly transport: TransportAdapter;
  private readonly i18nCatalog: MessageCatalog;
  private readonly customDescriptors: Record<string, CustomBlockDescriptorFn>;

  private locale: string;
  private translator: I18nTranslator;
  private session: SessionState;
  private etagCache = new Map<string, string>();
  private lookupLabelCache = new Map<string, Map<string, string>>();
  private markdownCache = new Map<string, string>();

  private currentPageKey = '';
  private currentRoute = '';
  private requestedRoute = '';
  private redirectedFrom?: string;
  private redirectReason?: string;
  private routeParams: Record<string, string> = {};
  private returnUrl?: string;
  private pageState?: string;
  private dialogOpen?: string;
  private loadedSlots: Record<string, unknown> = {};
  private blockItems = new Map<number, { items: Array<Record<string, unknown>>; totalElements: number }>();
  private quickFiltersByBlock = new Map<number, Record<string, unknown>>();
  private selectedItemId?: string;
  private toasts: ToastEntry[] = [];
  private warnings: string[] = [];
  private lastSnapshot?: PageSnapshot;

  constructor(options: PortloomAgentSessionOptions) {
    this.manifest = options.manifest;
    this.rawManifest = options.rawManifest;
    this.openApi = options.openApi;
    this.operations = resolveOperationMap(options.openApi);
    this.transport = options.transport;
    this.baseDir = options.baseDir;
    this.locale = options.locale ?? 'en';
    this.i18nCatalog = options.i18nCatalog ?? DEFAULT_ORDERS_CATALOG;
    this.translator = createTranslator(this.i18nCatalog, this.locale);
    this.customDescriptors = {
      ...DEFAULT_CUSTOM_BLOCK_DESCRIPTORS,
      ...options.customBlockDescriptors,
    };
    this.session = options.initialSession
      ? clone(options.initialSession)
      : { authenticated: false, scopes: [] };
  }

  getLocale(): string {
    return this.locale;
  }

  getI18nCatalog(): MessageCatalog {
    return this.i18nCatalog;
  }

  getTransportKind(): string {
    return this.transport.kind;
  }

  getSession(): SessionState {
    return clone(this.session);
  }

  getLastSnapshot(): PageSnapshot | undefined {
    return this.lastSnapshot;
  }

  listMarkdownAssets(): string[] {
    const assets = new Set<string>();
    for (const page of Object.values(this.manifest.pages)) {
      for (const blk of page.blocks) {
        if (blk.markdownRef) {
          assets.add(blk.markdownRef);
        }
      }
    }
    return [...assets];
  }

  readMarkdownAsset(markdownRefOrName: string): string | undefined {
    if (!this.baseDir) {
      return undefined;
    }
    const normalizedRef = this.listMarkdownAssets().find(
      (ref) => ref === markdownRefOrName || basename(ref) === markdownRefOrName,
    );
    if (!normalizedRef) {
      return undefined;
    }
    const cached = this.markdownCache.get(normalizedRef);
    if (cached !== undefined) {
      return cached;
    }
    const absTarget = resolve(this.baseDir, normalizedRef);
    const absBase = resolve(this.baseDir);
    if (!absTarget.startsWith(absBase + sep) && absTarget !== absBase) {
      return undefined;
    }
    if (!existsSync(absTarget)) {
      return undefined;
    }
    const text = readFileSync(absTarget, 'utf8');
    this.markdownCache.set(normalizedRef, text);
    return text;
  }

  async ensureInitialized(): Promise<PageSnapshot> {
    if (!this.lastSnapshot) {
      return this.navigate(this.manifest.defaultRoute);
    }
    return this.lastSnapshot;
  }

  private hasScope(scope: string): boolean {
    return this.session.scopes.includes(scope) || this.session.scopes.includes('*');
  }

  private setLocale(locale: string): void {
    this.locale = locale;
    this.translator = createTranslator(this.i18nCatalog, locale);
  }

  private matchRoute(pathname: string): MatchedRoute | undefined {
    const entries = Object.entries(this.manifest.pages);
    // Literal routes first, then longest route patterns
    entries.sort(([, a], [, b]) => {
      const aParam = a.route.includes(':') ? 1 : 0;
      const bParam = b.route.includes(':') ? 1 : 0;
      if (aParam !== bParam) return aParam - bParam;
      return b.route.length - a.route.length;
    });
    for (const [pageKey, page] of entries) {
      const params = matchRoutePattern(page.route, pathname);
      if (params) {
        return { pageKey, page, params };
      }
    }
    return undefined;
  }

  private buildResourceKey(
    op: ResolvedOperation,
    pathParams?: Record<string, string>,
  ): string | undefined {
    const keyParam = op.pathParams[0];
    if (!keyParam || !pathParams?.[keyParam]) {
      return undefined;
    }
    const baseName = op.responseSchemaName ?? op.operationId;
    return `${baseName}:${pathParams[keyParam]}`;
  }

  private async invokeOperation(
    operationId: string,
    params: {
      pathParams?: Record<string, string>;
      queryParams?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      ifMatch?: string;
    } = {},
  ) {
    const op = this.operations.get(operationId);
    if (!op) {
      throw new Error(`Unknown OpenAPI operationId: '${operationId}'.`);
    }
    const resourceKey = this.buildResourceKey(op, params.pathParams);
    const cachedEtag =
      op.method !== 'GET' && !params.ifMatch && resourceKey
        ? this.etagCache.get(resourceKey)
        : undefined;
    const result = await this.transport.execute(
      op,
      {
        operationId,
        pathParams: params.pathParams,
        queryParams: params.queryParams,
        body: params.body,
        ifMatch: params.ifMatch ?? cachedEtag,
      },
      this.session,
    );
    if (result.etag && resourceKey) {
      this.etagCache.set(resourceKey, result.etag);
    }
    return result;
  }

  private getActiveEtag(): string | undefined {
    const page = this.manifest.pages[this.currentPageKey];
    if (!page?.load) {
      return undefined;
    }
    for (const slot of Object.values(page.load)) {
      const op = this.operations.get(slot.operationId);
      if (!op) continue;
      const pathParams = this.resolveParamMap(slot.params);
      const key = this.buildResourceKey(op, pathParams);
      if (key && this.etagCache.has(key)) {
        return this.etagCache.get(key);
      }
    }
    return undefined;
  }

  private resolveParamMap(
    rawParams: Record<string, string> | undefined,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    const ctx = this.buildEvalContext();
    for (const [k, expr] of Object.entries(rawParams ?? {})) {
      if (expr.startsWith('$params.')) {
        const name = expr.slice('$params.'.length);
        if (this.routeParams[name] !== undefined) {
          out[k] = this.routeParams[name]!;
        }
      } else if (expr.startsWith('$')) {
        const val = getPathValue(ctx, expr);
        if (val !== undefined && val !== null) {
          out[k] = String(val);
        }
      } else {
        out[k] = expr;
      }
    }
    return out;
  }

  private buildEvalContext(): Record<string, unknown> {
    const ctx: Record<string, unknown> = {
      ...this.loadedSlots,
      $params: { ...this.routeParams },
    };
    if (this.loadedSlots.self !== undefined) {
      ctx.$self = this.loadedSlots.self;
    }
    return ctx;
  }

  async navigate(
    rawRoute: string,
    options: { locale?: string; preserveToasts?: boolean; preserveReturnUrl?: boolean } = {},
  ): Promise<PageSnapshot> {
    const parsedUrl = new URL(rawRoute || '/', 'http://portloom.local');
    const urlLocale = parsedUrl.searchParams.get('locale');
    if (options.locale) {
      this.setLocale(options.locale);
    } else if (urlLocale) {
      this.setLocale(urlLocale);
    }
    const urlReturnUrl = parsedUrl.searchParams.get('returnUrl') ?? undefined;
    if (isSafeInternalRoute(urlReturnUrl)) {
      this.returnUrl = urlReturnUrl;
    }

    const requestedPathname = parsedUrl.pathname === '' ? '/' : parsedUrl.pathname;
    const requestedFull = `${requestedPathname}${parsedUrl.search}`;
    this.requestedRoute = requestedPathname;
    this.redirectedFrom = undefined;
    this.redirectReason = undefined;
    if (!options.preserveToasts) {
      this.toasts = [];
    }
    this.warnings = [];
    this.dialogOpen = undefined;

    let targetPathname = requestedPathname;
    if (targetPathname === '/') {
      targetPathname = this.manifest.defaultRoute;
    }

    let matched = this.matchRoute(targetPathname);
    if (!matched) {
      this.redirectedFrom = requestedPathname;
      this.redirectReason = `Unknown route '${requestedPathname}', redirected to defaultRoute.`;
      targetPathname = this.manifest.defaultRoute;
      matched = this.matchRoute(targetPathname);
    }
    if (!matched) {
      throw new Error(`No page matched route '${targetPathname}'.`);
    }

    // Enforce route access and scope guards
    const access = matched.page.access ?? 'authenticated';
    if (access === 'authenticated') {
      if (!this.session.authenticated) {
        this.returnUrl = isSafeInternalRoute(requestedFull) ? requestedFull : requestedPathname;
        this.redirectedFrom = requestedPathname;
        this.redirectReason = 'Authentication required.';
        targetPathname = this.manifest.unauthenticatedRoute;
        matched = this.matchRoute(targetPathname);
        if (!matched) {
          throw new Error(`unauthenticatedRoute '${targetPathname}' did not match any page.`);
        }
      } else if (
        matched.page.requiredScopes &&
        matched.page.requiredScopes.length > 0 &&
        !matched.page.requiredScopes.every((s) => this.hasScope(s))
      ) {
        const missing = matched.page.requiredScopes.filter((s) => !this.hasScope(s));
        this.redirectedFrom = requestedPathname;
        this.redirectReason = `Missing required scope(s): ${missing.join(', ')}.`;
        targetPathname = this.manifest.defaultRoute;
        matched = this.matchRoute(targetPathname);
        if (!matched) {
          throw new Error(`defaultRoute '${targetPathname}' did not match any page.`);
        }
      }
    } else if (access === 'anonymous-only' && this.session.authenticated) {
      this.redirectedFrom = requestedPathname;
      this.redirectReason = 'Authenticated users are redirected away from anonymous-only pages.';
      targetPathname = this.manifest.defaultRoute;
      matched = this.matchRoute(targetPathname);
      if (!matched) {
        throw new Error(`defaultRoute '${targetPathname}' did not match any page.`);
      }
    } else if (!options.preserveReturnUrl && matched.pageKey !== this.currentPageKey && access === 'public') {
      // keep existing returnUrl unchanged so going to /help doesn't erase login intent
    }

    const pageChanged = matched.pageKey !== this.currentPageKey;
    const routeChanged = targetPathname !== this.currentRoute;
    this.currentPageKey = matched.pageKey;
    this.currentRoute = targetPathname;
    this.routeParams = matched.params;
    if (pageChanged || routeChanged) {
      this.quickFiltersByBlock.clear();
      this.selectedItemId = matched.params.id;
    }
    this.pageState = matched.page.states?.initial;

    await this.loadPageData();
    return this.buildSnapshot();
  }

  private async loadPageData(): Promise<void> {
    const page = this.manifest.pages[this.currentPageKey];
    if (!page) {
      return;
    }
    this.loadedSlots = {};
    this.blockItems.clear();
    this.warnings = [];

    for (const [slotName, slot] of Object.entries(page.load ?? {})) {
      const pathParams = this.resolveParamMap(slot.params);
      try {
        const res = await this.invokeOperation(slot.operationId, { pathParams });
        this.loadedSlots[slotName] = res.data;
      } catch (err) {
        if (slot.required === false) {
          this.warnings.push(
            `Optional load slot '${slotName}' (${slot.operationId}) failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else {
          this.warnings.push(
            `Load slot '${slotName}' (${slot.operationId}) failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const ctx = this.buildEvalContext();
    for (let idx = 0; idx < page.blocks.length; idx++) {
      const blk = page.blocks[idx]!;
      if (!this.isBlockVisible(blk, ctx)) {
        continue;
      }
      if (blk.selectedIdFrom === '$params.id' && this.routeParams.id) {
        this.selectedItemId = this.routeParams.id;
      }
      if (blk.kind === 'view' && blk.operationId && (blk.variant === 'table' || blk.variant === 'list')) {
        await this.loadViewBlockItems(idx, blk, ctx);
      }
    }

    await this.warmLookups(page, ctx);
  }

  private async loadViewBlockItems(
    blockIndex: number,
    blk: Block,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    if (!blk.operationId) {
      return;
    }
    const fixedFilters: Record<string, unknown> = {};
    for (const [k, expr] of Object.entries(blk.fixedFilter ?? {})) {
      if (expr.startsWith('$')) {
        const val = getPathValue(ctx, expr);
        if (val !== undefined && val !== null) {
          fixedFilters[k] = val;
        }
      } else {
        fixedFilters[k] = expr;
      }
    }
    const activeQuick = this.quickFiltersByBlock.get(blockIndex) ?? {};
    const combinedFilters = { ...activeQuick, ...fixedFilters };
    try {
      const res = await this.invokeOperation(blk.operationId, {
        body: { filters: combinedFilters, page: 0, size: 50 },
      });
      const payload = res.data;
      if (Array.isArray(payload)) {
        this.blockItems.set(blockIndex, {
          items: payload as Array<Record<string, unknown>>,
          totalElements: payload.length,
        });
      } else if (typeof payload === 'object' && payload !== null) {
        const obj = payload as Record<string, unknown>;
        const items = Array.isArray(obj.items) ? (obj.items as Array<Record<string, unknown>>) : [];
        const total = typeof obj.totalElements === 'number' ? obj.totalElements : items.length;
        this.blockItems.set(blockIndex, { items, totalElements: total });
      }
    } catch (err) {
      this.warnings.push(
        `View block '${blk.operationId}' failed to load: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async warmLookups(page: PageDefinition, ctx: Record<string, unknown>): Promise<void> {
    if (!this.session.authenticated) {
      return;
    }
    const lookupConfigs = new Set<string>();
    for (const blk of page.blocks) {
      if (!this.isBlockVisible(blk, ctx) || !blk.schema) continue;
      const schemaHints = this.manifest.schemas[blk.schema]?.fields ?? {};
      for (const hint of Object.values(schemaHints)) {
        if (!hint.lookup) continue;
        const key = `${hint.lookup.schema}::${hint.lookup.searchOperationId}::${hint.lookup.valueField ?? 'id'}`;
        if (lookupConfigs.has(key) || this.lookupLabelCache.has(hint.lookup.schema)) {
          continue;
        }
        const op = this.operations.get(hint.lookup.searchOperationId);
        if (!op || !op.requiredScopes.every((s) => this.hasScope(s))) {
          continue;
        }
        lookupConfigs.add(key);
        try {
          const res = await this.invokeOperation(hint.lookup.searchOperationId, {
            body: { filters: {}, page: 0, size: 100 },
          });
          const payload = res.data as Record<string, unknown>;
          const items = Array.isArray(payload?.items)
            ? (payload.items as Array<Record<string, unknown>>)
            : Array.isArray(payload)
              ? (payload as Array<Record<string, unknown>>)
              : [];
          const valueField = hint.lookup.valueField ?? 'id';
          const map = new Map<string, string>();
          for (const item of items) {
            const idVal = item[valueField];
            if (idVal !== undefined && idVal !== null) {
              map.set(String(idVal), this.formatSchemaLabel(hint.lookup.schema, item));
            }
          }
          this.lookupLabelCache.set(hint.lookup.schema, map);
        } catch {
          // Optional lookup label enrichment must not break page rendering
        }
      }
    }
  }

  private formatSchemaLabel(schemaName: string, record: unknown): string {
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

  private resolveLookupDisplay(schemaName: string | undefined, field: string, value: unknown): string | undefined {
    if (value === undefined || value === null || !schemaName) {
      return undefined;
    }
    const hint = resolveEffectiveFieldHint(this.manifest, schemaName, field);
    if (!hint.lookup) {
      return undefined;
    }
    return this.lookupLabelCache.get(hint.lookup.schema)?.get(String(value));
  }

  private isBlockVisible(blk: Block, ctx: Record<string, unknown>): boolean {
    if (blk.inStates && blk.inStates.length > 0) {
      if (!this.pageState || !blk.inStates.includes(this.pageState)) {
        return false;
      }
    }
    return evaluateConditionRule(blk.visibleWhen, ctx);
  }

  private resolveFlowBarArrays(blk: Block, ctx: Record<string, unknown>): {
    allowed: string[];
    blocked: Record<string, string>;
  } {
    const expr = blk.allowedFlowsFrom;
    if (!expr) {
      return { allowed: [], blocked: {} };
    }

    const candidates = [expr];
    if (expr.endsWith('.allowedFlows')) {
      candidates.push(expr.replace(/\.allowedFlows$/, '._allowedFlows'));
    }

    let allowed: string[] = [];
    let containerPath = '';
    for (const path of candidates) {
      const val = getPathValue(ctx, path);
      if (Array.isArray(val) && val.every((v) => typeof v === 'string')) {
        allowed = [...(val as string[])];
        containerPath = path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : '';
        break;
      }
    }

    if (!containerPath) {
      containerPath = expr.includes('.') ? expr.slice(0, expr.lastIndexOf('.')) : '';
    }

    const blocked: Record<string, string> = {};
    const containerObj = containerPath ? getPathValue(ctx, containerPath) : undefined;
    if (typeof containerObj === 'object' && containerObj !== null && !Array.isArray(containerObj)) {
      const rec = containerObj as Record<string, unknown>;
      const rawBlocked = rec._blockedFlows ?? rec.blockedFlows;
      if (typeof rawBlocked === 'object' && rawBlocked !== null && !Array.isArray(rawBlocked)) {
        for (const [opId, reason] of Object.entries(rawBlocked as Record<string, unknown>)) {
          if (typeof reason === 'string') {
            blocked[opId] = reason;
          }
        }
      }
    }

    return { allowed, blocked };
  }

  private getEffectiveFlowUx(blk: Block, operationId: string): FlowUxHint | undefined {
    const pageMeta = this.manifest.workspaceMetaByPage[this.currentPageKey];
    return blk.flowUx?.[operationId] ?? pageMeta?.flowUx?.[operationId];
  }

  private buildInputSchemaForOperation(
    operation: ResolvedOperation,
    blk: Block,
  ): Record<string, unknown> | undefined {
    if (!operation.requestSchema) {
      return undefined;
    }
    const base = inlineJsonSchemaRefs(this.openApi, operation.requestSchema);
    const props = base.properties as Record<string, Record<string, unknown>> | undefined;
    if (props && operation.requestSchemaName) {
      for (const [fieldName, propSchema] of Object.entries(props)) {
        const hint = resolveEffectiveFieldHint(
          this.manifest,
          operation.requestSchemaName,
          fieldName,
          blk.fields,
        );
        if (hint.labelKey && !propSchema.title) {
          propSchema.title = this.translator(hint.labelKey);
        }
        if (hint.helpKey && !propSchema.description) {
          propSchema.description = this.translator(hint.helpKey);
        }
      }
    }
    return base;
  }

  private buildFieldDescriptors(
    schemaName: string | undefined,
    rawSchema: ResolvedOperation['requestSchema'],
    blockOverrides?: Record<string, FieldHint>,
  ): SnapshotFieldDescriptor[] {
    if (!rawSchema?.properties) {
      return [];
    }
    const requiredSet = new Set(rawSchema.required ?? []);
    const descriptors: SnapshotFieldDescriptor[] = [];
    for (const [field, propRaw] of Object.entries(rawSchema.properties)) {
      const prop = resolveSchema(this.openApi, propRaw).schema ?? propRaw;
      const hint = resolveEffectiveFieldHint(this.manifest, schemaName, field, blockOverrides);
      descriptors.push({
        field,
        label: hint.labelKey ? this.translator(hint.labelKey) : field,
        placeholder: hint.placeholderKey ? this.translator(hint.placeholderKey) : undefined,
        help: hint.helpKey ? this.translator(hint.helpKey) : undefined,
        widget: inferWidgetForSchema(prop, hint),
        hidden: Boolean(hint.hidden),
        readOnly: Boolean(hint.readOnly),
        required: requiredSet.has(field),
        type: prop.type,
        format: prop.format,
        enum: prop.enum,
        tones: hint.tones,
        lookup: hint.lookup
          ? { schema: hint.lookup.schema, searchOperationId: hint.lookup.searchOperationId }
          : undefined,
        columns: hint.columns,
      });
    }
    return descriptors;
  }

  private collectOperationContexts(): {
    allowed: ResolvedOperationContext[];
    blocked: Record<string, SnapshotBlockedFlow>;
    flowBarAllowed: string[];
    flowBarBlocked: Record<string, string>;
  } {
    const page = this.manifest.pages[this.currentPageKey];
    const ctx = this.buildEvalContext();
    const allowed: ResolvedOperationContext[] = [];
    const blocked: Record<string, SnapshotBlockedFlow> = {};
    const flowBarAllowed: string[] = [];
    const flowBarBlocked: Record<string, string> = {};
    if (!page) {
      return { allowed, blocked, flowBarAllowed, flowBarBlocked };
    }

    for (const blk of page.blocks) {
      if (!this.isBlockVisible(blk, ctx)) {
        continue;
      }

      if (blk.kind === 'act' && blk.variant === 'flow-bar' && blk.allowedFlowsFrom) {
        const fb = this.resolveFlowBarArrays(blk, ctx);
        for (const [opId, reason] of Object.entries(fb.blocked)) {
          flowBarBlocked[opId] = reason;
          const ux = this.getEffectiveFlowUx(blk, opId);
          blocked[opId] = {
            operationId: opId,
            blockedReason: reason,
            label: ux?.labelKey ? this.translator(ux.labelKey) : opId,
            source: 'flow-bar',
          };
        }
        for (const opId of fb.allowed) {
          const op = this.operations.get(opId);
          const ux = this.getEffectiveFlowUx(blk, opId);
          if (op && op.requiredScopes.length > 0 && !op.requiredScopes.every((s) => this.hasScope(s))) {
            const missing = op.requiredScopes.filter((s) => !this.hasScope(s));
            const reason = `Missing required scope(s): ${missing.join(', ')}.`;
            flowBarBlocked[opId] = reason;
            blocked[opId] = {
              operationId: opId,
              blockedReason: reason,
              label: ux?.labelKey ? this.translator(ux.labelKey) : opId,
              source: 'scope',
            };
            continue;
          }
          flowBarAllowed.push(opId);
          allowed.push({
            operationId: opId,
            source: 'flow-bar',
            block: blk,
            flowUx: ux,
          });
        }
      } else if (blk.kind === 'act' && blk.operationId) {
        const op = this.operations.get(blk.operationId);
        if (op && op.requiredScopes.length > 0 && !op.requiredScopes.every((s) => this.hasScope(s))) {
          const missing = op.requiredScopes.filter((s) => !this.hasScope(s));
          blocked[blk.operationId] = {
            operationId: blk.operationId,
            blockedReason: `Missing required scope(s): ${missing.join(', ')}.`,
            label: blk.submitLabelKey ? this.translator(blk.submitLabelKey) : blk.operationId,
            source: 'scope',
          };
          continue;
        }
        allowed.push({
          operationId: blk.operationId,
          source: 'act-block',
          block: blk,
          flowUx: blk.flowUx?.[blk.operationId],
        });
      }

      if (blk.kind === 'custom' && blk.actions) {
        for (const [actionKey, binding] of Object.entries(blk.actions)) {
          if (!evaluateConditionRule(binding.visibleWhen, ctx)) {
            continue;
          }
          const op = this.operations.get(binding.operationId);
          if (op && op.requiredScopes.length > 0 && !op.requiredScopes.every((s) => this.hasScope(s))) {
            const missing = op.requiredScopes.filter((s) => !this.hasScope(s));
            blocked[binding.operationId] = {
              operationId: binding.operationId,
              blockedReason: `Missing required scope(s): ${missing.join(', ')}.`,
              label: binding.labelKey ? this.translator(binding.labelKey) : actionKey,
              source: 'scope',
            };
            continue;
          }
          allowed.push({
            operationId: binding.operationId,
            source: 'custom-action',
            block: blk,
            actionKey,
            actionBinding: binding,
          });
        }
      }
    }

    return { allowed, blocked, flowBarAllowed, flowBarBlocked };
  }

  private buildSnapshot(): PageSnapshot {
    const page = this.manifest.pages[this.currentPageKey];
    if (!page) {
      throw new Error(`Current pageKey '${this.currentPageKey}' not found.`);
    }
    const ctx = this.buildEvalContext();
    const visibleNav: PageSnapshot['navigation'] = [];
    const hiddenNav: string[] = [];
    for (const item of this.manifest.navigation) {
      if (item.requiredScope && !this.hasScope(item.requiredScope)) {
        if (item.to) hiddenNav.push(item.to);
        continue;
      }
      visibleNav.push({
        label: this.translator(item.labelKey),
        to: item.to,
        icon: item.icon,
      });
    }

    const opCtx = this.collectOperationContexts();
    const badges: BadgeSnapshot[] = [];
    const blocks: SnapshotBlock[] = [];
    const quickFilterState: Record<string, Record<string, unknown>> = {};

    for (let idx = 0; idx < page.blocks.length; idx++) {
      const blk = page.blocks[idx]!;
      if (!this.isBlockVisible(blk, ctx)) {
        continue;
      }
      const snapBlk: SnapshotBlock = {
        index: idx,
        slot: blk.slot,
        kind: blk.kind,
        variant: blk.variant,
        title: blk.titleKey ? this.translator(blk.titleKey) : undefined,
        subtitle: blk.subtitleKey ? this.translator(blk.subtitleKey) : undefined,
        tone: blk.tone,
      };

      if (blk.kind === 'content') {
        if (blk.textTemplate) {
          snapBlk.text = interpolateTemplate(blk.textTemplate, ctx);
        } else if (blk.textKey) {
          snapBlk.text = this.translator(blk.textKey);
        }
        if (blk.markdownRef) {
          snapBlk.markdownRef = blk.markdownRef;
          snapBlk.markdown = this.readMarkdownAsset(blk.markdownRef);
        }
        if (blk.links) {
          snapBlk.links = blk.links.map((l) => ({
            label: this.translator(l.labelKey),
            to: l.to,
            externalHref: l.externalHref,
            openDialog: l.openDialog,
          }));
        }
      } else if (blk.kind === 'view') {
        snapBlk.schema = blk.schema;
        snapBlk.operationId = blk.operationId;
        snapBlk.columns = blk.columns;
        snapBlk.quickFilters = blk.quickFilters;
        if (blk.selectedIdFrom === '$params.id') {
          snapBlk.selectedId = this.selectedItemId ?? this.routeParams.id;
        }
        if (blk.variant === 'table' || blk.variant === 'list') {
          if (blk.dataFrom) {
            const rawList = getPathValue(ctx, blk.dataFrom);
            const items = Array.isArray(rawList)
              ? (rawList as Array<Record<string, unknown>>)
              : [];
            snapBlk.items = clone(items);
            snapBlk.totalElements = items.length;
          } else {
            const loaded = this.blockItems.get(idx);
            const rawItems = loaded?.items ?? [];
            snapBlk.items = rawItems.map((item) => {
              const copy = clone(item);
              if (blk.schema) {
                for (const col of blk.columns ?? []) {
                  const display = this.resolveLookupDisplay(blk.schema, col, item[col]);
                  if (display) {
                    copy[`${col}Display`] = display;
                  }
                }
              }
              return copy;
            });
            snapBlk.totalElements = loaded?.totalElements ?? rawItems.length;
          }
          const active = this.quickFiltersByBlock.get(idx);
          if (active && Object.keys(active).length > 0) {
            snapBlk.activeFilters = clone(active);
            quickFilterState[String(idx)] = clone(active);
          }
        } else if (blk.variant === 'detail' && blk.dataFrom) {
          const rec = getPathValue(ctx, blk.dataFrom);
          if (typeof rec === 'object' && rec !== null && !Array.isArray(rec)) {
            const record = clone(rec as Record<string, unknown>);
            const sections: SnapshotSection[] = [];
            for (const sec of blk.sections ?? []) {
              if (!evaluateConditionRule(sec.visibleWhen, ctx)) continue;
              const fields: SnapshotSection['fields'] = [];
              for (const field of sec.fields) {
                const hint = resolveEffectiveFieldHint(this.manifest, blk.schema, field, blk.fields);
                const rawVal = record[field];
                const tone =
                  hint.tones && rawVal !== undefined && rawVal !== null
                    ? hint.tones[String(rawVal)]
                    : undefined;
                if (hint.widget === 'badge' && rawVal !== undefined && rawVal !== null) {
                  badges.push({ field, value: String(rawVal), tone });
                }
                const displayValue = this.resolveLookupDisplay(blk.schema, field, rawVal);
                fields.push({
                  field,
                  label: hint.labelKey ? this.translator(hint.labelKey) : field,
                  value: rawVal,
                  displayValue,
                  widget: inferWidgetForSchema(undefined, hint),
                  tone,
                });
              }
              sections.push({
                title: sec.titleKey ? this.translator(sec.titleKey) : undefined,
                columns: sec.columns,
                fields,
              });
            }
            snapBlk.detail = {
              record,
              label: blk.schema ? this.formatSchemaLabel(blk.schema, record) : String(record.id ?? ''),
              sections,
            };
          }
        }
      } else if (blk.kind === 'act') {
        if (blk.variant === 'flow-bar' && blk.allowedFlowsFrom) {
          const fb = this.resolveFlowBarArrays(blk, ctx);
          snapBlk.allowedFlows = opCtx.flowBarAllowed;
          snapBlk.blockedFlows = { ...fb.blocked, ...opCtx.flowBarBlocked };
        } else if (blk.operationId) {
          const op = this.operations.get(blk.operationId);
          snapBlk.operationId = blk.operationId;
          snapBlk.submitLabel = blk.submitLabelKey
            ? this.translator(blk.submitLabelKey)
            : blk.operationId;
          const confirmKey = blk.confirmKey ?? blk.flowUx?.[blk.operationId]?.confirmKey;
          snapBlk.confirmRequired = Boolean(confirmKey);
          snapBlk.confirmMessage = confirmKey ? this.translator(confirmKey) : undefined;
          if (op) {
            snapBlk.inputSchema = this.buildInputSchemaForOperation(op, blk);
            snapBlk.fields = this.buildFieldDescriptors(
              op.requestSchemaName,
              op.requestSchema,
              blk.fields,
            );
          }
        }
      } else if (blk.kind === 'custom' && blk.customHook) {
        snapBlk.customHook = blk.customHook;
        const resolvedInputs: Record<string, unknown> = {};
        for (const [k, expr] of Object.entries(blk.inputs ?? {})) {
          resolvedInputs[k] = getPathValue(ctx, expr);
        }
        const descriptorFn = this.customDescriptors[blk.customHook];
        if (descriptorFn) {
          const described = descriptorFn(resolvedInputs);
          snapBlk.customSummary = described.summary;
          snapBlk.ariaNodes = described.ariaNodes;
        } else {
          snapBlk.customSummary = `Custom block '${blk.customHook}'`;
          snapBlk.ariaNodes = [
            { role: 'region', name: blk.customHook, text: JSON.stringify(resolvedInputs) },
          ];
        }
        if (blk.actions) {
          snapBlk.actions = Object.entries(blk.actions).map(([actionKey, binding]) => {
            const op = this.operations.get(binding.operationId);
            return {
              actionKey,
              operationId: binding.operationId,
              label: binding.labelKey ? this.translator(binding.labelKey) : actionKey,
              tone: binding.tone,
              shortcut: binding.shortcut,
              confirmRequired: Boolean(binding.confirmKey),
              confirmMessage: binding.confirmKey ? this.translator(binding.confirmKey) : undefined,
              inputSchema: op ? this.buildInputSchemaForOperation(op, blk) : undefined,
            };
          });
        }
      }

      blocks.push(snapBlk);
    }

    const allowedFlows: SnapshotFlowDescriptor[] = [];
    const seenOpIds = new Set<string>();
    for (const entry of opCtx.allowed) {
      if (seenOpIds.has(entry.operationId) && entry.source !== 'custom-action') {
        continue;
      }
      seenOpIds.add(entry.operationId);
      const op = this.operations.get(entry.operationId);
      const confirmKey =
        entry.actionBinding?.confirmKey ??
        entry.flowUx?.confirmKey ??
        entry.block.confirmKey;
      const labelKey =
        entry.actionBinding?.labelKey ??
        entry.flowUx?.labelKey ??
        entry.block.submitLabelKey;
      allowedFlows.push({
        operationId: entry.operationId,
        label: labelKey ? this.translator(labelKey) : entry.actionKey ?? entry.operationId,
        tone: entry.actionBinding?.tone ?? entry.flowUx?.tone ?? entry.block.tone,
        shortcut: entry.actionBinding?.shortcut ?? entry.flowUx?.shortcut ?? entry.block.shortcut,
        confirmRequired: Boolean(confirmKey),
        confirmMessage: confirmKey ? this.translator(confirmKey) : undefined,
        source: entry.source,
        actionKey: entry.actionKey,
        customHook: entry.block.customHook,
        inputSchema: op ? this.buildInputSchemaForOperation(op, entry.block) : undefined,
      });
    }

    const snapshot: PageSnapshot = {
      pageKey: this.currentPageKey,
      route: this.currentRoute,
      requestedRoute: this.requestedRoute,
      redirectedFrom: this.redirectedFrom,
      redirectReason: this.redirectReason,
      returnUrl: this.returnUrl,
      pageTitle: page.titleKey ? this.translator(page.titleKey) : this.currentPageKey,
      pageState: this.pageState,
      locale: this.locale,
      session: {
        authenticated: this.session.authenticated,
        actor: this.session.actor ? clone(this.session.actor) : undefined,
        scopes: [...this.session.scopes],
      },
      navigation: visibleNav,
      hiddenNavigation: hiddenNav,
      toasts: clone(this.toasts),
      data: clone(this.loadedSlots),
      badges,
      blocks,
      flowBar: {
        allowedFlows: opCtx.flowBarAllowed,
        blockedFlows: opCtx.flowBarBlocked,
      },
      allowedFlows,
      blockedFlows: opCtx.blocked,
      quickFilterState,
      selectedItemId: this.selectedItemId,
      etag: this.getActiveEtag(),
      warnings: [...this.warnings],
    };

    this.lastSnapshot = snapshot;
    return snapshot;
  }

  async selectItem(id: string, blockIndex?: number): Promise<PageSnapshot> {
    await this.ensureInitialized();
    const page = this.manifest.pages[this.currentPageKey];
    if (!page) {
      throw new Error('No active page.');
    }
    const ctx = this.buildEvalContext();
    const targetEntry = page.blocks
      .map((block, index) => ({ block, index }))
      .find(
        ({ block, index }) =>
          (blockIndex === undefined || index === blockIndex) &&
          this.isBlockVisible(block, ctx) &&
          block.kind === 'view' &&
          (block.variant === 'list' || block.variant === 'table'),
      );

    this.selectedItemId = id;
    if (targetEntry?.block.onSelect) {
      await this.applyReaction(targetEntry.block.onSelect, { id }, [], false);
      return this.lastSnapshot ?? this.buildSnapshot();
    }

    const wsMeta = this.manifest.workspaceMetaByPage[this.currentPageKey];
    if (wsMeta?.role === 'list') {
      const targetRoute = wsMeta.detailRoute.replace(':id', encodeURIComponent(id));
      return this.navigate(targetRoute);
    }

    return this.buildSnapshot();
  }

  async filter(
    filters: Record<string, unknown>,
    blockIndex?: number,
  ): Promise<PageSnapshot> {
    await this.ensureInitialized();
    const page = this.manifest.pages[this.currentPageKey];
    if (!page) {
      throw new Error('No active page.');
    }
    const ctx = this.buildEvalContext();
    const targetEntry = page.blocks
      .map((block, index) => ({ block, index }))
      .find(
        ({ block, index }) =>
          (blockIndex === undefined || index === blockIndex) &&
          this.isBlockVisible(block, ctx) &&
          block.kind === 'view' &&
          Boolean(block.operationId) &&
          (block.variant === 'table' || block.variant === 'list'),
      );

    if (!targetEntry) {
      throw new Error(`No filterable table/list view block found on page '${this.currentPageKey}'.`);
    }

    const current = this.quickFiltersByBlock.get(targetEntry.index) ?? {};
    const merged = { ...current };
    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
    this.quickFiltersByBlock.set(targetEntry.index, merged);
    await this.loadViewBlockItems(targetEntry.index, targetEntry.block, ctx);
    return this.buildSnapshot();
  }

  async customAction(
    actionKey: string,
    input?: Record<string, unknown>,
    options: { hookId?: string; confirm?: boolean } = {},
  ): Promise<ActResult> {
    await this.ensureInitialized();
    const opCtx = this.collectOperationContexts();
    const match = opCtx.allowed.find(
      (entry) =>
        entry.source === 'custom-action' &&
        entry.actionKey === actionKey &&
        (!options.hookId || entry.block.customHook === options.hookId),
    );
    if (!match) {
      const snapshot = this.buildSnapshot();
      return {
        ok: false,
        operationId: '',
        actionKey,
        errorCode: 'CUSTOM_ACTION_NOT_FOUND',
        message: `Custom action '${actionKey}' is not available on page '${this.currentPageKey}'.`,
        snapshot,
      };
    }
    return this.act(match.operationId, input, {
      confirm: options.confirm,
      actionKeyOverride: actionKey,
      hookIdOverride: match.block.customHook,
    });
  }

  async act(
    operationId: string,
    input?: Record<string, unknown>,
    options: {
      confirm?: boolean;
      pathParams?: Record<string, string>;
      queryParams?: Record<string, string | number | boolean | undefined>;
      ifMatch?: string;
      actionKeyOverride?: string;
      hookIdOverride?: string;
    } = {},
  ): Promise<ActResult> {
    await this.ensureInitialized();
    const operation = this.operations.get(operationId);
    if (!operation) {
      return {
        ok: false,
        operationId,
        errorCode: 'UNKNOWN_OPERATION',
        message: `Unknown OpenAPI operationId '${operationId}'.`,
        snapshot: this.buildSnapshot(),
      };
    }

    const opCtx = this.collectOperationContexts();
    const blockedEntry = opCtx.blocked[operationId];
    if (blockedEntry) {
      return {
        ok: false,
        operationId,
        errorCode: 'FLOW_BLOCKED',
        blockedReason: blockedEntry.blockedReason,
        message: blockedEntry.blockedReason,
        snapshot: this.buildSnapshot(),
      };
    }

    const activeEntry = opCtx.allowed.find(
      (entry) =>
        entry.operationId === operationId &&
        (!options.actionKeyOverride || entry.actionKey === options.actionKeyOverride) &&
        (!options.hookIdOverride || entry.block.customHook === options.hookIdOverride),
    );
    if (!activeEntry) {
      return {
        ok: false,
        operationId,
        errorCode: 'FLOW_NOT_AVAILABLE',
        message: `Operation '${operationId}' is not active on page '${this.currentPageKey}' (state='${this.pageState ?? ''}').`,
        snapshot: this.buildSnapshot(),
      };
    }

    // Confirm gate before validation or dispatch
    const confirmKey =
      activeEntry.actionBinding?.confirmKey ??
      activeEntry.flowUx?.confirmKey ??
      activeEntry.block.confirmKey;
    if (confirmKey) {
      const confirmMessage = this.translator(confirmKey);
      if (options.confirm === false) {
        return {
          ok: false,
          operationId,
          actionKey: activeEntry.actionKey,
          confirmationDismissed: true,
          confirmKey,
          confirmMessage,
          errorCode: 'CONFIRMATION_DISMISSED',
          message: `Action '${operationId}' cancelled by caller.`,
          snapshot: this.buildSnapshot(),
        };
      }
      if (options.confirm !== true) {
        return {
          ok: false,
          operationId,
          actionKey: activeEntry.actionKey,
          confirmationRequired: true,
          confirmKey,
          confirmMessage,
          errorCode: 'CONFIRMATION_REQUIRED',
          message: `${confirmMessage} Re-invoke with confirm: true to execute or confirm: false to dismiss.`,
          snapshot: this.buildSnapshot(),
        };
      }
    }

    // OpenAPI JSON Schema pre-validation (mirrors UI client-side aria-invalid boundary)
    if (operation.requestSchema) {
      const payloadToValidate = input ?? {};
      const validation = validateForm(payloadToValidate, operation.requestSchema, this.openApi);
      if (!validation.valid) {
        return {
          ok: false,
          operationId,
          actionKey: activeEntry.actionKey,
          errorCode: 'VALIDATION_FAILED',
          message: validation.errors.map((e) => `${e.field}: ${e.message}`).join('; '),
          fieldErrors: fieldErrorsToRecord(validation.errors),
          validationErrors: validation.errors,
          snapshot: this.buildSnapshot(),
        };
      }
    }

    // Resolve path params automatically from active route/entity context
    const resolvedPathParams: Record<string, string> = { ...(options.pathParams ?? {}) };
    for (const paramName of operation.pathParams) {
      if (resolvedPathParams[paramName] === undefined) {
        const fromRoute = this.routeParams[paramName];
        if (fromRoute !== undefined) {
          resolvedPathParams[paramName] = fromRoute;
        } else if (paramName === 'id' && this.selectedItemId) {
          resolvedPathParams[paramName] = this.selectedItemId;
        }
      }
    }

    let result;
    try {
      result = await this.invokeOperation(operationId, {
        pathParams: resolvedPathParams,
        queryParams: options.queryParams,
        body: operation.requestSchema ? (input ?? {}) : input,
        ifMatch: options.ifMatch,
      });
    } catch (err) {
      if (err instanceof PortloomProblemError) {
        return {
          ok: false,
          operationId,
          actionKey: activeEntry.actionKey,
          status: err.status,
          errorCode: err.errorCode ?? `HTTP_${err.status}`,
          message: err.message,
          fieldErrors: err.fieldErrors,
          problem: clone(err.problem) as Record<string, unknown>,
          snapshot: this.buildSnapshot(),
        };
      }
      throw err;
    }

    // Update active load slot immediately when mutation returns updated entity
    const reaction = activeEntry.actionBinding?.onSuccess ?? activeEntry.block.onSuccess;
    this.updateMatchingSlotFromResponse(operation, result.data);

    const reactionApplied: string[] = [];
    this.toasts = [];
    let navigated = false;
    if (reaction) {
      navigated = await this.applyReaction(reaction, result.data, reactionApplied, true);
    } else if (activeEntry.source === 'flow-bar') {
      reactionApplied.push('refresh-data');
      await this.refreshCurrentPageDataPreservingSlotUpdate();
    }

    const snapshot = navigated && this.lastSnapshot ? this.lastSnapshot : this.buildSnapshot();
    return {
      ok: true,
      operationId,
      actionKey: activeEntry.actionKey,
      status: result.status,
      etag: result.etag,
      data: result.data,
      reactionApplied,
      snapshot,
    };
  }

  private updateMatchingSlotFromResponse(operation: ResolvedOperation, data: unknown): void {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return;
    }
    const page = this.manifest.pages[this.currentPageKey];
    if (!page?.load) {
      return;
    }
    for (const [slotName, slot] of Object.entries(page.load)) {
      const slotOp = this.operations.get(slot.operationId);
      if (
        slotOp &&
        operation.responseSchemaName &&
        slotOp.responseSchemaName === operation.responseSchemaName
      ) {
        this.loadedSlots[slotName] = clone(data);
      }
    }
  }

  private async refreshCurrentPageDataPreservingSlotUpdate(): Promise<void> {
    const previousSlots = clone(this.loadedSlots);
    await this.loadPageData();
    // If reload fails or returns older state on a mock/simulator that doesn't persist, keep non-empty updated slot?
    // Real backends and stateful simulator persist updates; keep freshly fetched slots unless empty due to warning.
    for (const [slotName, val] of Object.entries(previousSlots)) {
      if (this.loadedSlots[slotName] === undefined && val !== undefined) {
        this.loadedSlots[slotName] = val;
      }
    }
  }

  private async applyReaction(
    reaction: Reaction,
    responseData: unknown,
    log: string[],
    preserveToastsOnNav: boolean,
  ): Promise<boolean> {
    if (reaction.switchOn && reaction.cases) {
      const discriminator = getPathValue(responseData, reaction.switchOn);
      const key = discriminator !== undefined && discriminator !== null ? String(discriminator) : '';
      log.push(`switchOn(${reaction.switchOn}=${key})`);
      const branch = reaction.cases[key];
      if (branch) {
        return this.applyReaction(branch, responseData, log, preserveToastsOnNav);
      }
      return false;
    }

    if (reaction.effect === 'establish-session') {
      const record =
        typeof responseData === 'object' && responseData !== null
          ? (responseData as Record<string, unknown>)
          : {};
      const actor = (record.actor as SessionActor | undefined) ?? undefined;
      const token = typeof record.token === 'string' ? record.token : this.session.token;
      const scopes = Array.isArray(record.scopes)
        ? (record.scopes as string[])
        : Array.isArray(actor?.scopes)
          ? actor.scopes
          : [];
      this.session = { authenticated: true, token, actor, scopes };
      this.lookupLabelCache.clear();
      log.push('effect:establish-session');
    } else if (reaction.effect === 'clear-session') {
      this.session = { authenticated: false, scopes: [] };
      this.etagCache.clear();
      this.lookupLabelCache.clear();
      log.push('effect:clear-session');
    } else if (reaction.effect === 'close-dialog') {
      this.dialogOpen = undefined;
      log.push('effect:close-dialog');
    } else if (reaction.effect === 'refresh-data') {
      await this.refreshCurrentPageDataPreservingSlotUpdate();
      log.push('effect:refresh-data');
    }

    if (reaction.setState) {
      this.pageState = reaction.setState;
      log.push(`setState:${reaction.setState}`);
    }

    if (reaction.openDialog) {
      this.dialogOpen = reaction.openDialog;
      log.push(`openDialog:${reaction.openDialog}`);
    }

    if (reaction.toastKey) {
      this.toasts.push({
        key: reaction.toastKey,
        tone: reaction.toastTone ?? 'success',
        message: this.translator(reaction.toastKey),
      });
      log.push(`toast:${reaction.toastKey}`);
    }

    if (reaction.navigate) {
      if (reaction.navigate.toReturnUrlOr) {
        const target = isSafeInternalRoute(this.returnUrl)
          ? this.returnUrl
          : reaction.navigate.toReturnUrlOr;
        this.returnUrl = undefined;
        log.push(`navigate:${target}`);
        await this.navigate(target, { preserveToasts: preserveToastsOnNav });
        return true;
      }
      if (reaction.navigate.to) {
        let resolved = reaction.navigate.to;
        const ctx = this.buildEvalContext();
        for (const [paramName, path] of Object.entries(reaction.navigate.params ?? {})) {
          const val = path.startsWith('$')
            ? getPathValue(ctx, path)
            : (getPathValue(responseData, path) ?? getPathValue(ctx, path));
          if (val !== undefined && val !== null) {
            resolved = resolved.replace(`:${paramName}`, encodeURIComponent(String(val)));
          }
        }
        log.push(`navigate:${resolved}`);
        await this.navigate(resolved, { preserveToasts: preserveToastsOnNav });
        return true;
      }
    }

    return false;
  }

  getDialogOpen(): string | undefined {
    return this.dialogOpen;
  }
}
