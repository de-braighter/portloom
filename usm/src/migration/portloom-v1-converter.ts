import type { JsonObj } from "../kernel/skeleton-types.js";

export interface PortloomV1MigrationResult {
  readonly sanitizedOpenApi: JsonObj;
  readonly backendModules: Readonly<Record<string, JsonObj>>;
  readonly frontendModules: Readonly<Record<string, JsonObj>>;
}

function toPascalCase(s: string): string {
  return s
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

function toScreamingSnake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .toUpperCase();
}

export function migratePortloomV1(input: {
  readonly openApiV1: JsonObj;
  readonly uiPortloomV1?: JsonObj;
  readonly contractAlias?: string;
  readonly contractFileName?: string;
}): PortloomV1MigrationResult {
  const contractAlias = input.contractAlias ?? "api";
  const contractFileName = input.contractFileName ?? "./openapi.clean.yaml";
  const rawOpenApi = structuredClone(input.openApiV1);
  const xPortloom = (rawOpenApi["x-portloom"] as JsonObj | undefined) ?? {};
  delete rawOpenApi["x-portloom"];

  const xTypes = (xPortloom["types"] as JsonObj | undefined) ?? {};

  // 1. Collect per-operation x-portloom bindings & security scopes, then strip x-portloom from paths
  interface OpFlowMeta {
    readonly operationId: string;
    readonly slice: string;
    readonly flow: string;
    readonly scopes: readonly string[];
    readonly hasRequestBody: boolean;
  }
  const opFlows: OpFlowMeta[] = [];
  const paths = (rawOpenApi["paths"] as JsonObj | undefined) ?? {};

  for (const pathItemVal of Object.values(paths)) {
    const pathItem = pathItemVal as JsonObj;
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      const op = pathItem[method] as JsonObj | undefined;
      if (!op) continue;
      const opId = typeof op["operationId"] === "string" ? op["operationId"] : undefined;
      const opExt = op["x-portloom"] as JsonObj | undefined;
      delete op["x-portloom"];

      if (opId && typeof opExt?.["flow"] === "string") {
        const [slice, flow] = opExt["flow"].split(".") as [string, string];
        const scopes: string[] = [];
        if (Array.isArray(op["security"])) {
          for (const secObj of op["security"] as readonly JsonObj[]) {
            for (const list of Object.values(secObj)) {
              if (Array.isArray(list)) {
                for (const sc of list) if (typeof sc === "string") scopes.push(sc);
              }
            }
          }
        }
        opFlows.push({
          operationId: opId,
          slice,
          flow,
          scopes,
          hasRequestBody: Boolean(op["requestBody"])
        });
      }
    }
  }

  // Strip any remaining nested x-portloom vendor extensions inside components.schemas.*
  stripVendorExtensionsDeep(rawOpenApi);

  // 2. Build USM BackendModules for each relational slice in x-portloom.slices
  const backendModules: Record<string, JsonObj> = {};
  const rawSlices = (xPortloom["slices"] as JsonObj | undefined) ?? {};
  const rawTriggers = (xPortloom["triggers"] as JsonObj | undefined) ?? {};
  const rawTimers = (rawTriggers["timers"] as readonly JsonObj[] | undefined) ?? [];

  for (const [sliceName, sliceVal] of Object.entries(rawSlices)) {
    const slice = sliceVal as JsonObj;
    const binding = (slice["binding"] as JsonObj | undefined) ?? {};
    const rel = binding["relational"] as JsonObj | undefined;
    if (!rel) continue; // HTTP proxy slices become contracts in USM

    const aggName = toPascalCase(sliceName);
    const modelSpec = (slice["model"] as JsonObj | undefined) ?? {};
    const fromSchema = String(modelSpec["fromSchema"] ?? `${aggName}Dto`);
    const lockCol = String(rel["optimisticLock"] ?? "version");
    ensureDtoAffordanceAndVersionFields(rawOpenApi, fromSchema, "_allowedFlows", lockCol);
    const excludes = Array.isArray(modelSpec["exclude"])
      ? [...(modelSpec["exclude"] as readonly string[])]
      : [];
    for (const metaField of ["_allowedFlows", "_blockedFlows", lockCol]) {
      if (!excludes.includes(metaField)) excludes.push(metaField);
    }

    const extendFields: JsonObj = {};
    const addFields = (modelSpec["addFields"] as JsonObj | undefined) ?? {};
    for (const [fName, fSpecVal] of Object.entries(addFields)) {
      const fSpec = fSpecVal as JsonObj;
      if (typeof fSpec["$ref"] === "string" && fSpec["$ref"].startsWith("#/x-portloom/types/")) {
        const tName = fSpec["$ref"].slice("#/x-portloom/types/".length);
        const resolvedType = (xTypes[tName] as JsonObj | undefined) ?? { type: "object" };
        // Normalize custom format: decimal -> string/number for JSON Schema Draft 2020-12 compatibility
        extendFields[fName] = sanitizePortableType(resolvedType);
      } else {
        extendFields[fName] = sanitizePortableType(fSpec);
      }
    }

    const stateSpec = (slice["state"] as JsonObj | undefined) ?? {};
    const stateField = typeof stateSpec["field"] === "string" ? stateSpec["field"] : "status";
    const initialState = typeof stateSpec["initial"] === "string" ? stateSpec["initial"] : "ACTIVE";
    const terminalSet = new Set(
      Array.isArray(stateSpec["terminal"]) ? (stateSpec["terminal"] as readonly string[]) : []
    );

    const allStates = new Set<string>([initialState, ...terminalSet]);
    const rawFlows = (slice["flows"] as JsonObj | undefined) ?? {};
    const commands: JsonObj = {};
    const outboxEvents: JsonObj = {};
    const accessPolicies: JsonObj = {};
    const openapiBindings: JsonObj = {};

    const sliceOps = opFlows.filter((o) => o.slice === sliceName);
    const opByFlow = new Map(sliceOps.map((o) => [o.flow, o]));

    let createCommandBlock: JsonObj | undefined;
    const transitionsByState: Record<string, JsonObj> = {};

    for (const [flowName, flowVal] of Object.entries(rawFlows)) {
      const flow = flowVal as JsonObj;
      const when = (flow["when"] as JsonObj | undefined) ?? {};
      const outcome = (flow["outcome"] as JsonObj | undefined);
      const onBranches = (flow["on"] as JsonObj | undefined);
      const matchedOp = opByFlow.get(flowName);

      let policyName: string | undefined;
      if (matchedOp && matchedOp.scopes.length > 0) {
        policyName = `can_${flowName}`;
        accessPolicies[policyName] =
          matchedOp.scopes.length === 1
            ? { in: [matchedOp.scopes[0], { var: "principal.roles" }] }
            : {
                or: matchedOp.scopes.map((sc) => ({
                  in: [sc, { var: "principal.roles" }]
                }))
              };
      }

      if (outcome?.["commit"] === "insert") {
        const targetSt = String(outcome["toState"] ?? initialState);
        allStates.add(targetSt);
        const cmdName = toPascalCase(flowName);
        if (matchedOp) {
          commands[cmdName] = { $fromOperation: `${contractAlias}.${matchedOp.operationId}` };
          openapiBindings[`${contractAlias}.${matchedOp.operationId}`] = {
            aggregate: aggName,
            kind: "create"
          };
        } else {
          commands[cmdName] = { schema: { type: "object", properties: {} } };
        }
        const emitEvent = registerOutboxEmit(outcome["emit"], outboxEvents);
        createCommandBlock = {
          command: cmdName,
          ...(policyName ? { accessPolicy: policyName } : {}),
          ...(emitEvent ? { emitEvent } : {})
        };
        continue;
      }

      const stateIn = Array.isArray(when["stateIn"])
        ? (when["stateIn"] as readonly string[])
        : [initialState];
      for (const s of stateIn) allStates.add(s);

      // Single-outcome flow vs multi-branch 'on' decision flow
      if (outcome) {
        const toState = String(outcome["toState"] ?? stateIn[0]!);
        allStates.add(toState);
        const intent = toScreamingSnake(flowName);
        const emitEvent = registerOutboxEmit(outcome["emit"], outboxEvents);

        let cmdName: string | undefined;
        if (matchedOp?.hasRequestBody) {
          cmdName = toPascalCase(flowName);
          commands[cmdName] = { $fromOperation: `${contractAlias}.${matchedOp.operationId}` };
        }
        if (matchedOp) {
          openapiBindings[`${contractAlias}.${matchedOp.operationId}`] = {
            aggregate: aggName,
            kind: "transition",
            transitionIntent: intent
          };
        }

        for (const fromSt of stateIn) {
          transitionsByState[fromSt] ??= {};
          transitionsByState[fromSt]![intent] = {
            target: toState,
            ...(cmdName ? { command: cmdName } : {}),
            ...(policyName ? { accessPolicy: policyName } : {}),
            ...(emitEvent ? { emitEvent } : {})
          };
        }
      } else if (onBranches) {
        for (const [branchKey, brVal] of Object.entries(onBranches)) {
          const br = brVal as JsonObj;
          const toState = String(br["toState"] ?? stateIn[0]!);
          allStates.add(toState);
          const intent = toScreamingSnake(`${flowName}_${branchKey}`);
          const emitEvent = registerOutboxEmit(br["emit"], outboxEvents);
          for (const fromSt of stateIn) {
            transitionsByState[fromSt] ??= {};
            transitionsByState[fromSt]![intent] = {
              target: toState,
              ...(emitEvent ? { emitEvent } : {})
            };
          }
        }
      }
    }

    // Bind read & search operations for this slice
    for (const op of sliceOps) {
      if (op.flow === "read") {
        openapiBindings[`${contractAlias}.${op.operationId}`] = {
          aggregate: aggName,
          kind: "read"
        };
      } else if (op.flow === "search") {
        openapiBindings[`${contractAlias}.${op.operationId}`] = {
          aggregate: aggName,
          kind: "search"
        };
      }
    }

    // Map SLA timers targeting this slice
    const timersByState: Record<string, JsonObj[]> = {};
    for (const tmr of rawTimers) {
      const targetFlow = String((tmr["target"] as JsonObj | undefined)?.["flow"] ?? "");
      const [tSlice, tFlow] = targetFlow.split(".");
      if (tSlice !== sliceName || !tFlow) continue;
      const intent = toScreamingSnake(tFlow);
      const inStates = Array.isArray(tmr["inStates"])
        ? (tmr["inStates"] as readonly string[])
        : [];
      for (const st of inStates) {
        if (transitionsByState[st]?.[intent]) {
          timersByState[st] ??= [];
          timersByState[st]!.push({
            id: String(tmr["id"] ?? intent.toLowerCase()),
            after: String(tmr["after"] ?? "PT24H"),
            intent
          });
        }
      }
    }

    const statesObj: JsonObj = {};
    for (const st of allStates) {
      const stNode: JsonObj = {
        ...(terminalSet.has(st) ? { final: true } : {}),
        ...(timersByState[st] ? { timers: timersByState[st] } : {}),
        ...(transitionsByState[st] ? { on: transitionsByState[st] } : {})
      };
      statesObj[st] = stNode;
    }

    // Map relational columns (flatten dotted paths like total.amount -> total_amount)
    const flatten: Record<string, string> = {};
    const rawCols = (rel["columns"] as JsonObj | undefined) ?? {};
    for (const [fPath, colVal] of Object.entries(rawCols)) {
      if (fPath.includes(".")) {
        flatten[fPath] = String((colVal as JsonObj)["column"] ?? fPath.replace(/\./g, "_"));
      }
    }

    const childTables: JsonObj = {};
    const rawChildren = (rel["children"] as JsonObj | undefined) ?? {};
    for (const [childField, cVal] of Object.entries(rawChildren)) {
      const cObj = cVal as JsonObj;
      childTables[childField] = {
        table: String(cObj["table"]),
        foreignKey: String(cObj["foreignKey"])
      };
    }

    backendModules[`${sliceName}-service`] = {
      $schema: "../usm-v1.schema.json",
      usmVersion: "1.0",
      kind: "BackendModule",
      module: `${sliceName}-service`,
      contracts: {
        [contractAlias]: {
          openapi: contractFileName,
          affordanceField: "_allowedFlows",
          versionField: "version"
        }
      },
      domain: {
        aggregates: {
          [aggName]: {
            schema: {
              $fromSchema: `${contractAlias}#/components/schemas/${fromSchema}`,
              delta: {
                exclude: excludes,
                ...(Object.keys(extendFields).length > 0 ? { extend: extendFields } : {})
              }
            },
            ...(Object.keys(commands).length > 0 ? { commands } : {}),
            stateMachine: {
              stateField,
              initial: initialState,
              ...(createCommandBlock ? { createCommand: createCommandBlock } : {}),
              states: statesObj
            }
          }
        }
      },
      ...(Object.keys(accessPolicies).length > 0 ? { rules: { accessPolicies } } : {}),
      inbound: {
        openapiBindings
      },
      outbound: {
        persistence: {
          [aggName]: {
            table: String(rel["table"] ?? `${sliceName}s`),
            ...(extendFields["tenantId"] ? { tenantField: "tenantId" } : {}),
            optimisticLockColumn: String(rel["optimisticLock"] ?? "version"),
            ...(Object.keys(flatten).length > 0 ? { flatten } : {}),
            ...(Object.keys(childTables).length > 0 ? { childTables } : {})
          }
        },
        ...(Object.keys(outboxEvents).length > 0 ? { outboxEvents } : {})
      }
    };
  }

  // 3. Convert ui.portloom.yaml workspaces into USM FrontendModules
  const frontendModules: Record<string, JsonObj> = {};
  if (input.uiPortloomV1) {
    const uiDoc = input.uiPortloomV1;
    const rawUiSchemas = (uiDoc["schemas"] as JsonObj | undefined) ?? {};
    const rawWorkspaces = (uiDoc["workspaces"] as JsonObj | undefined) ?? {};

    for (const [wsName, wsVal] of Object.entries(rawWorkspaces)) {
      const ws = wsVal as JsonObj;
      const schemaName = String(ws["schema"] ?? "");
      const basePath = String(ws["basePath"] ?? `/${wsName}`);
      const searchOp = String(ws["searchOperationId"] ?? "");
      const readOp = String(ws["readOperationId"] ?? "");
      const createOp = typeof ws["createOperationId"] === "string" ? ws["createOperationId"] : undefined;

      const semantics = extractUiSemantics(rawUiSchemas[schemaName] as JsonObj | undefined, contractAlias);
      const viewModelName = `${toPascalCase(wsName)}View`;
      const models: JsonObj = {
        [viewModelName]: {
          $fromSchema: `${contractAlias}#/components/schemas/${schemaName}`,
          ...(Object.keys(semantics).length > 0 ? { delta: { semantics } } : {})
        },
        WorkspaceContext: {
          ephemeral: true,
          properties: {
            selectedId: { type: "string" }
          }
        }
      };

      if (createOp) {
        models["CreateDraft"] = {
          $fromOperation: `${contractAlias}.${createOp}`
        };
      }

      const flowUx = (ws["flowUx"] as JsonObj | undefined) ?? {};
      const viewingOn: JsonObj = {
        CLOSE_DETAIL: { target: "browsing" }
      };
      const detailTriggers: JsonObj[] = [];

      for (const [flowOpId, uxVal] of Object.entries(flowUx)) {
        const ux = uxVal as JsonObj;
        const intent = toScreamingSnake(flowOpId);
        const role =
          ux["tone"] === "danger"
            ? "destructive"
            : ux["tone"] === "primary" || ux["tone"] === "success"
              ? "primary"
              : "neutral";
        viewingOn[intent] = {
          affordance: {
            model: viewModelName,
            operation: `${contractAlias}.${flowOpId}`
          },
          invoke: `${contractAlias}.${flowOpId}`,
          params: { id: "WorkspaceContext.selectedId" },
          onSuccess: { target: "browsing" }
        };
        detailTriggers.push({ intent, role });
      }
      detailTriggers.push({ intent: "CLOSE_DETAIL", role: "neutral" });

      const browsingOn: JsonObj = {
        SELECT_ROW: { patch: "WorkspaceContext.selectedId", target: "viewing" },
        ...(createOp ? { START_CREATE: { resetModel: "CreateDraft", target: "creating" } } : {})
      };

      const states: JsonObj = {
        browsing: {
          entry: [{ invoke: `${contractAlias}.${searchOp}` }],
          on: browsingOn
        },
        viewing: {
          entry: [
            {
              invoke: `${contractAlias}.${readOp}`,
              params: { id: "WorkspaceContext.selectedId" },
              outputTo: viewModelName
            }
          ],
          on: viewingOn
        },
        ...(createOp
          ? {
              creating: {
                on: {
                  CANCEL_CREATE: { target: "browsing" },
                  SUBMIT_CREATE: {
                    invoke: `${contractAlias}.${createOp}`,
                    inputFrom: "CreateDraft",
                    onSuccess: { target: "browsing" }
                  }
                }
              }
            }
          : {})
      };

      const overlays: JsonObj[] = createOp
        ? [
            {
              id: "createDialog",
              activeInStates: ["creating"],
              archetype: "Dialog",
              content: { archetype: "Form", model: "CreateDraft" },
              triggers: [
                { intent: "CANCEL_CREATE", role: "neutral" },
                { intent: "SUBMIT_CREATE", role: "primary" }
              ]
            }
          ]
        : [];

      frontendModules[`${wsName}-ui`] = {
        $schema: "../usm-v1.schema.json",
        usmVersion: "1.0",
        kind: "FrontendModule",
        module: `${wsName}-ui`,
        contracts: {
          [contractAlias]: {
            openapi: contractFileName,
            affordanceField: "_allowedFlows",
            versionField: "version"
          }
        },
        models,
        stateMachine: {
          initial: "browsing",
          states
        },
        routes: [
          { path: basePath, state: "browsing" },
          {
            path: `${basePath}/:id`,
            state: "viewing",
            paramBindings: { id: "WorkspaceContext.selectedId" }
          }
        ],
        surfaces: {
          root: {
            archetype: "Workspace",
            regions: {
              ...(createOp
                ? {
                    header: {
                      archetype: "ActionBar",
                      triggers: [{ intent: "START_CREATE", role: "primary" }]
                    }
                  }
                : {}),
              primary: {
                archetype: "Collection",
                bindPort: `${contractAlias}.${searchOp}`,
                rowIntent: "SELECT_ROW",
                ...(Array.isArray(ws["columns"]) ? { uiDelta: { columns: ws["columns"] } } : {})
              },
              detail: {
                visibleInStates: ["viewing"],
                archetype: "ReadView",
                model: viewModelName,
                triggers: detailTriggers
              }
            }
          },
          overlays
        }
      };
    }
  }

  return {
    sanitizedOpenApi: rawOpenApi,
    backendModules,
    frontendModules
  };
}

