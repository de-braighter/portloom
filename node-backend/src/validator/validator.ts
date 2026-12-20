import {
  effectiveSchemaType,
  flowContainsState,
  formatFlowRef,
  getUpstreamName,
  getUpstreamSchemaName,
  isCreationFlow,
  isDecisionFlow,
  isTerminalState,
  isUpstreamSchemaRef,
  resolveSchemaRef,
  type EmitStep,
  type Extension,
  type FlowDefinition,
  type FlowOutcome,
  type FlowRef,
  type HttpOp,
  type PortableSchema,
  type Projection,
  type Slice,
  type SpecDocument,
} from "../spec/model.js";

export interface ValidationIssue {
  code: string;
  pointer: string;
  message: string;
}

export class ValidationReport {
  public readonly issues: ValidationIssue[] = [];

  public add(code: string, pointer: string, message: string): void {
    this.issues.push({ code, pointer, message });
  }

  public isValid(): boolean {
    return this.issues.length === 0;
  }

  public format(): string {
    return this.issues.map((iss) => `[${iss.code}] ${iss.pointer}: ${iss.message}`).join("\n");
  }
}

/**
 * Validates the 7 semantic invariants of x-portloom v1.0 beyond YAML syntax.
 */
export function validateDocument(doc: SpecDocument): ValidationReport {
  const report = new ValidationReport();
  if (doc.extension.version !== "1.0") {
    report.add(
      "UNSUPPORTED_VERSION",
      "#/x-portloom/version",
      `expected version '1.0', got "${doc.extension.version}"`,
    );
  }
  if (doc.extension.slices.size === 0) {
    report.add("EMPTY_SLICES", "#/x-portloom/slices", "at least one slice must be declared");
  }

  checkReferentialIntegrity(doc, report);
  checkFsmReachabilityAndDeadEnds(doc, report);
  checkTimerConsistency(doc, report);
  checkOutcomeBranchPresence(doc, report);
  checkHttpRetryIdempotency(doc, report);
  checkPublicContractLeakGuard(doc, report);
  checkHookSignatureCoherence(doc, report);
  return report;
}

export function checkOutcomeExhaustiveness(
  sliceName: string,
  flowName: string,
  declaredOutcomes: string[],
  yamlOn: Map<string, FlowOutcome>,
): void {
  const declaredSet = new Set(declaredOutcomes);
  const missingInYaml = declaredOutcomes.filter((o) => !yamlOn.has(o)).sort();
  const extraInYaml = [...yamlOn.keys()].filter((k) => !declaredSet.has(k)).sort();
  if (missingInYaml.length > 0 || extraInYaml.length > 0) {
    throw new Error(
      `outcome exhaustiveness violation for ${sliceName}.${flowName}: missingInYaml=[${missingInYaml.join(",")}], extraInYaml=[${extraInYaml.join(",")}]`,
    );
  }
}

export interface ResolvedProjection {
  fields: Map<string, PortableSchema>;
  order: string[];
}

export function resolveProjectionFields(doc: SpecDocument, proj: Projection): ResolvedProjection {
  const fields = new Map<string, PortableSchema>();
  const order: string[] = [];

  if (proj.fromSchema) {
    const base = resolveSchemaRef(doc, proj.fromSchema);
    if (base) {
      const include = new Set(proj.include);
      const exclude = new Set(proj.exclude);
      const keys = base.propertyOrder.length > 0 ? base.propertyOrder : [...base.properties.keys()].sort();
      for (const name of keys) {
        if (include.size > 0 && !include.has(name)) continue;
        if (exclude.has(name)) continue;
        const prop = base.properties.get(name);
        if (prop) {
          fields.set(name, prop);
          order.push(name);
        }
      }
    }
  }

  const addKeys = proj.addOrder.length > 0 ? proj.addOrder : [...proj.addFields.keys()].sort();
  for (const name of addKeys) {
    const schema = proj.addFields.get(name);
    if (!schema) continue;
    if (!fields.has(name)) {
      order.push(name);
    }
    fields.set(name, schema);
  }

  return { fields, order };
}

