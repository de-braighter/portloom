import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isMap, isPair, isScalar, isSeq, parseDocument, type Document, type YAMLMap, type YAMLSeq } from "yaml";
import { parseIsoDurationMs } from "./duration.js";
import {
  emptyProjection,
  parseFlowRef,
  resolveSchemaRef,
  type Channel,
  type CommitMode,
  type ContextSlot,
  type DefaultSort,
  type DocumentBinding,
  type EmitStep,
  type Extension,
  type FlowDefinition,
  type FlowOutcome,
  type HttpBinding,
  type HttpOp,
  type LoadStep,
  type MessageTrigger,
  type PathOperation,
  type PortableSchema,
  type Projection,
  type RelationalBinding,
  type RelationalChildTable,
  type RelationalColumnRule,
  type ResiliencePolicy,
  type Slice,
  type SpecDocument,
  type TimerTrigger,
  type Triggers,
  type TriggerTarget,
  type Upstream,
  type UpstreamDocument,
  type UpstreamOperation,
} from "./model.js";

export function parseSpecFile(filePath: string): SpecDocument {
  const content = readFileSync(filePath, "utf8");
  return parseSpecText(content, dirname(filePath));
}

export function parseSpecText(yamlText: string, baseDir = ""): SpecDocument {
  const parsed = parseDocument(yamlText);
  if (parsed.errors.length > 0) {
    throw new Error(`parse yaml: ${parsed.errors[0]?.message ?? "unknown yaml error"}`);
  }
  const root = parsed.contents;
  if (!isMap(root)) {
    throw new Error("root OpenAPI document must be a mapping");
  }
  const rawObj = parsed.toJS();
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    throw new Error("root OpenAPI document must be an object");
  }
  const raw = rawObj as Record<string, unknown>;
  const info = isRecord(raw.info) ? raw.info : null;

  const doc: SpecDocument = {
    openApi: typeof raw.openapi === "string" ? raw.openapi : "",
    title: typeof info?.title === "string" ? info.title : "",
    version: typeof info?.version === "string" ? info.version : "",
    extension: emptyExtension(),
    componentSchemas: new Map(),
    componentOrder: [],
    pathOperations: [],
    upstreamDocuments: new Map(),
    raw,
  };

  const componentsNode = getMap(root, "components");
  const schemasNode = componentsNode ? getMap(componentsNode, "schemas") : null;
  if (schemasNode) {
    for (const pair of schemasNode.items) {
      if (!isPair(pair)) continue;
      const name = scalarString(pair.key);
      const schema = parseSchemaNode(pair.value);
      if (name && schema) {
        doc.componentSchemas.set(name, schema);
        doc.componentOrder.push(name);
      }
    }
  }

  const extNode = getMap(root, "x-portloom");
  if (!extNode) {
    throw new Error("missing required 'x-portloom' root extension");
  }
  doc.extension = parseExtensionNode(parsed, extNode);

  for (const [name, upstream] of doc.extension.upstreams) {
    if (!upstream.spec) continue;
    const upPath = isAbsolute(upstream.spec) || !baseDir ? upstream.spec : join(baseDir, upstream.spec);
    doc.upstreamDocuments.set(name, parseUpstreamFile(upPath));
  }

  const globalSecurityNode = getSeq(root, "security");
  const pathsNode = getMap(root, "paths");
  if (pathsNode) {
    for (const pathPair of pathsNode.items) {
      if (!isPair(pathPair)) continue;
      const pathPattern = scalarString(pathPair.key);
      if (!pathPattern || !isMap(pathPair.value)) continue;
      const sharedParams = parsePathParams(getSeq(pathPair.value, "parameters"));
      for (const opPair of pathPair.value.items) {
        if (!isPair(opPair)) continue;
        const methodKey = scalarString(opPair.key).toLowerCase();
        if (!["get", "post", "put", "patch", "delete"].includes(methodKey)) continue;
        if (!isMap(opPair.value)) continue;
        const opExtNode = getMap(opPair.value, "x-portloom");
        if (!opExtNode) continue;
        const pathOp = parsePathOperation(
          parsed,
          pathPattern,
          methodKey.toUpperCase(),
          opPair.value,
          opExtNode,
          sharedParams,
          globalSecurityNode,
          doc,
        );
        doc.pathOperations.push(pathOp);
      }
    }
  }

  return doc;
}

