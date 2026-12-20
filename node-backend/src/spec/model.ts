/**
 * AST model for OpenAPI 3.1 contracts augmented with x-portloom v1.0 extensions.
 */

export interface PortableSchema {
  ref: string;
  type: string;
  nullable: boolean;
  format: string;
  description: string;
  enumValues: string[];
  minimum: number | null;
  maximum: number | null;
  minLength: number | null;
  maxLength: number | null;
  minItems: number | null;
  maxItems: number | null;
  uniqueItems: boolean;
  pattern: string;
  items: PortableSchema | null;
  required: string[];
  additionalProperties: boolean | PortableSchema | null;
  properties: Map<string, PortableSchema>;
  propertyOrder: string[];
  fromPath: string;
  converterHook: string;
  filter: FilterRule | null;
}

export interface FilterRule {
  field: string;
  op: string;
  predicateHook: string;
}

export interface ContextSlot {
  name: string;
  schema: PortableSchema | null;
  source: string;
  providerHook: string;
  required: boolean;
}

export interface RetryPolicy {
  maxAttempts: number;
  backoff: "fixed" | "exponential" | "exponential-jitter" | string;
  initialDelayMs: number;
}

export interface ResiliencePolicy {
  timeoutMs: number;
  retry: RetryPolicy | null;
}

export interface Upstream {
  name: string;
  spec: string;
  authProfile: string;
  resilience: ResiliencePolicy | null;
}

export interface Channel {
  name: string;
  kind: string;
  envelope: string;
  guaranteed: string;
}

export interface FieldMapping {
  target: string;
  from: string;
  fields: string[];
  ignore: boolean;
  defaultValue: unknown;
  converterHook: string;
}

export interface Projection {
  fromSchema: string;
  include: string[];
  exclude: string[];
  addFields: Map<string, PortableSchema>;
  addOrder: string[];
  traits: string[];
  map: Map<string, FieldMapping>;
}

export interface RelationalColumnRule {
  column: string;
  references: string;
  length: number | null;
  precision: number | null;
  scale: number | null;
  nullable: boolean | null;
  unique: boolean | null;
  converterHook: string;
}

export interface RelationalChildTable {
  fieldName: string;
  table: string;
  foreignKey: string;
  orderBy: string;
}

export interface RelationalBinding {
  table: string;
  primaryKey: string;
  optimisticLockEnabled: boolean;
  optimisticLockColumn: string;
  columns: Map<string, RelationalColumnRule>;
  children: Map<string, RelationalChildTable>;
  childOrder: string[];
}

export interface DocumentBinding {
  collection: string;
  documentId: string;
  partitionKey: string;
  optimisticLock: boolean;
  schemaVersion: number;
  upcasters: Map<number, string>;
  ttlField: string;
  projection: Projection;
}

export interface HttpOp {
  name: string;
  operationId: string;
  method: string;
  path: string;
  idempotencyKeyFrom: string;
  request: Projection;
  response: Projection;
}

export interface HttpBinding {
  upstream: string;
  cacheTtlMs: number;
  errorHook: string;
  ops: Map<string, HttpOp>;
  opOrder: string[];
}

export interface SliceState {
  field: string;
  initial: string;
  terminal: string[];
}

export interface FlowRef {
  slice: string;
  flow: string;
}

export type CommitMode = "none" | "insert" | "update" | "upsert" | "delete";

export interface FlowWhen {
  stateIn: string[];
  guards: string[];
  blockedReason: string;
}

export interface LoadStep {
  slot: string;
  call: FlowRef;
  inputFrom: string;
  required: boolean;
}

export interface EmitStep {
  channel: string;
  eventType: string;
  orderingKeyFrom: string;
  projection: Projection;
  projectorHook: string;
}

export interface FlowOutcome {
  toState: string;
  mutator: string;
  commit: CommitMode;
  emit: EmitStep[];
}

export interface FlowDefinition {
  name: string;
  input: Projection;
  when: FlowWhen;
  load: Map<string, LoadStep>;
  loadOrder: string[];
  decide: string;
  on: Map<string, FlowOutcome>;
  onOrder: string[];
  outcome: FlowOutcome | null;
  outOverrideHook: string;
}

export interface Slice {
  name: string;
  key: string;
  templates: string[];
  model: Projection;
  relational: RelationalBinding | null;
  document: DocumentBinding | null;
  http: HttpBinding | null;
  state: SliceState | null;
  flows: Map<string, FlowDefinition>;
  flowOrder: string[];
}

export interface TriggerTarget {
  flow: FlowRef;
  keyFrom: string;
  projection: Projection;
}

export interface MessageTrigger {
  id: string;
  channel: string;
  eventType: string;
  idempotentBy: string;
  resilience: ResiliencePolicy | null;
  deadLetterChannel: string;
  target: TriggerTarget;
}

export interface TimerRepeat {
  everyMs: number;
  maxOccurrences: number | null;
}

export interface TimerTrigger {
  id: string;
  inStates: string[];
  afterMs: number;
  hasAfter: boolean;
  atField: string;
  repeat: TimerRepeat | null;
  target: TriggerTarget;
}

export interface Triggers {
  messages: MessageTrigger[];
  timers: TimerTrigger[];
}