export function availableFlows(slice: Slice): Set<string> {
  const flows = new Set<string>(slice.flows.keys());
  for (const tpl of slice.templates) {
    if (tpl === "crud.all") {
      for (const verb of ["create", "read", "update", "delete", "search", "upsert"]) {
        flows.add(verb);
      }
    } else if (tpl.startsWith("crud.")) {
      flows.add(tpl.slice("crud.".length));
    } else if (tpl.startsWith("custom.")) {
      flows.add(tpl);
    }
  }
  if (slice.http) {
    for (const opName of slice.http.ops.keys()) {
      flows.add(opName);
    }
  }
  return flows;
}

function checkReferentialIntegrity(doc: SpecDocument, report: ValidationReport): void {
  const ext = doc.extension;
  for (const sliceName of ext.sliceOrder) {
    const sl = ext.slices.get(sliceName);
    if (!sl) continue;
    const base = `#/x-portloom/slices/${sl.name}`;
    checkProjection(doc, sl.model, `${base}/model`, report);

    if (sl.http) {
      if (!ext.upstreams.has(sl.http.upstream)) {
        report.add(
          "INV1_UNKNOWN_UPSTREAM",
          `${base}/binding/http/upstream`,
          `HTTP binding references unknown upstream '${sl.http.upstream}'`,
        );
      } else {
        const upDoc = doc.upstreamDocuments.get(sl.http.upstream);
        for (const opName of sl.http.opOrder) {
          const op = sl.http.ops.get(opName);
          if (!op) continue;
          const opPtr = `${base}/binding/http/ops/${opName}`;
          if (upDoc && op.operationId && !upDoc.operationsById.has(op.operationId)) {
            report.add(
              "INV1_UNKNOWN_UPSTREAM_OPERATION",
              `${opPtr}/operationId`,
              `Upstream '${sl.http.upstream}' does not define operationId '${op.operationId}'`,
            );
          }
          checkProjection(doc, op.request, `${opPtr}/request`, report);
          checkProjection(doc, op.response, `${opPtr}/response`, report);
        }
      }
    }
    if (sl.document) {
      checkProjection(doc, sl.document.projection, `${base}/binding/document/projection`, report);
    }
    for (const fname of sl.flowOrder) {
      const flow = sl.flows.get(fname);
      if (!flow) continue;
      const fBase = `${base}/flows/${fname}`;
      checkProjection(doc, flow.input, `${fBase}/input`, report);
      for (const slot of flow.loadOrder) {
        const step = flow.load.get(slot);
        if (step) {
          checkFlowRefExists(ext, step.call, `${fBase}/load/${slot}/call`, report);
        }
      }
      if (flow.outcome) {
        checkEmits(doc, flow.outcome.emit, `${fBase}/outcome/emit`, report);
      }
      for (const branchKey of flow.onOrder) {
        const branch = flow.on.get(branchKey);
        if (branch) {
          checkEmits(doc, branch.emit, `${fBase}/on/${branchKey}/emit`, report);
        }
      }
    }
  }

  for (const msg of ext.triggers.messages) {
    const base = `#/x-portloom/triggers/messages/${msg.id}`;
    if (!ext.channels.has(msg.channel)) {
      report.add("INV1_UNKNOWN_CHANNEL", `${base}/channel`, `unknown channel '${msg.channel}'`);
    }
    if (msg.deadLetterChannel && !ext.channels.has(msg.deadLetterChannel)) {
      report.add(
        "INV1_UNKNOWN_CHANNEL",
        `${base}/deadLetterChannel`,
        `unknown deadLetterChannel '${msg.deadLetterChannel}'`,
      );
    }
    checkFlowRefExists(ext, msg.target.flow, `${base}/target/flow`, report);
    checkProjection(doc, msg.target.projection, `${base}/target/projection`, report);
  }

  for (const timer of ext.triggers.timers) {
    const base = `#/x-portloom/triggers/timers/${timer.id}`;
    checkFlowRefExists(ext, timer.target.flow, `${base}/target/flow`, report);
    checkProjection(doc, timer.target.projection, `${base}/target/projection`, report);
  }

  for (const pathOp of doc.pathOperations) {
    const base = `#/paths/${pathOp.path}/${pathOp.method.toLowerCase()}/x-portloom`;
    checkFlowRefExists(ext, pathOp.binding.flow, `${base}/flow`, report);
  }
}