function emptyExtension(): Extension {
  return {
    version: "",
    context: new Map(),
    types: new Map(),
    typeOrder: [],
    templates: new Map(),
    upstreams: new Map(),
    channels: new Map(),
    slices: new Map(),
    sliceOrder: [],
    triggers: { messages: [], timers: [] },
  };
}

function parseExtensionNode(yamlDoc: Document, node: YAMLMap): Extension {
  const ext = emptyExtension();
  ext.version = getString(node, "version");

  const contextNode = getMap(node, "context");
  if (contextNode) {
    for (const pair of contextNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const name = scalarString(pair.key);
      const req = getBool(pair.value, "required");
      const slot: ContextSlot = {
        name,
        schema: parseSchemaNode(pair.value.get("schema", true)),
        source: getString(pair.value, "source"),
        providerHook: getString(pair.value, "providerHook"),
        required: req ?? true,
      };
      ext.context.set(name, slot);
    }
  }

  const typesNode = getMap(node, "types");
  if (typesNode) {
    for (const pair of typesNode.items) {
      if (!isPair(pair)) continue;
      const name = scalarString(pair.key);
      const schema = parseSchemaNode(pair.value);
      if (name && schema) {
        ext.types.set(name, schema);
        ext.typeOrder.push(name);
      }
    }
  }

  const tplNode = getMap(node, "templates");
  if (tplNode) {
    for (const pair of tplNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const name = scalarString(pair.key);
      ext.templates.set(name, parseFlowNode(yamlDoc, name, pair.value));
    }
  }

  const upNode = getMap(node, "upstreams");
  if (upNode) {
    for (const pair of upNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const name = scalarString(pair.key);
      const upstream: Upstream = {
        name,
        spec: getString(pair.value, "spec"),
        authProfile: getString(pair.value, "authProfile"),
        resilience: parseResilience(getMap(pair.value, "resilience")),
      };
      ext.upstreams.set(name, upstream);
    }
  }

  const chNode = getMap(node, "channels");
  if (chNode) {
    for (const pair of chNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const name = scalarString(pair.key);
      const channel: Channel = {
        name,
        kind: getString(pair.value, "kind"),
        envelope: getString(pair.value, "envelope") || "cloudevents-1.0",
        guaranteed: getString(pair.value, "guaranteed") || "outbox",
      };
      ext.channels.set(name, channel);
    }
  }

  const slicesNode = getMap(node, "slices");
  if (slicesNode) {
    for (const pair of slicesNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const name = scalarString(pair.key);
      ext.slices.set(name, parseSliceNode(yamlDoc, name, pair.value));
      ext.sliceOrder.push(name);
    }
  }

  const triggersNode = getMap(node, "triggers");
  if (triggersNode) {
    ext.triggers = parseTriggersNode(yamlDoc, triggersNode);
  }

  return ext;
}

function parseSliceNode(yamlDoc: Document, name: string, node: YAMLMap): Slice {
  const sl: Slice = {
    name,
    key: getString(node, "key") || "id",
    templates: getStringArray(node, "templates"),
    model: parseProjectionNode(yamlDoc, getMap(node, "model")),
    relational: null,
    document: null,
    http: null,
    state: null,
    flows: new Map(),
    flowOrder: [],
  };

  const bindingNode = getMap(node, "binding");
  if (bindingNode) {
    const relNode = getMap(bindingNode, "relational");
    const docNode = getMap(bindingNode, "document");
    const httpNode = getMap(bindingNode, "http");
    if (relNode) {
      sl.relational = parseRelationalBinding(relNode);
    } else if (docNode) {
      sl.document = parseDocumentBinding(yamlDoc, docNode);
    } else if (httpNode) {
      sl.http = parseHttpBinding(yamlDoc, httpNode);
    }
  }

  const stateNode = getMap(node, "state");
  if (stateNode) {
    sl.state = {
      field: getString(stateNode, "field"),
      initial: getString(stateNode, "initial"),
      terminal: getStringArray(stateNode, "terminal"),
    };
  }

  const flowsNode = getMap(node, "flows");
  if (flowsNode) {
    for (const pair of flowsNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const fname = scalarString(pair.key);
      sl.flows.set(fname, parseFlowNode(yamlDoc, fname, pair.value));
      sl.flowOrder.push(fname);
    }
  }

  return sl;
}