function stripVendorExtensionsDeep(node: unknown): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) stripVendorExtensionsDeep(item);
    return;
  }
  const obj = node as Record<string, unknown>;
  delete obj["x-portloom"];
  for (const val of Object.values(obj)) {
    stripVendorExtensionsDeep(val);
  }
}

function ensureDtoAffordanceAndVersionFields(
  openApiDoc: JsonObj,
  schemaName: string,
  affordanceField: string,
  versionField: string
): void {
  const components = openApiDoc["components"] as JsonObj | undefined;
  const schemas = components?.["schemas"] as JsonObj | undefined;
  const dto = schemas?.[schemaName] as JsonObj | undefined;
  if (!dto || typeof dto["properties"] !== "object" || !dto["properties"]) return;
  const props = dto["properties"] as JsonObj;
  if (!props[affordanceField]) {
    props[affordanceField] = {
      type: "array",
      readOnly: true,
      items: { type: "string" }
    };
  }
  if (!props[versionField]) {
    props[versionField] = {
      type: "integer",
      readOnly: true
    };
  }
}

function registerOutboxEmit(rawEmit: unknown, outboxEventsOut: JsonObj): string | undefined {
  if (!Array.isArray(rawEmit) || rawEmit.length === 0) return undefined;
  const first = rawEmit[0] as JsonObj;
  const topic = String(first["eventType"] ?? first["channel"] ?? "domain.event");
  const eventId = toPascalCase(topic);
  outboxEventsOut[eventId] = {
    topic,
    includeDiff: true
  };
  return eventId;
}