function checkProjection(
  doc: SpecDocument,
  proj: Projection,
  pointer: string,
  report: ValidationReport,
): void {
  if (proj.fromSchema) {
    if (isUpstreamSchemaRef(proj)) {
      const upName = getUpstreamName(proj);
      if (!doc.extension.upstreams.has(upName)) {
        report.add("INV1_UNKNOWN_UPSTREAM", `${pointer}/fromSchema`, `unknown upstream '${upName}'`);
      } else {
        const upDoc = doc.upstreamDocuments.get(upName);
        const schemaName = getUpstreamSchemaName(proj);
        if (upDoc && !upDoc.componentSchemas.has(schemaName)) {
          report.add(
            "INV1_UNKNOWN_SCHEMA",
            `${pointer}/fromSchema`,
            `upstream '${upName}' does not define schema '${schemaName}'`,
          );
        }
      }
    } else if (!resolveSchemaRef(doc, proj.fromSchema)) {
      report.add(
        "INV1_UNKNOWN_SCHEMA",
        `${pointer}/fromSchema`,
        `unknown schema '${proj.fromSchema}'`,
      );
    }
  }
  for (const [name, schema] of proj.addFields) {
    checkSchemaRefs(doc, schema, `${pointer}/addFields/${name}`, report);
  }
}

function checkSchemaRefs(
  doc: SpecDocument,
  schema: PortableSchema | null,
  pointer: string,
  report: ValidationReport,
): void {
  if (!schema) return;
  if (schema.ref && !resolveSchemaRef(doc, schema.ref)) {
    report.add("INV1_UNKNOWN_SCHEMA", `${pointer}/$ref`, `unknown schema reference '${schema.ref}'`);
  }
  if (schema.items) {
    checkSchemaRefs(doc, schema.items, `${pointer}/items`, report);
  }
  for (const [name, prop] of schema.properties) {
    checkSchemaRefs(doc, prop, `${pointer}/properties/${name}`, report);
  }
}

function checkFlowRefExists(
  ext: Extension,
  ref: FlowRef,
  pointer: string,
  report: ValidationReport,
): void {
  if (!ref.slice) return;
  const sl = ext.slices.get(ref.slice);
  if (!sl) {
    report.add(
      "INV1_UNKNOWN_SLICE",
      pointer,
      `FlowRef '${formatFlowRef(ref)}' references unknown slice '${ref.slice}'`,
    );
    return;
  }
  if (!availableFlows(sl).has(ref.flow)) {
    report.add(
      "INV1_UNKNOWN_FLOW",
      pointer,
      `slice '${sl.name}' does not define flow '${ref.flow}'`,
    );
  }
}

function checkEmits(
  doc: SpecDocument,
  emits: EmitStep[],
  pointer: string,
  report: ValidationReport,
): void {
  emits.forEach((emit, index) => {
    const ptr = `${pointer}[${index}]`;
    if (!doc.extension.channels.has(emit.channel)) {
      report.add("INV1_UNKNOWN_CHANNEL", `${ptr}/channel`, `unknown channel '${emit.channel}'`);
    }
    checkProjection(doc, emit.projection, `${ptr}/projection`, report);
  });
}