function parseProjectionNode(yamlDoc: Document, node: YAMLMap | null): Projection {
  const proj = emptyProjection();
  if (!node) return proj;
  proj.fromSchema = getString(node, "fromSchema");
  proj.include = getStringArray(node, "include");
  proj.exclude = getStringArray(node, "exclude");
  proj.traits = getStringArray(node, "traits");

  const addNode = getMap(node, "addFields");
  if (addNode) {
    for (const pair of addNode.items) {
      if (!isPair(pair)) continue;
      const fname = scalarString(pair.key);
      const schema = parseSchemaNode(pair.value);
      if (fname && schema) {
        proj.addFields.set(fname, schema);
        proj.addOrder.push(fname);
      }
    }
  }

  const mapNode = getMap(node, "map");
  if (mapNode) {
    for (const pair of mapNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const target = scalarString(pair.key);
      const defRaw: unknown = pair.value.get("defaultValue", true);
      let defaultValue: unknown = undefined;
      if (isScalar(defRaw)) {
        defaultValue = defRaw.value;
      } else if (isMap(defRaw) || isSeq(defRaw)) {
        defaultValue = defRaw.toJS(yamlDoc);
      }
      proj.map.set(target, {
        target,
        from: getString(pair.value, "from"),
        fields: getStringArray(pair.value, "fields"),
        ignore: getBool(pair.value, "ignore") ?? false,
        defaultValue,
        converterHook: getString(pair.value, "converterHook"),
      });
    }
  }

  return proj;
}

function parseRelationalBinding(node: YAMLMap): RelationalBinding {
  const binding: RelationalBinding = {
    table: getString(node, "table"),
    primaryKey: getString(node, "primaryKey") || "id",
    optimisticLockEnabled: true,
    optimisticLockColumn: "version",
    columns: new Map(),
    children: new Map(),
    childOrder: [],
  };

  const lockNode = node.get("optimisticLock", true);
  if (isScalar(lockNode)) {
    if (typeof lockNode.value === "boolean") {
      binding.optimisticLockEnabled = lockNode.value;
      if (!lockNode.value) {
        binding.optimisticLockColumn = "";
      }
    } else if (typeof lockNode.value === "string" && lockNode.value !== "") {
      binding.optimisticLockEnabled = true;
      binding.optimisticLockColumn = lockNode.value;
    }
  }

  const colsNode = getMap(node, "columns");
  if (colsNode) {
    for (const pair of colsNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const key = scalarString(pair.key);
      const rule: RelationalColumnRule = {
        column: getString(pair.value, "column"),
        references: getString(pair.value, "references"),
        length: getInt(pair.value, "length"),
        precision: getInt(pair.value, "precision"),
        scale: getInt(pair.value, "scale"),
        nullable: getBool(pair.value, "nullable"),
        unique: getBool(pair.value, "unique"),
        converterHook: getString(pair.value, "converterHook"),
      };
      binding.columns.set(key, rule);
    }
  }

  const chNode = getMap(node, "children");
  if (chNode) {
    for (const pair of chNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const key = scalarString(pair.key);
      const child: RelationalChildTable = {
        fieldName: key,
        table: getString(pair.value, "table"),
        foreignKey: getString(pair.value, "foreignKey"),
        orderBy: getString(pair.value, "orderBy"),
      };
      binding.children.set(key, child);
      binding.childOrder.push(key);
    }
  }

  return binding;
}

function parseDocumentBinding(yamlDoc: Document, node: YAMLMap): DocumentBinding {
  const upcasters = new Map<number, string>();
  const upNode = getMap(node, "upcasters");
  if (upNode) {
    for (const pair of upNode.items) {
      if (!isPair(pair)) continue;
      const ver = Number.parseInt(scalarString(pair.key), 10);
      if (Number.isFinite(ver)) {
        upcasters.set(ver, scalarString(pair.value));
      }
    }
  }
  return {
    collection: getString(node, "collection"),
    documentId: getString(node, "documentId") || "id",
    partitionKey: getString(node, "partitionKey"),
    optimisticLock: getBool(node, "optimisticLock") ?? true,
    schemaVersion: getInt(node, "schemaVersion") ?? 1,
    upcasters,
    ttlField: getString(node, "ttlField"),
    projection: parseProjectionNode(yamlDoc, getMap(node, "projection")),
  };
}

