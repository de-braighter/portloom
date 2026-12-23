/**
 * Framework-neutral types for Portloom minimal 4-primitive UI manifests (ui.portloom.yaml v1.0),
 * OpenAPI 3.1 contracts, RFC 9457 ProblemDetail, driver-neutral FilterExpression search AST,
 * and pluggable TransportAdapters.
 */

export type SemanticTone =
  | 'neutral'
  | 'info'
  | 'primary'
  | 'success'
  | 'warning'
  | 'danger';

export type FieldWidget =
  | 'text'
  | 'textarea'
  | 'markdown'
  | 'password'
  | 'number'
  | 'currency'
  | 'date'
  | 'datetime'
  | 'select'
  | 'radio'
  | 'radio-cards'
  | 'checkbox-cards'
  | 'toggle'
  | 'lookup'
  | 'sub-table'
  | 'badge'
  | 'custom';

export type BlockKind = 'content' | 'view' | 'act' | 'custom';
export type ContentVariant = 'hero' | 'prose' | 'callout' | 'faq' | 'links';
export type ViewVariant = 'table' | 'list' | 'cards' | 'detail' | 'kpi';
export type ActVariant = 'inline' | 'button' | 'modal' | 'drawer' | 'flow-bar';
export type PageAccess = 'public' | 'anonymous-only' | 'authenticated';
export type PageLayout = 'stack' | 'cards' | 'tabs' | 'stepper';
export type DialogPresentation = 'modal' | 'drawer';

export type ReactionEffect =
  | 'establish-session'
  | 'clear-session'
  | 'refresh-data'
  | 'close-dialog'
  | 'copy-to-clipboard'
  | 'download-file'
  | 'custom-hook';

export type ConditionScalar = string | number | boolean | null;

export interface ConditionRule {
  field: string;
  equals?: ConditionScalar;
  notEquals?: ConditionScalar;
  in?: Array<string | number | boolean>;
  isPresent?: boolean;
}

export interface LookupConfig {
  schema: string;
  searchOperationId: string;
  valueField?: string;
}

export interface FieldHint {
  labelKey?: string;
  placeholderKey?: string;
  helpKey?: string;
  widget?: FieldWidget;
  hidden?: boolean;
  readOnly?: boolean;
  autocomplete?: string;
  currencyField?: string;
  lookup?: LookupConfig;
  tones?: Record<string, SemanticTone>;
  columns?: string[];
  visibleWhen?: ConditionRule;
  requiredWhen?: ConditionRule;
  customHook?: string;
  exclusiveOption?: string;
  optionDescriptions?: Record<string, string>;
}

export interface FieldGroup {
  titleKey?: string;
  columns?: number;
  visibleWhen?: ConditionRule;
  fields: string[];
}

export interface NavigateReaction {
  to?: string;
  toReturnUrlOr?: string;
  params?: Record<string, string>;
}

export interface Reaction {
  effect?: ReactionEffect;
  effectHook?: string;
  valueFrom?: string;
  valueTemplate?: string;
  filename?: string;
  setState?: string;
  openDialog?: string;
  toastKey?: string;
  toastTone?: SemanticTone;
  navigate?: NavigateReaction;
  switchOn?: string;
  cases?: Record<string, Reaction>;
}

export interface BlockLink {
  labelKey: string;
  to?: string;
  externalHref?: string;
  openDialog?: string;
}

export interface ActionBinding {
  operationId: string;
  labelKey?: string;
  tone?: SemanticTone;
  shortcut?: string;
  confirmKey?: string;
  visibleWhen?: ConditionRule;
  onSuccess?: Reaction;
}

export interface Block {
  slot?: string;
  inStates?: string[];
  visibleWhen?: ConditionRule;
  kind: BlockKind;
  variant?: string;
  titleKey?: string;
  subtitleKey?: string;
  tone?: SemanticTone;
  media?: string;
  markdownRef?: string;
  textKey?: string;
  textTemplate?: string;
  links?: BlockLink[];
  operationId?: string;
  allowedFlowsFrom?: string;
  flowUx?: Record<string, FlowUxHint>;
  shortcut?: string;
  dataFrom?: string;
  selectedIdFrom?: string;
  onSelect?: Reaction;
  schema?: string;
  layout?: PageLayout;
  columns?: string[];
  quickFilters?: string[];
  fixedFilter?: Record<string, string>;
  sections?: FieldGroup[];
  fields?: Record<string, FieldHint>;
  submitLabelKey?: string;
  initialFrom?: string;
  autoSubmit?: boolean;
  confirmKey?: string;
  onSuccess?: Reaction;
  customHook?: string;
  inputs?: Record<string, string>;
  actions?: Record<string, ActionBinding>;
}