function checkFsmReachabilityAndDeadEnds(doc: SpecDocument, report: ValidationReport): void {
  for (const sliceName of doc.extension.sliceOrder) {
    const sl = doc.extension.slices.get(sliceName);
    if (!sl?.state) continue;
    const base = `#/x-portloom/slices/${sl.name}/state`;
    const allStates = new Set<string>([sl.state.initial, ...sl.state.terminal]);
    const adjacency = new Map<string, string[]>();
    const hasOutgoing = new Set<string>();

    for (const flow of sl.flows.values()) {
      const targets = collectFlowTargets(flow);
      for (const st of flow.when.stateIn) {
        allStates.add(st);
        hasOutgoing.add(st);
        const list = adjacency.get(st) ?? [];
        list.push(...targets);
        adjacency.set(st, list);
      }
      for (const tg of targets) {
        allStates.add(tg);
      }
    }

    for (const timer of doc.extension.triggers.timers) {
      if (timer.target.flow.slice !== sl.name) continue;
      for (const st of timer.inStates) {
        allStates.add(st);
        if (sl.flows.has(timer.target.flow.flow)) {
          hasOutgoing.add(st);
        }
      }
    }

    const reachable = new Set<string>([sl.state.initial]);
    const queue: string[] = [sl.state.initial];
    for (const flow of sl.flows.values()) {
      if (isCreationFlow(flow, sl.state)) {
        for (const target of collectFlowTargets(flow)) {
          if (!reachable.has(target)) {
            reachable.add(target);
            queue.push(target);
          }
        }
      }
    }

    while (queue.length > 0) {
      const curr = queue.shift();
      if (!curr) continue;
      for (const next of adjacency.get(curr) ?? []) {
        if (!reachable.has(next)) {
          reachable.add(next);
          queue.push(next);
        }
      }
    }

    for (const st of [...allStates].sort()) {
      if (!reachable.has(st)) {
        report.add(
          "INV2_FSM_UNREACHABLE_STATE",
          base,
          `state '${st}' in slice '${sl.name}' is unreachable from initial state '${sl.state.initial}'`,
        );
      }
      if (!isTerminalState(sl.state, st) && !hasOutgoing.has(st)) {
        report.add(
          "INV2_FSM_DEAD_END_STATE",
          base,
          `non-terminal state '${st}' in slice '${sl.name}' has no outgoing flow or timer`,
        );
      }
    }
  }
}

function collectFlowTargets(flow: FlowDefinition): string[] {
  const targets: string[] = [];
  if (flow.outcome?.toState) {
    targets.push(flow.outcome.toState);
  }
  for (const branch of flow.on.values()) {
    if (branch.toState) {
      targets.push(branch.toState);
    }
  }
  return targets;
}

function checkTimerConsistency(doc: SpecDocument, report: ValidationReport): void {
  for (const timer of doc.extension.triggers.timers) {
    const sl = doc.extension.slices.get(timer.target.flow.slice);
    if (!sl) continue;
    const base = `#/x-portloom/triggers/timers/${timer.id}`;
    const flow = sl.flows.get(timer.target.flow.flow);
    if (flow && sl.state) {
      for (const st of timer.inStates) {
        if (!flowContainsState(flow, st)) {
          report.add(
            "INV3_TIMER_INVALID_STATE",
            `${base}/inStates`,
            `timer state '${st}' is not in flow '${formatFlowRef(timer.target.flow)}' allowed when.stateIn [${flow.when.stateIn.join(" ")}]`,
          );
        }
      }
    }
    if (timer.atField) {
      const { fields } = resolveProjectionFields(doc, sl.model);
      const fs = resolveFieldPathSchema(doc, fields, timer.atField);
      if (!fs) {
        report.add(
          "INV3_TIMER_UNKNOWN_AT_FIELD",
          `${base}/atField`,
          `timer atField '${timer.atField}' does not exist on slice '${sl.name}'`,
        );
      } else if (fs.format !== "date-time") {
        report.add(
          "INV3_TIMER_INVALID_AT_FIELD_FORMAT",
          `${base}/atField`,
          `timer atField '${timer.atField}' must have format 'date-time' (found "${fs.format}")`,
        );
      }
    }
  }
}

function checkOutcomeBranchPresence(doc: SpecDocument, report: ValidationReport): void {
  for (const sl of doc.extension.slices.values()) {
    for (const flow of sl.flows.values()) {
      if (isDecisionFlow(flow) && flow.on.size === 0) {
        report.add(
          "INV4_EMPTY_DECIDE_OUTCOMES",
          `#/x-portloom/slices/${sl.name}/flows/${flow.name}/on`,
          `decision flow '${sl.name}.${flow.name}' must declare at least one outcome branch under 'on'`,
        );
      }
    }
  }
}

function checkHttpRetryIdempotency(doc: SpecDocument, report: ValidationReport): void {
  for (const sl of doc.extension.slices.values()) {
    if (!sl.http) continue;
    const up = doc.extension.upstreams.get(sl.http.upstream);
    if (!up?.resilience?.retry || up.resilience.retry.maxAttempts <= 1) continue;
    for (const op of sl.http.ops.values()) {
      const method = resolveUpstreamMethod(doc, sl.http.upstream, op);
      if ((method === "POST" || method === "PATCH") && op.idempotencyKeyFrom.trim() === "") {
        report.add(
          "INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY",
          `#/x-portloom/slices/${sl.name}/binding/http/ops/${op.name}`,
          `HTTP operation uses ${method} against retrying upstream '${sl.http.upstream}' without 'idempotencyKeyFrom'`,
        );
      }
    }
  }
}