function parseHttpBinding(yamlDoc: Document, node: YAMLMap): HttpBinding {
  const ttlRaw = getString(node, "cacheTtl");
  const binding: HttpBinding = {
    upstream: getString(node, "upstream"),
    cacheTtlMs: ttlRaw ? parseIsoDurationMs(ttlRaw) : 0,
    errorHook: getString(node, "errorHook"),
    ops: new Map(),
    opOrder: [],
  };
  const opsNode = getMap(node, "ops");
  if (opsNode) {
    for (const pair of opsNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const name = scalarString(pair.key);
      const op: HttpOp = {
        name,
        operationId: getString(pair.value, "operationId"),
        method: getString(pair.value, "method").toUpperCase(),
        path: getString(pair.value, "path"),
        idempotencyKeyFrom: getString(pair.value, "idempotencyKeyFrom"),
        request: parseProjectionNode(yamlDoc, getMap(pair.value, "request")),
        response: parseProjectionNode(yamlDoc, getMap(pair.value, "response")),
      };
      binding.ops.set(name, op);
      binding.opOrder.push(name);
    }
  }
  return binding;
}

function parseFlowNode(yamlDoc: Document, name: string, node: YAMLMap): FlowDefinition {
  const flow: FlowDefinition = {
    name,
    input: parseProjectionNode(yamlDoc, getMap(node, "input")),
    when: { stateIn: [], guards: [], blockedReason: "" },
    load: new Map(),
    loadOrder: [],
    decide: getString(node, "decide"),
    on: new Map(),
    onOrder: [],
    outcome: null,
    outOverrideHook: getString(node, "outOverrideHook"),
  };

  const whenNode = getMap(node, "when");
  if (whenNode) {
    flow.when = {
      stateIn: getStringArray(whenNode, "stateIn"),
      guards: getStringArray(whenNode, "guards"),
      blockedReason: getString(whenNode, "blockedReason"),
    };
  }

  const loadNode = getMap(node, "load");
  if (loadNode) {
    for (const pair of loadNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const slot = scalarString(pair.key);
      const step: LoadStep = {
        slot,
        call: parseFlowRef(getString(pair.value, "call")),
        inputFrom: getString(pair.value, "inputFrom"),
        required: getBool(pair.value, "required") ?? true,
      };
      flow.load.set(slot, step);
      flow.loadOrder.push(slot);
    }
  }

  const onNode = getMap(node, "on");
  if (onNode) {
    for (const pair of onNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const key = scalarString(pair.key);
      flow.on.set(key, parseOutcomeNode(yamlDoc, pair.value));
      flow.onOrder.push(key);
    }
  }

  const outcomeNode = getMap(node, "outcome");
  if (outcomeNode) {
    flow.outcome = parseOutcomeNode(yamlDoc, outcomeNode);
  }

  return flow;
}

function parseOutcomeNode(yamlDoc: Document, node: YAMLMap): FlowOutcome {
  const rawCommit = getString(node, "commit") || "none";
  const emit: EmitStep[] = [];
  const emitSeq = getSeq(node, "emit");
  if (emitSeq) {
    for (const item of emitSeq.items) {
      if (!isMap(item)) continue;
      emit.push({
        channel: getString(item, "channel"),
        eventType: getString(item, "eventType"),
        orderingKeyFrom: getString(item, "orderingKeyFrom") || "id",
        projection: parseProjectionNode(yamlDoc, getMap(item, "projection")),
        projectorHook: getString(item, "projectorHook"),
      });
    }
  }
  return {
    toState: getString(node, "toState"),
    mutator: getString(node, "mutator"),
    commit: rawCommit as CommitMode,
    emit,
  };
}