export interface PageLoadSlot {
  operationId: string;
  params?: Record<string, string>;
  required?: boolean;
  liveRefresh?: boolean;
}

export interface PageStateMeta {
  labelKey?: string;
  badge?: string;
  enabledWhen?: ConditionRule;
}

export interface PageStateMachine {
  initial: string;
  values: string[];
  queryParam?: string;
  meta?: Record<string, PageStateMeta>;
}

export interface BinaryPayload {
  blobBytes: Uint8Array;
  contentType: string;
  filename?: string;
}

export interface DialogDefinition {
  titleKey?: string;
  presentation?: DialogPresentation;
  blocks: Block[];
}

export interface PageDefinition {
  route: string;
  titleKey?: string;
  access?: PageAccess;
  requiredScopes?: string[];
  shell?: string;
  states?: PageStateMachine;
  load?: Record<string, PageLoadSlot>;
  blocks: Block[];
  dialogs?: Record<string, DialogDefinition>;
}

export interface RelatedWorkspaceTable {
  titleKey?: string;
  schema?: string;
  searchOperationId: string;
  columns?: string[];
  fixedFilter: Record<string, string>;
}

export interface FlowUxHint {
  labelKey?: string;
  tone?: SemanticTone;
  shortcut?: string;
  confirmKey?: string;
  variant?: 'button' | 'modal' | 'drawer';
}

export interface WorkspaceMacro {
  basePath: string;
  schema: string;
  requiredScope?: string;
  liveRefresh?: boolean;
  searchOperationId: string;
  readOperationId: string;
  createOperationId?: string;
  columns?: string[];
  quickFilters?: string[];
  sections?: FieldGroup[];
  related?: RelatedWorkspaceTable[];
  flowUx?: Record<string, FlowUxHint>;
}

export interface NavigationItem {
  labelKey: string;
  icon?: string;
  to?: string;
  requiredScope?: string;
  children?: NavigationItem[];
}

export interface SchemaPresentation {
  labelTemplate?: string;
  fields?: Record<string, FieldHint>;
}

export interface UiPortloomManifest {
  version: '1.0';
  contract: string;
  defaultRoute?: string;
  unauthenticatedRoute?: string;
  navigation?: NavigationItem[];
  schemas?: Record<string, SchemaPresentation>;
  pages?: Record<string, PageDefinition>;
  workspaces?: Record<string, WorkspaceMacro>;
}

export interface WorkspacePageMeta {
  workspaceName: string;
  role: 'list' | 'detail';
  basePath: string;
  detailRoute: string;
  schema: string;
  flowUx?: Record<string, FlowUxHint>;
}

export interface CompiledUiManifest {
  version: '1.0';
  contract: string;
  defaultRoute: string;
  unauthenticatedRoute: string;
  navigation: NavigationItem[];
  schemas: Record<string, SchemaPresentation>;
  pages: Record<string, PageDefinition>;
  workspaceMetaByPage: Record<string, WorkspacePageMeta>;
  sourceWorkspaces: Record<string, WorkspaceMacro>;
}

// --- OpenAPI 3.1 subset ---

export type JsonSchemaType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array'
  | 'object'
  | 'null';

export interface OpenApiPropertyPortloomExtension {
  from?: string;
  mapFrom?: string;
  converterHook?: string;
  filter?: {
    field?: string;
    op?: FilterOperator;
    predicateHook?: string;
  };
}

export interface JsonSchema {
  $ref?: string;
  type?: JsonSchemaType | JsonSchemaType[];
  format?: string;
  description?: string;
  enum?: string[];
  const?: unknown;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  pattern?: string;
  items?: JsonSchema;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  'x-portloom'?: OpenApiPropertyPortloomExtension;
}

export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  schema?: JsonSchema;
}

export interface OpenApiMediaType {
  schema?: JsonSchema;
}

export interface OpenApiOperationExtension {
  flow?: string;
  slice?: string;
  op?: string;
  transition?: string;
  keyParam?: string;
  maxPageSize?: number;
  defaultSort?: {
    field: string;
    direction?: SortDirection;
  };
  includeAllowedFlows?: boolean;
  includeAllowedTransitions?: boolean;
}

export interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: OpenApiParameter[];
  security?: Array<Record<string, string[]>>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, OpenApiMediaType>;
  };
  responses?: Record<
    string,
    {
      description?: string;
      content?: Record<string, OpenApiMediaType>;
    }
  >;
  'x-portloom'?: OpenApiOperationExtension;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
  };
  paths?: Record<string, Partial<Record<Lowercase<HttpMethod>, OpenApiOperation>>>;
  components?: {
    schemas?: Record<string, JsonSchema>;
  };
  'x-portloom'?: {
    version: string;
    types?: Record<string, JsonSchema>;
    slices?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface ResolvedOperation {
  operationId: string;
  method: HttpMethod;
  path: string;
  pathParams: string[];
  queryParams: string[];
  requestSchemaName?: string;
  requestSchema?: JsonSchema;
  responseSchemaName?: string;
  responseSchema?: JsonSchema;
  responseIsPaginated: boolean;
  responseItemSchemaName?: string;
  responseItemSchema?: JsonSchema;
  successStatus: number;
  requiredScopes: string[];
  includeAllowedFlows: boolean;
  portloom?: OpenApiOperationExtension;
}

// --- Diagnostics & Validation ---

export interface ValidationDiagnostic {
  severity: 'error' | 'warning';
  code: string;
  path: string;
  message: string;
}

export interface ManifestValidationResult {
  valid: boolean;
  diagnostics: ValidationDiagnostic[];
  compiled?: CompiledUiManifest;
}

export interface FieldValidationError {
  field: string;
  code: string;
  message: string;
  params?: Record<string, unknown>;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: FieldValidationError[];
}

// --- RFC 9457 ProblemDetail ---

export interface ProblemDetailFieldError {
  field: string;
  code?: string;
  message: string;
}

export interface ProblemDetail {
  type?: string;
  title?: string;
  status: number;
  detail?: string;
  instance?: string;
  errorCode?: string;
  fieldErrors?: Record<string, string | string[]> | ProblemDetailFieldError[];
  errors?: Array<{
    field?: string;
    path?: string;
    pointer?: string;
    name?: string;
    code?: string;
    message?: string;
    detail?: string;
    reason?: string;
  }>;
  violations?: Array<{
    field?: string;
    propertyPath?: string;
    code?: string;
    message?: string;
  }>;
  invalidParams?: Array<{
    name: string;
    reason: string;
    code?: string;
  }>;
  [key: string]: unknown;
}

// --- Search & Filter AST (matches portloom-core) ---

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'in'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'containsIgnoreCase'
  | 'startsWith'
  | 'isNull';

export type FilterExpression =
  | { kind: 'empty' }
  | { kind: 'comparison'; field: string; op: FilterOperator; value: unknown }
  | { kind: 'and'; expressions: FilterExpression[] }
  | { kind: 'or'; expressions: FilterExpression[] }
  | { kind: 'not'; expression: FilterExpression };

export type SortDirection = 'ASC' | 'DESC';

export interface SortCriteria {
  field: string;
  direction: SortDirection;
}

export interface PaginationSlice {
  page: number;
  size: number;
}

export interface SearchRequest {
  filter?: FilterExpression;
  filters?: Record<string, unknown>;
  pagination?: PaginationSlice;
  sort?: SortCriteria[];
}

export interface SearchResponse<T = Record<string, unknown>> {
  items: T[];
  page: number;
  size: number;
  totalElements: number;
  totalPages: number;
  hasNext: boolean;
}

// --- Session & Transport ---

export interface SessionActor {
  userId?: string;
  tenantId?: string;
  email?: string;
  displayName?: string;
  roles?: string[];
  scopes?: string[];
  [key: string]: unknown;
}

export interface SessionState {
  authenticated: boolean;
  token?: string;
  actor?: SessionActor;
  scopes: string[];
}

export interface OperationInvokeRequest {
  operationId: string;
  pathParams?: Record<string, string>;
  queryParams?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  ifMatch?: string;
  headers?: Record<string, string>;
}

export interface OperationResult<T = unknown> {
  status: number;
  data: T;
  etag?: string;
  allowedFlows?: string[];
  headers?: Record<string, string>;
}

export type InvalidationCallback = (event: {
  topic: string;
  id?: string;
  timestamp: string;
}) => void;

export interface LiveSubscription {
  unsubscribe(): void;
}

export interface TransportAdapter {
  readonly kind: 'http' | 'browser-mock' | string;
  execute<T = unknown>(
    operation: ResolvedOperation,
    request: OperationInvokeRequest,
    session: SessionState,
  ): Promise<OperationResult<T>>;
  subscribe?(topics: string[], onInvalidate: InvalidationCallback): LiveSubscription;
}