export interface Extension {
  version: string;
  context: Map<string, ContextSlot>;
  types: Map<string, PortableSchema>;
  typeOrder: string[];
  templates: Map<string, FlowDefinition>;
  upstreams: Map<string, Upstream>;
  channels: Map<string, Channel>;
  slices: Map<string, Slice>;
  sliceOrder: string[];
  triggers: Triggers;
}

export interface DefaultSort {
  field: string;
  direction: "ASC" | "DESC";
}

export interface OperationBinding {
  flow: FlowRef;
  keyParam: string;
  maxPageSize: number;
  defaultSort: DefaultSort | null;
  includeAllowedFlows: boolean;
}

export interface PathOperation {
  path: string;
  method: string;
  operationId: string;
  binding: OperationBinding;
  requiredScopes: string[];
  hasSecurity: boolean;
  requestSchemaRef: string;
  requestRequired: boolean;
  responseSchemaRef: string;
  successStatus: number;
  pathParamSchemas: Map<string, PortableSchema>;
  rawOperation: Record<string, unknown>;
  searchFilterSchemas: Map<string, PortableSchema>;
}

export interface UpstreamOperation {
  operationId: string;
  method: string;
  path: string;
}

export interface UpstreamDocument {
  operationsById: Map<string, UpstreamOperation>;
  componentSchemas: Map<string, PortableSchema>;
}

export interface SpecDocument {
  openApi: string;
  title: string;
  version: string;
  extension: Extension;
  componentSchemas: Map<string, PortableSchema>;
  componentOrder: string[];
  pathOperations: PathOperation[];
  upstreamDocuments: Map<string, UpstreamDocument>;
  raw: Record<string, unknown>;
}

export function emptyProjection(): Projection {
  return {
    fromSchema: "",
    include: [],
    exclude: [],
    addFields: new Map(),
    addOrder: [],
    traits: [],
    map: new Map(),
  };
}

export function parseFlowRef(raw: string): FlowRef {
  const idx = raw.indexOf(".");
  if (idx <= 0 || idx === raw.length - 1) {
    return { slice: raw, flow: "" };
  }
  return { slice: raw.slice(0, idx), flow: raw.slice(idx + 1) };
}

export function formatFlowRef(ref: FlowRef): string {
  return `${ref.slice}.${ref.flow}`;
}

export function effectiveSchemaType(schema: PortableSchema | null | undefined): string {
  if (!schema) {
    return "";
  }
  if (schema.type !== "") {
    return schema.type;
  }
  if (schema.properties.size > 0) {
    return "object";
  }
  return "";
}

export function hasRequiredProperty(schema: PortableSchema | null | undefined, prop: string): boolean {
  return schema ? schema.required.includes(prop) : false;
}

export function isUpstreamSchemaRef(proj: Projection): boolean {
  return proj.fromSchema.includes(":") && !proj.fromSchema.startsWith("#/");
}

export function getUpstreamName(proj: Projection): string {
  const idx = proj.fromSchema.indexOf(":");
  return idx > 0 ? proj.fromSchema.slice(0, idx) : "";
}

export function getUpstreamSchemaName(proj: Projection): string {
  const idx = proj.fromSchema.indexOf(":");
  return idx > 0 ? proj.fromSchema.slice(idx + 1) : proj.fromSchema;
}

export function extractSchemaName(ref: string): string {
  if (ref.startsWith("#/components/schemas/")) {
    return ref.slice("#/components/schemas/".length);
  }
  if (ref.startsWith("#/x-portloom/types/")) {
    return ref.slice("#/x-portloom/types/".length);
  }
  const idx = ref.indexOf(":");
  return idx > 0 ? ref.slice(idx + 1) : ref;
}

export function resolveSchemaRef(doc: SpecDocument, ref: string): PortableSchema | null {
  if (ref === "") {
    return null;
  }
  if (ref.startsWith("#/components/schemas/")) {
    return doc.componentSchemas.get(ref.slice("#/components/schemas/".length)) ?? null;
  }
  if (ref.startsWith("#/x-portloom/types/")) {
    return doc.extension.types.get(ref.slice("#/x-portloom/types/".length)) ?? null;
  }
  const colonIdx = ref.indexOf(":");
  if (colonIdx > 0) {
    const up = doc.upstreamDocuments.get(ref.slice(0, colonIdx));
    return up?.componentSchemas.get(ref.slice(colonIdx + 1)) ?? null;
  }
  return doc.componentSchemas.get(ref) ?? doc.extension.types.get(ref) ?? null;
}

export function isTerminalState(state: SliceState | null, value: string): boolean {
  return state ? state.terminal.includes(value) : false;
}

export function isDecisionFlow(flow: FlowDefinition): boolean {
  return flow.decide !== "";
}

export function hasStateIn(flow: FlowDefinition): boolean {
  return flow.when.stateIn.length > 0;
}

export function effectiveOutcome(flow: FlowDefinition): FlowOutcome {
  return flow.outcome ?? { toState: "", mutator: "", commit: "none", emit: [] };
}

export function isCreationFlow(flow: FlowDefinition, state: SliceState | null): boolean {
  const outcome = effectiveOutcome(flow);
  if (!hasStateIn(flow) && outcome.commit === "insert") {
    return true;
  }
  return Boolean(
    state &&
      !hasStateIn(flow) &&
      outcome.toState === state.initial &&
      outcome.commit !== "none",
  );
}

export function flowContainsState(flow: FlowDefinition, state: string): boolean {
  return flow.when.stateIn.includes(state);
}