function parseTriggersNode(yamlDoc: Document, node: YAMLMap): Triggers {
  const messages: MessageTrigger[] = [];
  const msgSeq = getSeq(node, "messages");
  if (msgSeq) {
    for (const item of msgSeq.items) {
      if (!isMap(item)) continue;
      messages.push({
        id: getString(item, "id"),
        channel: getString(item, "channel"),
        eventType: getString(item, "eventType"),
        idempotentBy: getString(item, "idempotentBy") || "eventId",
        resilience: parseResilience(getMap(item, "resilience")),
        deadLetterChannel: getString(item, "deadLetterChannel"),
        target: parseTriggerTarget(yamlDoc, getMap(item, "target")),
      });
    }
  }

  const timers: TimerTrigger[] = [];
  const timerSeq = getSeq(node, "timers");
  if (timerSeq) {
    for (const item of timerSeq.items) {
      if (!isMap(item)) continue;
      const id = getString(item, "id");
      const rawAfter = getString(item, "after");
      const repNode = getMap(item, "repeat");
      timers.push({
        id,
        inStates: getStringArray(item, "inStates"),
        afterMs: rawAfter ? parseIsoDurationMs(rawAfter) : 0,
        hasAfter: rawAfter !== "",
        atField: getString(item, "atField"),
        repeat: repNode
          ? {
              everyMs: parseIsoDurationMs(getString(repNode, "every")),
              maxOccurrences: getInt(repNode, "maxOccurrences"),
            }
          : null,
        target: parseTriggerTarget(yamlDoc, getMap(item, "target")),
      });
    }
  }

  return { messages, timers };
}

function parseTriggerTarget(yamlDoc: Document, node: YAMLMap | null): TriggerTarget {
  if (!node) {
    return { flow: { slice: "", flow: "" }, keyFrom: "", projection: emptyProjection() };
  }
  return {
    flow: parseFlowRef(getString(node, "flow")),
    keyFrom: getString(node, "keyFrom"),
    projection: parseProjectionNode(yamlDoc, getMap(node, "projection")),
  };
}

function parseResilience(node: YAMLMap | null): ResiliencePolicy | null {
  if (!node) return null;
  const rawTimeout = getString(node, "timeout");
  const timeoutMs = rawTimeout ? parseIsoDurationMs(rawTimeout) : 2000;
  const retryNode = getMap(node, "retry");
  if (!retryNode) {
    return { timeoutMs, retry: null };
  }
  const rawInit = getString(retryNode, "initialDelay");
  return {
    timeoutMs,
    retry: {
      maxAttempts: getInt(retryNode, "maxAttempts") ?? 3,
      backoff: getString(retryNode, "backoff") || "exponential-jitter",
      initialDelayMs: rawInit ? parseIsoDurationMs(rawInit) : 200,
    },
  };
}

function parseSchemaNode(node: unknown): PortableSchema | null {
  if (!isMap(node)) return null;
  const schema: PortableSchema = {
    ref: getString(node, "$ref"),
    type: "",
    nullable: false,
    format: getString(node, "format"),
    description: getString(node, "description"),
    enumValues: getStringArray(node, "enum"),
    minimum: getFloat(node, "minimum"),
    maximum: getFloat(node, "maximum"),
    minLength: getInt(node, "minLength"),
    maxLength: getInt(node, "maxLength"),
    minItems: getInt(node, "minItems"),
    maxItems: getInt(node, "maxItems"),
    uniqueItems: getBool(node, "uniqueItems") ?? false,
    pattern: getString(node, "pattern"),
    items: parseSchemaNode(node.get("items", true)),
    required: getStringArray(node, "required"),
    additionalProperties: null,
    properties: new Map(),
    propertyOrder: [],
    fromPath: "",
    converterHook: "",
    filter: null,
  };

  const typeNode = node.get("type", true);
  if (isScalar(typeNode) && typeof typeNode.value === "string") {
    schema.type = typeNode.value;
    if (schema.type === "null") {
      schema.nullable = true;
    }
  } else if (isSeq(typeNode)) {
    for (const elem of typeNode.items) {
      const val = scalarString(elem);
      if (val === "null") {
        schema.nullable = true;
      } else if (schema.type === "" && val !== "") {
        schema.type = val;
      }
    }
  }

  const apNode = node.get("additionalProperties", true);
  if (isScalar(apNode) && typeof apNode.value === "boolean") {
    schema.additionalProperties = apNode.value;
  } else if (isMap(apNode)) {
    schema.additionalProperties = parseSchemaNode(apNode);
  }

  const propsNode = getMap(node, "properties");
  if (propsNode) {
    for (const pair of propsNode.items) {
      if (!isPair(pair)) continue;
      const propName = scalarString(pair.key);
      const propSchema = parseSchemaNode(pair.value);
      if (propName && propSchema) {
        schema.properties.set(propName, propSchema);
        schema.propertyOrder.push(propName);
      }
    }
  }

  const pExt = getMap(node, "x-portloom");
  if (pExt) {
    schema.fromPath = getString(pExt, "from");
    schema.converterHook = getString(pExt, "converterHook");
    const fNode = getMap(pExt, "filter");
    if (fNode) {
      schema.filter = {
        field: getString(fNode, "field"),
        op: getString(fNode, "op"),
        predicateHook: getString(fNode, "predicateHook"),
      };
    }
  }

  return schema;
}