function checkPublicContractLeakGuard(doc: SpecDocument, report: ValidationReport): void {
  const comp = doc.raw.components;
  if (comp && typeof comp === "object" && !Array.isArray(comp)) {
    const schemas = (comp as Record<string, unknown>).schemas;
    if (schemas !== undefined) {
      scanForPortloomRef(schemas, "#/components/schemas", report);
    }
  }
  if (doc.raw.paths !== undefined) {
    scanForPortloomRef(doc.raw.paths, "#/paths", report);
  }
}

function scanForPortloomRef(value: unknown, pointer: string, report: ValidationReport): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForPortloomRef(item, `${pointer}[${index}]`, report));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "$ref" && typeof v === "string" && v.startsWith("#/x-portloom/")) {
        report.add(
          "INV6_PUBLIC_SCHEMA_LEAK",
          `${pointer}/$ref`,
          `public OpenAPI contract must not reference internal extension schema '${v}'`,
        );
      } else {
        scanForPortloomRef(v, `${pointer}/${k}`, report);
      }
    }
  }
}

function checkHookSignatureCoherence(doc: SpecDocument, report: ValidationReport): void {
  for (const [name, slot] of doc.extension.context) {
    if (!slot.schema || (slot.schema.ref && !resolveSchemaRef(doc, slot.schema.ref))) {
      report.add(
        "INV7_UNRESOLVED_CONTEXT_SCHEMA",
        `#/x-portloom/context/${name}/schema`,
        `context slot '${name}' schema cannot be resolved`,
      );
    }
  }
  for (const sl of doc.extension.slices.values()) {
    const { fields } = resolveProjectionFields(doc, sl.model);
    for (const flow of sl.flows.values()) {
      const basePtr = `#/x-portloom/slices/${sl.name}/flows/${flow.name}/load`;
      for (const step of flow.load.values()) {
        const ptr = `${basePtr}/${step.slot}`;
        if (step.inputFrom && step.inputFrom !== sl.name) {
          const relPath = step.inputFrom.startsWith(`${sl.name}.`)
            ? step.inputFrom.slice(sl.name.length + 1)
            : step.inputFrom;
          if (!resolveFieldPathSchema(doc, fields, relPath)) {
            report.add(
              "INV7_UNRESOLVED_LOAD_INPUT_PATH",
              `${ptr}/inputFrom`,
              `load step inputFrom '${step.inputFrom}' cannot be resolved on slice '${sl.name}'`,
            );
          }
        }
        const target = doc.extension.slices.get(step.call.slice);
        if (target?.model.fromSchema && !resolveSchemaRef(doc, target.model.fromSchema)) {
          report.add(
            "INV7_UNRESOLVED_CALL_RESPONSE",
            `${ptr}/call`,
            `target slice '${target.name}' model schema cannot be resolved`,
          );
        }
      }
    }
  }
}

function resolveFieldPathSchema(
  doc: SpecDocument,
  rootFields: Map<string, PortableSchema>,
  path: string,
): PortableSchema | null {
  const parts = path.split(".");
  let curr: PortableSchema | null = rootFields.get(parts[0] ?? "") ?? null;
  for (let i = 1; i < parts.length && curr; i++) {
    if (curr.ref) curr = resolveSchemaRef(doc, curr.ref);
    if (!curr) return null;
    if (effectiveSchemaType(curr) === "array" && curr.items) {
      curr = curr.items.ref ? resolveSchemaRef(doc, curr.items.ref) : curr.items;
    }
    if (!curr) return null;
    curr = curr.properties.get(parts[i] ?? "") ?? null;
  }
  if (curr?.ref) {
    return resolveSchemaRef(doc, curr.ref);
  }
  return curr;
}

function resolveUpstreamMethod(doc: SpecDocument, upstreamName: string, op: HttpOp): string {
  if (op.method) return op.method.toUpperCase();
  if (op.operationId) {
    const upOp = doc.upstreamDocuments.get(upstreamName)?.operationsById.get(op.operationId);
    if (upOp) return upOp.method.toUpperCase();
  }
  return "";
}