function sanitizePortableType(raw: JsonObj): JsonObj {
  const clone = structuredClone(raw);
  delete clone["uniqueItems"];
  if (clone["properties"] && typeof clone["properties"] === "object") {
    const cleanProps: JsonObj = {};
    for (const [k, v] of Object.entries(clone["properties"] as JsonObj)) {
      cleanProps[k] = sanitizePortableType(v as JsonObj);
    }
    clone["properties"] = cleanProps;
  }
  return clone;
}

function extractUiSemantics(schemaHint: JsonObj | undefined, contractAlias: string): JsonObj {
  if (!schemaHint) return {};
  const fields = (schemaHint["fields"] as JsonObj | undefined) ?? {};
  const semantics: JsonObj = {};
  for (const [fName, fHintVal] of Object.entries(fields)) {
    const hint = fHintVal as JsonObj;
    if (hint["widget"] === "currency") {
      semantics[fName] = {
        kind: "money",
        ...(typeof hint["currencyField"] === "string"
          ? { currencyField: hint["currencyField"] }
          : {})
      };
    } else if (hint["widget"] === "lookup" && hint["lookup"] && typeof hint["lookup"] === "object") {
      const lkp = hint["lookup"] as JsonObj;
      if (typeof lkp["searchOperationId"] === "string") {
        semantics[fName] = {
          kind: "lookup",
          searchPort: `${contractAlias}.${lkp["searchOperationId"]}`,
          displayField: "name",
          valueField: "id"
        };
      }
    }
  }
  return semantics;
}