function parseUpstreamFile(filePath: string): UpstreamDocument {
  const parsed = parseDocument(readFileSync(filePath, "utf8"));
  if (parsed.errors.length > 0) {
    throw new Error(`parse upstream yaml ${filePath}: ${parsed.errors[0]?.message ?? "error"}`);
  }
  const root = parsed.contents;
  const operationsById = new Map<string, UpstreamOperation>();
  const componentSchemas = new Map<string, PortableSchema>();

  if (isMap(root)) {
    const pathsNode = getMap(root, "paths");
    if (pathsNode) {
      for (const pathPair of pathsNode.items) {
        if (!isPair(pathPair) || !isMap(pathPair.value)) continue;
        const p = scalarString(pathPair.key);
        for (const opPair of pathPair.value.items) {
          if (!isPair(opPair) || !isMap(opPair.value)) continue;
          const opId = getString(opPair.value, "operationId");
          if (opId) {
            operationsById.set(opId, {
              operationId: opId,
              method: scalarString(opPair.key).toUpperCase(),
              path: p,
            });
          }
        }
      }
    }
    const compNode = getMap(root, "components");
    const schemasNode = compNode ? getMap(compNode, "schemas") : null;
    if (schemasNode) {
      for (const pair of schemasNode.items) {
        if (!isPair(pair)) continue;
        const name = scalarString(pair.key);
        const schema = parseSchemaNode(pair.value);
        if (name && schema) {
          componentSchemas.set(name, schema);
        }
      }
    }
  }

  return { operationsById, componentSchemas };
}

function parsePathOperation(
  yamlDoc: Document,
  pathPattern: string,
  method: string,
  opNode: YAMLMap,
  opExtNode: YAMLMap,
  sharedParams: Map<string, PortableSchema>,
  globalSecurityNode: YAMLSeq | null,
  doc: SpecDocument,
): PathOperation {
  const dsNode = getMap(opExtNode, "defaultSort");
  let defaultSort: DefaultSort | null = null;
  if (dsNode) {
    const dir = getString(dsNode, "direction").toUpperCase();
    defaultSort = {
      field: getString(dsNode, "field"),
      direction: dir === "DESC" ? "DESC" : "ASC",
    };
  }

  const pathParamSchemas = new Map<string, PortableSchema>(sharedParams);
  for (const [k, v] of parsePathParams(getSeq(opNode, "parameters"))) {
    pathParamSchemas.set(k, v);
  }

  const secNode = getSeq(opNode, "security") ?? globalSecurityNode;
  const requiredScopes: string[] = [];
  let hasSecurity = false;
  if (secNode && secNode.items.length > 0) {
    hasSecurity = true;
    for (const req of secNode.items) {
      if (!isMap(req)) continue;
      for (const pair of req.items) {
        if (!isPair(pair) || !isSeq(pair.value)) continue;
        for (const s of pair.value.items) {
          const scope = scalarString(s);
          if (scope) requiredScopes.push(scope);
        }
      }
    }
  }

  let requestRequired = false;
  let requestSchemaRef = "";
  const rbNode = getMap(opNode, "requestBody");
  if (rbNode) {
    requestRequired = getBool(rbNode, "required") ?? false;
    const contentNode = getMap(rbNode, "content");
    const jsonNode = contentNode ? getMap(contentNode, "application/json") : null;
    const schemaNode = jsonNode ? getMap(jsonNode, "schema") : null;
    if (schemaNode) {
      requestSchemaRef = getString(schemaNode, "$ref");
    }
  }

  let successStatus = 200;
  let responseSchemaRef = "";
  const respNode = getMap(opNode, "responses");
  if (respNode) {
    const statuses: Array<{ code: number; node: YAMLMap }> = [];
    for (const pair of respNode.items) {
      if (!isPair(pair) || !isMap(pair.value)) continue;
      const code = Number.parseInt(scalarString(pair.key), 10);
      if (Number.isFinite(code) && code >= 200 && code < 300) {
        statuses.push({ code, node: pair.value });
      }
    }
    statuses.sort((a, b) => a.code - b.code);
    const chosen = statuses[0];
    if (chosen) {
      successStatus = chosen.code;
      const contentNode = getMap(chosen.node, "content");
      const jsonNode = contentNode ? getMap(contentNode, "application/json") : null;
      const schemaNode = jsonNode ? getMap(jsonNode, "schema") : null;
      if (schemaNode) {
        responseSchemaRef = getString(schemaNode, "$ref");
      }
    }
  }

  const searchFilterSchemas = new Map<string, PortableSchema>();
  if (requestSchemaRef) {
    const reqSchema = resolveSchemaRef(doc, requestSchemaRef);
    if (reqSchema) {
      for (const [k, v] of reqSchema.properties) {
        searchFilterSchemas.set(k, v);
      }
    }
  }

  const rawOp = opNode.toJS(yamlDoc);
  return {
    path: pathPattern,
    method,
    operationId: getString(opNode, "operationId"),
    binding: {
      flow: parseFlowRef(getString(opExtNode, "flow")),
      keyParam: getString(opExtNode, "keyParam") || "id",
      maxPageSize: getInt(opExtNode, "maxPageSize") ?? 100,
      defaultSort,
      includeAllowedFlows: getBool(opExtNode, "includeAllowedFlows") ?? false,
    },
    requiredScopes,
    hasSecurity,
    requestSchemaRef,
    requestRequired,
    responseSchemaRef,
    successStatus,
    pathParamSchemas,
    rawOperation: isRecord(rawOp) ? rawOp : {},
    searchFilterSchemas,
  };
}

function parsePathParams(paramsSeq: YAMLSeq | null): Map<string, PortableSchema> {
  const out = new Map<string, PortableSchema>();
  if (!paramsSeq) return out;
  for (const item of paramsSeq.items) {
    if (!isMap(item) || getString(item, "in") !== "path") continue;
    const name = getString(item, "name");
    const schema = parseSchemaNode(item.get("schema", true));
    if (name && schema) {
      out.set(name, schema);
    }
  }
  return out;
}

function getMap(node: YAMLMap, key: string): YAMLMap | null {
  const value = node.get(key, true);
  return isMap(value) ? value : null;
}

function getSeq(node: YAMLMap, key: string): YAMLSeq | null {
  const value = node.get(key, true);
  return isSeq(value) ? value : null;
}

function scalarString(node: unknown): string {
  if (isScalar(node) && node.value !== null && node.value !== undefined) {
    return String(node.value);
  }
  return "";
}

function getString(node: YAMLMap, key: string): string {
  return scalarString(node.get(key, true));
}

function getBool(node: YAMLMap, key: string): boolean | null {
  const v = node.get(key, true);
  if (isScalar(v) && typeof v.value === "boolean") {
    return v.value;
  }
  return null;
}

function getInt(node: YAMLMap, key: string): number | null {
  const v = node.get(key, true);
  if (isScalar(v) && typeof v.value === "number" && Number.isFinite(v.value)) {
    return Math.trunc(v.value);
  }
  if (isScalar(v) && typeof v.value === "string" && /^-?\d+$/.test(v.value.trim())) {
    return Number.parseInt(v.value.trim(), 10);
  }
  return null;
}

function getFloat(node: YAMLMap, key: string): number | null {
  const v = node.get(key, true);
  if (isScalar(v) && typeof v.value === "number" && Number.isFinite(v.value)) {
    return v.value;
  }
  if (isScalar(v) && typeof v.value === "string" && v.value.trim() !== "") {
    const num = Number.parseFloat(v.value.trim());
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function getStringArray(node: YAMLMap, key: string): string[] {
  const seq = getSeq(node, key);
  if (!seq) return [];
  return seq.items.map(scalarString);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
