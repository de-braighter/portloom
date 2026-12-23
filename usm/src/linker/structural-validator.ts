import type { JsonObj } from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";

function levenshtein(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    Array<number>(b.length + 1).fill(0)
  );
  for (let i = 0; i <= a.length; i++) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1]?.toLowerCase() === b[j - 1]?.toLowerCase() ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
    }
  }
  return dp[a.length]![b.length]!;
}

function suggestClosestKey(unknownKey: string, allowed: ReadonlySet<string>): string | undefined {
  let best: string | undefined;
  let bestDist = Infinity;
  for (const candidate of allowed) {
    const d = levenshtein(unknownKey, candidate);
    if (d < bestDist && d <= Math.max(2, Math.floor(candidate.length * 0.4))) {
      bestDist = d;
      best = candidate;
    }
  }
  return best;
}

function assertAllowedKeys(
  obj: unknown,
  allowed: ReadonlySet<string>,
  location: string
): void {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  for (const key of Object.keys(obj as JsonObj)) {
    if (!allowed.has(key)) {
      const suggestion = suggestClosestKey(key, allowed);
      const hint = suggestion ? ` (did you mean '${suggestion}'?)` : "";
      throw new SkeletonCompileError(
        "UNKNOWN_MANIFEST_PROPERTY",
        `Unknown manifest property '${key}' at '${location}'${hint}`,
        `${location}.${key}`
      );
    }
  }
}

const RULE_LIBRARY_ROOT_KEYS = new Set([
  "$schema",
  "usmVersion",
  "kind",
  "library",
  "version",
  "description",
  "rules",
  "decisionTables"
]);

const LIBRARY_RULE_DEF_KEYS = new Set([
  "description",
  "params",
  "returns",
  "defaultErrorKey",
  "logic",
  "tests"
]);

const DECISION_TABLE_DEF_KEYS = new Set([
  "description",
  "$useDecision",
  "with",
  "hitPolicy",
  "inputs",
  "returns",
  "defaultResult",
  "rows",
  "tests"
]);

const DECISION_ROW_KEYS = new Set(["id", "annotation", "when", "then"]);

const BACKEND_ROOT_KEYS = new Set([
  "$schema",
  "usmVersion",
  "kind",
  "module",
  "description",
  "ruleLibraries",
  "contracts",
  "referenceModels",
  "domain",
  "rules",
  "inbound",
  "outbound"
]);

const REFERENCE_MODEL_KEYS = new Set([
  "description",
  "$fromSchema",
  "$fromOperation",
  "properties",
  "delta",
  "relations",
  "hierarchy",
  "temporal",
  "kafkaReplica"
]);

const HIERARCHY_SPEC_KEYS = new Set(["parentField"]);
const TEMPORAL_SPEC_KEYS = new Set(["keyField", "validFromField", "validToField"]);

const KAFKA_REPLICA_KEYS = new Set([
  "topic",
  "consumerGroup",
  "deadLetterTopic",
  "table",
  "keyFrom",
  "versionField",
  "readinessGate",
  "tenantField",
  "camelToSnake",
  "optimisticLockColumn",
  "indexes",
  "requestDelta"
]);

const AGGREGATE_RELATION_KEYS = new Set([
  "localField",
  "targetModel",
  "targetField",
  "effectiveAtField",
  "hydrateFields"
]);

const CONTRACT_IMPORT_KEYS = new Set(["openapi", "affordanceField", "versionField"]);
const RULE_LIB_IMPORT_KEYS = new Set(["source", "version"]);
const SCHEMA_DELTA_KEYS = new Set(["include", "exclude", "extend", "narrow", "semantics"]);
const PORT_DELTA_KEYS = new Set([
  "include",
  "exclude",
  "rename",
  "defaults",
  "constants",
  "enumMap",
  "customMapper"
]);

const BACKEND_AGGREGATE_KEYS = new Set([
  "description",
  "schema",
  "loadContext",
  "relations",
  "commands",
  "stateMachine"
]);
const BACKEND_COMMAND_KEYS = new Set(["$fromOperation", "schema", "delta"]);
const BACKEND_SM_KEYS = new Set(["stateField", "initial", "createCommand", "states"]);
const BACKEND_CREATE_CMD_KEYS = new Set([
  "command",
  "loadContext",
  "accessPolicy",
  "guard",
  "invariants",
  "patchDelta",
  "captureSnapshot",
  "generateDocuments",
  "computed",
  "invokeOutbound",
  "decide",
  "emitEvent"
]);
const LOAD_CONTEXT_ENTRY_KEYS = new Set([
  "model",
  "idFrom",
  "keyField",
  "many",
  "where",
  "asOfFrom",
  "required"
]);
const BACKEND_STATE_NODE_KEYS = new Set([
  "final",
  "invariants",
  "frozenFields",
  "always",
  "timers",
  "on"
]);
const BACKEND_ALWAYS_KEYS = new Set(["guard", "when", "target", "computed", "emitEvent"]);
const BACKEND_TIMER_KEYS = new Set(["id", "after", "intent"]);
const BACKEND_TRANSITION_KEYS = new Set([
  "command",
  "loadContext",
  "target",
  "decide",
  "accessPolicy",
  "guard",
  "invariants",
  "patchDelta",
  "captureSnapshot",
  "generateDocuments",
  "computed",
  "emitEvent",
  "invokeOutbound",
  "customHandler"
]);
const DECIDE_BLOCK_KEYS = new Set([
  "table",
  "$useDecision",
  "with",
  "expr",
  "traceField",
  "outcomeField",
  "branches"
]);
const DECIDE_BRANCH_KEYS = new Set([
  "target",
  "captureSnapshot",
  "generateDocuments",
  "computed",
  "emitEvent"
]);
const BACKEND_RULES_KEYS = new Set([
  "decisionTables",
  "accessPolicies",
  "guards",
  "invariants",
  "derivations",
  "readPolicies",
  "rowPolicies"
]);
const INVARIANT_DEF_KEYS = new Set(["assert", "errorKey", "field", "description"]);
const READ_POLICY_DEF_KEYS = new Set(["visibleWhen", "mask", "maskExpr"]);
const ROW_POLICY_DEF_KEYS = new Set([
  "description",
  "bypassRoles",
  "onDeny",
  "enforceOnCreate",
  "anyOf",
  "allOf"
]);
const ROW_POLICY_CLAUSE_KEYS = new Set([
  "whenRole",
  "whenRoles",
  "field",
  "op",
  "principalFrom",
  "value",
  "allOf"
]);
const ROW_POLICY_PREDICATE_KEYS = new Set(["field", "op", "principalFrom", "value"]);
const BACKEND_INBOUND_KEYS = new Set([
  "openapiBindings",
  "documentBindings",
  "eventBindings",
  "messageBindings"
]);
const DOCUMENT_BINDING_KEYS = new Set([
  "kind",
  "maxBytes",
  "allowedMimeTypes",
  "requireScan",
  "allowPendingDownload",
  "aggregate",
  "documentField",
  "targetIdParam",
  "blobIdParam",
  "onDownload"
]);
const DOCUMENT_ON_DOWNLOAD_KEYS = new Set([
  "aggregate",
  "kind",
  "transitionIntent",
  "targetIdFrom",
  "requestDelta"
]);
const OPENAPI_BINDING_KEYS = new Set([
  "aggregate",
  "referenceModel",
  "kind",
  "transitionIntent",
  "requestDelta",
  "responseDelta",
  "customService"
]);
const EVENT_BINDING_KEYS = new Set([
  "topic",
  "consumerGroup",
  "deadLetterTopic",
  "$fromSchema",
  "schema",
  "$fromOperation",
  "operation",
  "aggregate",
  "kind",
  "transitionIntent",
  "targetIdFrom",
  "requestDelta"
]);
const BACKEND_OUTBOUND_KEYS = new Set([
  "persistence",
  "outboxEvents",
  "externalPorts",
  "documentTemplates"
]);
const DOCUMENT_TEMPLATE_KEYS = new Set([
  "mimeType",
  "filenamePattern",
  "wormLock",
  "format",
  "utf8Bom",
  "contentFrom",
  "template",
  "doc",
  "docFile",
  "theme",
  "themeFile",
  "assetBaseDir",
  "workbookPatch",
  "delta"
]);
const WORKBOOK_PATCH_KEYS = new Set([
  "templateFile",
  "templateBase64",
  "sheetsFrom",
  "forceCellsFrom",
  "unlockedOnly",
  "forbidFormulaOverwrite",
  "fullCalcOnLoad",
  "formulaSafeStrings"
]);
const PERSISTENCE_PLAN_KEYS = new Set([
  "table",
  "tenantField",
  "idStrategy",
  "camelToSnake",
  "optimisticLockColumn",
  "auditColumns",
  "auditTrail",
  "flatten",
  "jsonbColumns",
  "childTables",
  "delta",
  "customAdapter"
]);
const CHILD_TABLE_KEYS = new Set(["table", "foreignKey", "delta"]);
const OUTBOX_EVENT_KEYS = new Set([
  "topic",
  "$fromSchema",
  "schema",
  "$fromOperation",
  "operation",
  "keyFrom",
  "headers",
  "includeDiff",
  "payloadFrom",
  "delta"
]);
const EXTERNAL_PORT_KEYS = new Set(["operation", "requestDelta", "responseDelta"]);

const FRONTEND_ROOT_KEYS = new Set([
  "$schema",
  "usmVersion",
  "kind",
  "module",
  "description",
  "theme",
  "shell",
  "ruleLibraries",
  "contracts",
  "models",
  "rules",
  "stateMachine",
  "routes",
  "surfaces"
]);
const FRONTEND_THEME_KEYS = new Set(["preset", "tokens"]);
const FRONTEND_SHELL_KEYS = new Set([
  "brandIcon",
  "titleKey",
  "subtitleKey",
  "topBanner",
  "banners",
  "nav"
]);
const FRONTEND_SHELL_TOP_BANNER_KEYS = new Set(["tone", "strongKey", "textKey"]);
const FRONTEND_SHELL_BANNER_KEYS = new Set([
  "id",
  "tone",
  "collapsible",
  "defaultOpen",
  "summaryKey",
  "strongKey",
  "textKey",
  "metaKey",
  "metaExpr",
  "visibleWhen"
]);
const FRONTEND_SHELL_NAV_KEYS = new Set([
  "id",
  "intent",
  "labelKey",
  "activeInStates",
  "visibleWhen",
  "badgeExpr"
]);
const FRONTEND_MODEL_KEYS = new Set([
  "$fromSchema",
  "$fromOperation",
  "ephemeral",
  "properties",
  "delta"
]);
const FRONTEND_RULES_KEYS = new Set([
  "decisionTables",
  "guards",
  "fieldPolicies",
  "derivations",
  "readPolicies"
]);
const FIELD_POLICY_KEYS = new Set([
  "visibleWhen",
  "editableWhen",
  "requiredWhen",
  "validWhen",
  "errorKey"
]);
const FRONTEND_SM_KEYS = new Set(["initial", "states"]);
const FRONTEND_STATE_NODE_KEYS = new Set(["entry", "exit", "always", "on", "states"]);
const FRONTEND_EXIT_KEYS = new Set(["resetModels"]);
const FRONTEND_ALWAYS_KEYS = new Set(["guard", "when", "target"]);
const FRONTEND_INVOKE_KEYS = new Set([
  "invoke",
  "params",
  "inputFrom",
  "outputTo",
  "portDelta",
  "onSuccess"
]);
const FRONTEND_TRANSITION_KEYS = new Set([
  "guard",
  "affordance",
  "patch",
  "resetModel",
  "computed",
  "invoke",
  "params",
  "inputFrom",
  "outputTo",
  "portDelta",
  "target",
  "decide",
  "onSuccess"
]);
const FRONTEND_AFFORDANCE_KEYS = new Set(["model", "operation"]);
const FRONTEND_ON_SUCCESS_KEYS = new Set(["notify", "target", "decide"]);
const ROUTE_BINDING_KEYS = new Set(["path", "state", "paramBindings", "queryBindings"]);
const SURFACES_ROOT_KEYS = new Set(["root", "overlays"]);
const SURFACE_NODE_KEYS = new Set([
  "id",
  "archetype",
  "activeInStates",
  "visibleInStates",
  "visibleWhen",
  "model",
  "bindPort",
  "filterModel",
  "filterIntent",
  "rowIntent",
  "rowIdField",
  "headingKey",
  "headingFrom",
  "headingExpr",
  "subtitleKey",
  "subtitleExpr",
  "badgeField",
  "descriptionKey",
  "textKey",
  "textExpr",
  "tone",
  "customComponent",
  "uiDelta",
  "triggers",
  "regions",
  "content",
  "items",
  "tabs",
  "kpis",
  "steps"
]);
const UI_DELTA_KEYS = new Set([
  "columns",
  "fields",
  "hidden",
  "groups",
  "widgets",
  "layout",
  "formColumns",
  "inlineFilter",
  "hideLabels",
  "hideDisabledTriggers",
  "triggerPlacement"
]);
const TRIGGER_KEYS = new Set(["intent", "role", "labelKey", "hideWhenDisabled"]);
const SURFACE_TAB_KEYS = new Set([
  "id",
  "labelKey",
  "visibleWhen",
  "dotWhen",
  "badgeExpr",
  "triggers",
  "content"
]);
const SURFACE_KPI_KEYS = new Set([
  "id",
  "labelKey",
  "valueFrom",
  "valueExpr",
  "format",
  "tone",
  "toneExpr",
  "noteKey",
  "noteExpr",
  "barShareExpr",
  "barMarker",
  "segmentsExpr"
]);

export function validateRuleLibraryStructure(raw: JsonObj, sourceLabel = "RuleLibrary"): void {
  assertAllowedKeys(raw, RULE_LIBRARY_ROOT_KEYS, sourceLabel);
  for (const [rName, rVal] of Object.entries((raw["rules"] as JsonObj | undefined) ?? {})) {
    assertAllowedKeys(rVal, LIBRARY_RULE_DEF_KEYS, `${sourceLabel}.rules.${rName}`);
  }
  for (const [tName, tVal] of Object.entries((raw["decisionTables"] as JsonObj | undefined) ?? {})) {
    validateDecisionTableStructure(tVal as JsonObj, `${sourceLabel}.decisionTables.${tName}`);
  }
}

function validateDecisionTableStructure(rawTable: JsonObj, loc: string): void {
  assertAllowedKeys(rawTable, DECISION_TABLE_DEF_KEYS, loc);
  const rows = (rawTable["rows"] as readonly JsonObj[] | undefined) ?? [];
  for (let i = 0; i < rows.length; i++) {
    assertAllowedKeys(rows[i], DECISION_ROW_KEYS, `${loc}.rows[${i}]`);
  }
}

function validateDecideBlockStructure(rawDecide: JsonObj, loc: string): void {
  assertAllowedKeys(rawDecide, DECIDE_BLOCK_KEYS, loc);
  for (const [bKey, bVal] of Object.entries((rawDecide["branches"] as JsonObj | undefined) ?? {})) {
    assertAllowedKeys(bVal, DECIDE_BRANCH_KEYS, `${loc}.branches.${bKey}`);
  }
}

export function validateBackendModuleStructure(raw: JsonObj): void {
  assertAllowedKeys(raw, BACKEND_ROOT_KEYS, "BackendModule");

  for (const [alias, libVal] of Object.entries((raw["ruleLibraries"] as JsonObj | undefined) ?? {})) {
    assertAllowedKeys(libVal, RULE_LIB_IMPORT_KEYS, `ruleLibraries.${alias}`);
  }
  for (const [alias, cVal] of Object.entries((raw["contracts"] as JsonObj | undefined) ?? {})) {
    assertAllowedKeys(cVal, CONTRACT_IMPORT_KEYS, `contracts.${alias}`);
  }

  for (const [refName, refVal] of Object.entries((raw["referenceModels"] as JsonObj | undefined) ?? {})) {
    const refObj = refVal as JsonObj;
    const refLoc = `referenceModels.${refName}`;
    assertAllowedKeys(refObj, REFERENCE_MODEL_KEYS, refLoc);
    if (refObj["delta"]) {
      assertAllowedKeys(refObj["delta"], SCHEMA_DELTA_KEYS, `${refLoc}.delta`);
    }
    if (refObj["hierarchy"]) {
      assertAllowedKeys(refObj["hierarchy"], HIERARCHY_SPEC_KEYS, `${refLoc}.hierarchy`);
    }
    if (refObj["temporal"]) {
      assertAllowedKeys(refObj["temporal"], TEMPORAL_SPEC_KEYS, `${refLoc}.temporal`);
    }
    for (const [relName, relVal] of Object.entries((refObj["relations"] as JsonObj | undefined) ?? {})) {
      assertAllowedKeys(relVal, AGGREGATE_RELATION_KEYS, `${refLoc}.relations.${relName}`);
    }
    if (refObj["kafkaReplica"] && typeof refObj["kafkaReplica"] === "object") {
      const kr = refObj["kafkaReplica"] as JsonObj;
      assertAllowedKeys(kr, KAFKA_REPLICA_KEYS, `${refLoc}.kafkaReplica`);
      if (kr["requestDelta"]) {
        assertAllowedKeys(kr["requestDelta"], PORT_DELTA_KEYS, `${refLoc}.kafkaReplica.requestDelta`);
      }
    }
  }

  const domain = (raw["domain"] as JsonObj | undefined) ?? {};
  assertAllowedKeys(domain, new Set(["aggregates"]), "domain");
  for (const [aggName, aggVal] of Object.entries((domain["aggregates"] as JsonObj | undefined) ?? {})) {
    const agg = aggVal as JsonObj;
    const aggLoc = `domain.aggregates.${aggName}`;
    assertAllowedKeys(agg, BACKEND_AGGREGATE_KEYS, aggLoc);

    const schemaSpec = (agg["schema"] as JsonObj | undefined) ?? {};
    if (typeof schemaSpec["$fromSchema"] === "string") {
      assertAllowedKeys(schemaSpec, new Set(["$fromSchema", "delta"]), `${aggLoc}.schema`);
      if (schemaSpec["delta"]) {
        assertAllowedKeys(schemaSpec["delta"], SCHEMA_DELTA_KEYS, `${aggLoc}.schema.delta`);
      }
    }

    for (const [relName, relVal] of Object.entries((agg["relations"] as JsonObj | undefined) ?? {})) {
      assertAllowedKeys(relVal, AGGREGATE_RELATION_KEYS, `${aggLoc}.relations.${relName}`);
    }
    if (agg["loadContext"] && typeof agg["loadContext"] === "object") {
      for (const [cAlias, cSpec] of Object.entries(agg["loadContext"] as JsonObj)) {
        assertAllowedKeys(cSpec, LOAD_CONTEXT_ENTRY_KEYS, `${aggLoc}.loadContext.${cAlias}`);
      }
    }

    for (const [cmdName, cmdVal] of Object.entries((agg["commands"] as JsonObj | undefined) ?? {})) {
      const cmdObj = cmdVal as JsonObj;
      assertAllowedKeys(cmdObj, BACKEND_COMMAND_KEYS, `${aggLoc}.commands.${cmdName}`);
      if (cmdObj["delta"]) {
        assertAllowedKeys(cmdObj["delta"], SCHEMA_DELTA_KEYS, `${aggLoc}.commands.${cmdName}.delta`);
      }
    }

    if (agg["stateMachine"] && typeof agg["stateMachine"] === "object") {
      const sm = agg["stateMachine"] as JsonObj;
      const smLoc = `${aggLoc}.stateMachine`;
      assertAllowedKeys(sm, BACKEND_SM_KEYS, smLoc);
      if (sm["createCommand"] && typeof sm["createCommand"] === "object") {
        const cc = sm["createCommand"] as JsonObj;
        assertAllowedKeys(cc, BACKEND_CREATE_CMD_KEYS, `${smLoc}.createCommand`);
        if (cc["patchDelta"]) {
          assertAllowedKeys(cc["patchDelta"], PORT_DELTA_KEYS, `${smLoc}.createCommand.patchDelta`);
        }
        if (cc["loadContext"] && typeof cc["loadContext"] === "object") {
          for (const [cAlias, cSpec] of Object.entries(cc["loadContext"] as JsonObj)) {
            assertAllowedKeys(cSpec, LOAD_CONTEXT_ENTRY_KEYS, `${smLoc}.createCommand.loadContext.${cAlias}`);
          }
        }
        if (cc["decide"] && typeof cc["decide"] === "object") {
          validateDecideBlockStructure(cc["decide"] as JsonObj, `${smLoc}.createCommand.decide`);
        }
      }
      for (const [stName, stVal] of Object.entries((sm["states"] as JsonObj | undefined) ?? {})) {
        const stObj = (stVal as JsonObj | undefined) ?? {};
        const stLoc = `${smLoc}.states.${stName}`;
        assertAllowedKeys(stObj, BACKEND_STATE_NODE_KEYS, stLoc);
        for (let i = 0; i < ((stObj["always"] as readonly JsonObj[] | undefined) ?? []).length; i++) {
          assertAllowedKeys((stObj["always"] as readonly JsonObj[])[i], BACKEND_ALWAYS_KEYS, `${stLoc}.always[${i}]`);
        }
        for (let i = 0; i < ((stObj["timers"] as readonly JsonObj[] | undefined) ?? []).length; i++) {
          assertAllowedKeys((stObj["timers"] as readonly JsonObj[])[i], BACKEND_TIMER_KEYS, `${stLoc}.timers[${i}]`);
        }
        for (const [intent, trVal] of Object.entries((stObj["on"] as JsonObj | undefined) ?? {})) {
          const trObj = trVal as JsonObj;
          const trLoc = `${stLoc}.on.${intent}`;
          assertAllowedKeys(trObj, BACKEND_TRANSITION_KEYS, trLoc);
          if (trObj["patchDelta"]) {
            assertAllowedKeys(trObj["patchDelta"], PORT_DELTA_KEYS, `${trLoc}.patchDelta`);
          }
          if (trObj["loadContext"] && typeof trObj["loadContext"] === "object") {
            for (const [cAlias, cSpec] of Object.entries(trObj["loadContext"] as JsonObj)) {
              assertAllowedKeys(cSpec, LOAD_CONTEXT_ENTRY_KEYS, `${trLoc}.loadContext.${cAlias}`);
            }
          }
          if (trObj["decide"] && typeof trObj["decide"] === "object") {
            validateDecideBlockStructure(trObj["decide"] as JsonObj, `${trLoc}.decide`);
          }
        }
      }
    }
  }

  if (raw["rules"] && typeof raw["rules"] === "object") {
    const rules = raw["rules"] as JsonObj;
    assertAllowedKeys(rules, BACKEND_RULES_KEYS, "rules");
    for (const [tName, tVal] of Object.entries((rules["decisionTables"] as JsonObj | undefined) ?? {})) {
      validateDecisionTableStructure(tVal as JsonObj, `rules.decisionTables.${tName}`);
    }
    for (const [invName, invVal] of Object.entries((rules["invariants"] as JsonObj | undefined) ?? {})) {
      assertAllowedKeys(invVal, INVARIANT_DEF_KEYS, `rules.invariants.${invName}`);
    }
    for (const [rpName, rpVal] of Object.entries((rules["readPolicies"] as JsonObj | undefined) ?? {})) {
      assertAllowedKeys(rpVal, READ_POLICY_DEF_KEYS, `rules.readPolicies.${rpName}`);
    }
    for (const [rowPolName, rowPolVal] of Object.entries((rules["rowPolicies"] as JsonObj | undefined) ?? {})) {
      const rpObj = rowPolVal as JsonObj;
      const rpLoc = `rules.rowPolicies.${rowPolName}`;
      assertAllowedKeys(rpObj, ROW_POLICY_DEF_KEYS, rpLoc);
      const anyOfList = (rpObj["anyOf"] as readonly JsonObj[] | undefined) ?? [];
      for (let i = 0; i < anyOfList.length; i++) {
        const clause = anyOfList[i]!;
        assertAllowedKeys(clause, ROW_POLICY_CLAUSE_KEYS, `${rpLoc}.anyOf[${i}]`);
        const innerAllOf = (clause["allOf"] as readonly JsonObj[] | undefined) ?? [];
        for (let j = 0; j < innerAllOf.length; j++) {
          assertAllowedKeys(innerAllOf[j], ROW_POLICY_PREDICATE_KEYS, `${rpLoc}.anyOf[${i}].allOf[${j}]`);
        }
      }
      const topAllOf = (rpObj["allOf"] as readonly JsonObj[] | undefined) ?? [];
      for (let i = 0; i < topAllOf.length; i++) {
        assertAllowedKeys(topAllOf[i], ROW_POLICY_PREDICATE_KEYS, `${rpLoc}.allOf[${i}]`);
      }
    }
  }

  if (raw["inbound"] && typeof raw["inbound"] === "object") {
    const inbound = raw["inbound"] as JsonObj;
    assertAllowedKeys(inbound, BACKEND_INBOUND_KEYS, "inbound");
    for (const [pRef, bVal] of Object.entries((inbound["openapiBindings"] as JsonObj | undefined) ?? {})) {
      const bObj = bVal as JsonObj;
      assertAllowedKeys(bObj, OPENAPI_BINDING_KEYS, `inbound.openapiBindings.${pRef}`);
      if (bObj["requestDelta"]) assertAllowedKeys(bObj["requestDelta"], PORT_DELTA_KEYS, `inbound.openapiBindings.${pRef}.requestDelta`);
      if (bObj["responseDelta"]) assertAllowedKeys(bObj["responseDelta"], PORT_DELTA_KEYS, `inbound.openapiBindings.${pRef}.responseDelta`);
    }
    for (const [dRef, dVal] of Object.entries((inbound["documentBindings"] as JsonObj | undefined) ?? {})) {
      const dObj = dVal as JsonObj;
      assertAllowedKeys(dObj, DOCUMENT_BINDING_KEYS, `inbound.documentBindings.${dRef}`);
      if (dObj["onDownload"] && typeof dObj["onDownload"] === "object") {
        const odObj = dObj["onDownload"] as JsonObj;
        assertAllowedKeys(odObj, DOCUMENT_ON_DOWNLOAD_KEYS, `inbound.documentBindings.${dRef}.onDownload`);
        if (odObj["requestDelta"]) {
          assertAllowedKeys(odObj["requestDelta"], PORT_DELTA_KEYS, `inbound.documentBindings.${dRef}.onDownload.requestDelta`);
        }
      }
    }
    for (const [eName, eVal] of Object.entries((inbound["eventBindings"] as JsonObj | undefined) ?? {})) {
      const eObj = eVal as JsonObj;
      assertAllowedKeys(eObj, EVENT_BINDING_KEYS, `inbound.eventBindings.${eName}`);
      if (eObj["requestDelta"]) assertAllowedKeys(eObj["requestDelta"], PORT_DELTA_KEYS, `inbound.eventBindings.${eName}.requestDelta`);
    }
    for (const [mName, mVal] of Object.entries((inbound["messageBindings"] as JsonObj | undefined) ?? {})) {
      const mObj = mVal as JsonObj;
      assertAllowedKeys(mObj, EVENT_BINDING_KEYS, `inbound.messageBindings.${mName}`);
      if (mObj["requestDelta"]) assertAllowedKeys(mObj["requestDelta"], PORT_DELTA_KEYS, `inbound.messageBindings.${mName}.requestDelta`);
    }
  }

  if (raw["outbound"] && typeof raw["outbound"] === "object") {
    const outbound = raw["outbound"] as JsonObj;
    assertAllowedKeys(outbound, BACKEND_OUTBOUND_KEYS, "outbound");
    for (const [aggName, pVal] of Object.entries((outbound["persistence"] as JsonObj | undefined) ?? {})) {
      const pObj = pVal as JsonObj;
      const pLoc = `outbound.persistence.${aggName}`;
      assertAllowedKeys(pObj, PERSISTENCE_PLAN_KEYS, pLoc);
      if (pObj["delta"]) assertAllowedKeys(pObj["delta"], PORT_DELTA_KEYS, `${pLoc}.delta`);
      for (const [cField, cVal] of Object.entries((pObj["childTables"] as JsonObj | undefined) ?? {})) {
        const cObj = cVal as JsonObj;
        assertAllowedKeys(cObj, CHILD_TABLE_KEYS, `${pLoc}.childTables.${cField}`);
        if (cObj["delta"]) assertAllowedKeys(cObj["delta"], PORT_DELTA_KEYS, `${pLoc}.childTables.${cField}.delta`);
      }
    }
    for (const [evId, evVal] of Object.entries((outbound["outboxEvents"] as JsonObj | undefined) ?? {})) {
      const evObj = evVal as JsonObj;
      assertAllowedKeys(evObj, OUTBOX_EVENT_KEYS, `outbound.outboxEvents.${evId}`);
      if (evObj["delta"]) assertAllowedKeys(evObj["delta"], PORT_DELTA_KEYS, `outbound.outboxEvents.${evId}.delta`);
    }
    for (const [extId, extVal] of Object.entries((outbound["externalPorts"] as JsonObj | undefined) ?? {})) {
      const extObj = extVal as JsonObj;
      assertAllowedKeys(extObj, EXTERNAL_PORT_KEYS, `outbound.externalPorts.${extId}`);
      if (extObj["requestDelta"]) assertAllowedKeys(extObj["requestDelta"], PORT_DELTA_KEYS, `outbound.externalPorts.${extId}.requestDelta`);
      if (extObj["responseDelta"]) assertAllowedKeys(extObj["responseDelta"], PORT_DELTA_KEYS, `outbound.externalPorts.${extId}.responseDelta`);
    }
    for (const [tplId, tplVal] of Object.entries((outbound["documentTemplates"] as JsonObj | undefined) ?? {})) {
      const tplObj = tplVal as JsonObj;
      assertAllowedKeys(tplObj, DOCUMENT_TEMPLATE_KEYS, `outbound.documentTemplates.${tplId}`);
      if (tplObj["workbookPatch"] && typeof tplObj["workbookPatch"] === "object") {
        assertAllowedKeys(
          tplObj["workbookPatch"],
          WORKBOOK_PATCH_KEYS,
          `outbound.documentTemplates.${tplId}.workbookPatch`
        );
      }
      if (tplObj["delta"]) assertAllowedKeys(tplObj["delta"], PORT_DELTA_KEYS, `outbound.documentTemplates.${tplId}.delta`);
    }
  }
}

export function validateFrontendModuleStructure(raw: JsonObj): void {
  assertAllowedKeys(raw, FRONTEND_ROOT_KEYS, "FrontendModule");

  for (const [alias, libVal] of Object.entries((raw["ruleLibraries"] as JsonObj | undefined) ?? {})) {
    assertAllowedKeys(libVal, RULE_LIB_IMPORT_KEYS, `ruleLibraries.${alias}`);
  }
  for (const [alias, cVal] of Object.entries((raw["contracts"] as JsonObj | undefined) ?? {})) {
    assertAllowedKeys(cVal, CONTRACT_IMPORT_KEYS, `contracts.${alias}`);
  }

  for (const [refName, refVal] of Object.entries((raw["referenceModels"] as JsonObj | undefined) ?? {})) {
    const refObj = refVal as JsonObj;
    const refLoc = `referenceModels.${refName}`;
    assertAllowedKeys(refObj, REFERENCE_MODEL_KEYS, refLoc);
    if (refObj["delta"]) {
      assertAllowedKeys(refObj["delta"], SCHEMA_DELTA_KEYS, `${refLoc}.delta`);
    }
    if (refObj["hierarchy"]) {
      assertAllowedKeys(refObj["hierarchy"], HIERARCHY_SPEC_KEYS, `${refLoc}.hierarchy`);
    }
    if (refObj["temporal"]) {
      assertAllowedKeys(refObj["temporal"], TEMPORAL_SPEC_KEYS, `${refLoc}.temporal`);
    }
    for (const [relName, relVal] of Object.entries((refObj["relations"] as JsonObj | undefined) ?? {})) {
      assertAllowedKeys(relVal, AGGREGATE_RELATION_KEYS, `${refLoc}.relations.${relName}`);
    }
    if (refObj["kafkaReplica"] && typeof refObj["kafkaReplica"] === "object") {
      const kr = refObj["kafkaReplica"] as JsonObj;
      assertAllowedKeys(kr, KAFKA_REPLICA_KEYS, `${refLoc}.kafkaReplica`);
      if (kr["requestDelta"]) {
        assertAllowedKeys(kr["requestDelta"], PORT_DELTA_KEYS, `${refLoc}.kafkaReplica.requestDelta`);
      }
    }
  }
  for (const [mName, mVal] of Object.entries((raw["models"] as JsonObj | undefined) ?? {})) {
    const mObj = mVal as JsonObj;
    assertAllowedKeys(mObj, FRONTEND_MODEL_KEYS, `models.${mName}`);
    if (mObj["delta"]) assertAllowedKeys(mObj["delta"], SCHEMA_DELTA_KEYS, `models.${mName}.delta`);
  }

  if (raw["rules"] && typeof raw["rules"] === "object") {
    const rules = raw["rules"] as JsonObj;
    assertAllowedKeys(rules, FRONTEND_RULES_KEYS, "rules");
    for (const [tName, tVal] of Object.entries((rules["decisionTables"] as JsonObj | undefined) ?? {})) {
      validateDecisionTableStructure(tVal as JsonObj, `rules.decisionTables.${tName}`);
    }
    for (const [fpKey, fpVal] of Object.entries((rules["fieldPolicies"] as JsonObj | undefined) ?? {})) {
      assertAllowedKeys(fpVal, FIELD_POLICY_KEYS, `rules.fieldPolicies.${fpKey}`);
    }
  }

  if (raw["stateMachine"] && typeof raw["stateMachine"] === "object") {
    const sm = raw["stateMachine"] as JsonObj;
    assertAllowedKeys(sm, FRONTEND_SM_KEYS, "stateMachine");
    validateFrontendStateMap((sm["states"] as JsonObj | undefined) ?? {}, "stateMachine.states");
  }

  const routes = (raw["routes"] as readonly JsonObj[] | undefined) ?? [];
  for (let i = 0; i < routes.length; i++) {
    assertAllowedKeys(routes[i], ROUTE_BINDING_KEYS, `routes[${i}]`);
  }

  if (raw["theme"] && typeof raw["theme"] === "object") {
    assertAllowedKeys(raw["theme"], FRONTEND_THEME_KEYS, "theme");
  }
  if (raw["shell"] && typeof raw["shell"] === "object") {
    const sh = raw["shell"] as JsonObj;
    assertAllowedKeys(sh, FRONTEND_SHELL_KEYS, "shell");
    if (sh["topBanner"] && typeof sh["topBanner"] === "object") {
      assertAllowedKeys(sh["topBanner"], FRONTEND_SHELL_TOP_BANNER_KEYS, "shell.topBanner");
    }
    const banners = (sh["banners"] as readonly JsonObj[] | undefined) ?? [];
    for (let i = 0; i < banners.length; i++) {
      assertAllowedKeys(banners[i], FRONTEND_SHELL_BANNER_KEYS, `shell.banners[${i}]`);
    }
    const navItems = (sh["nav"] as readonly JsonObj[] | undefined) ?? [];
    for (let i = 0; i < navItems.length; i++) {
      assertAllowedKeys(navItems[i], FRONTEND_SHELL_NAV_KEYS, `shell.nav[${i}]`);
    }
  }

  if (raw["surfaces"] && typeof raw["surfaces"] === "object") {
    const surf = raw["surfaces"] as JsonObj;
    assertAllowedKeys(surf, SURFACES_ROOT_KEYS, "surfaces");
    if (surf["root"] && typeof surf["root"] === "object") {
      validateSurfaceNode(surf["root"] as JsonObj, "surfaces.root");
    }
    const overlays = (surf["overlays"] as readonly JsonObj[] | undefined) ?? [];
    for (let i = 0; i < overlays.length; i++) {
      validateSurfaceNode(overlays[i]!, `surfaces.overlays[${i}]`);
    }
  }
}

function validateFrontendStateMap(statesObj: JsonObj, locPrefix: string): void {
  for (const [stName, stVal] of Object.entries(statesObj)) {
    const stObj = (stVal as JsonObj | undefined) ?? {};
    const stLoc = `${locPrefix}.${stName}`;
    assertAllowedKeys(stObj, FRONTEND_STATE_NODE_KEYS, stLoc);

    const entries = (stObj["entry"] as readonly JsonObj[] | undefined) ?? [];
    for (let i = 0; i < entries.length; i++) {
      assertAllowedKeys(entries[i], FRONTEND_INVOKE_KEYS, `${stLoc}.entry[${i}]`);
    }
    if (stObj["exit"] && typeof stObj["exit"] === "object") {
      assertAllowedKeys(stObj["exit"], FRONTEND_EXIT_KEYS, `${stLoc}.exit`);
    }
    const alwaysList = (stObj["always"] as readonly JsonObj[] | undefined) ?? [];
    for (let i = 0; i < alwaysList.length; i++) {
      assertAllowedKeys(alwaysList[i], FRONTEND_ALWAYS_KEYS, `${stLoc}.always[${i}]`);
    }
    for (const [intent, trVal] of Object.entries((stObj["on"] as JsonObj | undefined) ?? {})) {
      const trObj = trVal as JsonObj;
      const trLoc = `${stLoc}.on.${intent}`;
      assertAllowedKeys(trObj, FRONTEND_TRANSITION_KEYS, trLoc);
      if (trObj["affordance"]) assertAllowedKeys(trObj["affordance"], FRONTEND_AFFORDANCE_KEYS, `${trLoc}.affordance`);
      if (trObj["portDelta"]) assertAllowedKeys(trObj["portDelta"], PORT_DELTA_KEYS, `${trLoc}.portDelta`);
      if (trObj["decide"] && typeof trObj["decide"] === "object") {
        validateDecideBlockStructure(trObj["decide"] as JsonObj, `${trLoc}.decide`);
      }
      if (trObj["onSuccess"] && typeof trObj["onSuccess"] === "object") {
        const os = trObj["onSuccess"] as JsonObj;
        assertAllowedKeys(os, FRONTEND_ON_SUCCESS_KEYS, `${trLoc}.onSuccess`);
        if (os["decide"] && typeof os["decide"] === "object") {
          validateDecideBlockStructure(os["decide"] as JsonObj, `${trLoc}.onSuccess.decide`);
        }
      }
    }
    if (stObj["states"] && typeof stObj["states"] === "object") {
      validateFrontendStateMap(stObj["states"] as JsonObj, `${stLoc}.states`);
    }
  }
}

function validateSurfaceNode(node: JsonObj, loc: string): void {
  assertAllowedKeys(node, SURFACE_NODE_KEYS, loc);
  if (node["uiDelta"] && typeof node["uiDelta"] === "object") {
    assertAllowedKeys(node["uiDelta"], UI_DELTA_KEYS, `${loc}.uiDelta`);
  }
  const triggers = (node["triggers"] as readonly JsonObj[] | undefined) ?? [];
  for (let i = 0; i < triggers.length; i++) {
    assertAllowedKeys(triggers[i], TRIGGER_KEYS, `${loc}.triggers[${i}]`);
  }
  for (const [rKey, rVal] of Object.entries((node["regions"] as JsonObj | undefined) ?? {})) {
    validateSurfaceNode(rVal as JsonObj, `${loc}.regions.${rKey}`);
  }
  if (node["content"] && typeof node["content"] === "object") {
    validateSurfaceNode(node["content"] as JsonObj, `${loc}.content`);
  }
  const items = (node["items"] as readonly JsonObj[] | undefined) ?? [];
  for (let i = 0; i < items.length; i++) {
    validateSurfaceNode(items[i]!, `${loc}.items[${i}]`);
  }
  const tabs = (node["tabs"] as readonly JsonObj[] | undefined) ?? [];
  for (let i = 0; i < tabs.length; i++) {
    const tb = tabs[i]!;
    assertAllowedKeys(tb, SURFACE_TAB_KEYS, `${loc}.tabs[${i}]`);
    const tbTrigs = (tb["triggers"] as readonly JsonObj[] | undefined) ?? [];
    for (let j = 0; j < tbTrigs.length; j++) {
      assertAllowedKeys(tbTrigs[j], TRIGGER_KEYS, `${loc}.tabs[${i}].triggers[${j}]`);
    }
    if (tb["content"] && typeof tb["content"] === "object") {
      validateSurfaceNode(tb["content"] as JsonObj, `${loc}.tabs[${i}].content`);
    }
  }
  const kpis = (node["kpis"] as readonly JsonObj[] | undefined) ?? [];
  for (let i = 0; i < kpis.length; i++) {
    assertAllowedKeys(kpis[i], SURFACE_KPI_KEYS, `${loc}.kpis[${i}]`);
  }
  const steps = (node["steps"] as readonly JsonObj[] | undefined) ?? [];
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]!;
    assertAllowedKeys(st, new Set(["state", "content", "triggers"]), `${loc}.steps[${i}]`);
    if (st["content"] && typeof st["content"] === "object") {
      validateSurfaceNode(st["content"] as JsonObj, `${loc}.steps[${i}].content`);
    }
  }
}

const HOST_ROOT_KEYS = new Set([
  "$schema",
  "usmVersion",
  "kind",
  "host",
  "description",
  "assembly",
  "defaultProfile",
  "profiles"
]);
const HOST_ASSEMBLY_KEYS = new Set([
  "seedManifests",
  "backendModules",
  "frontendModule",
  "i18nCatalog",
  "defaultLocale"
]);
const HOST_PROFILE_KEYS = new Set([
  "description",
  "mode",
  "http",
  "security",
  "storage",
  "blobs",
  "messaging",
  "defaultPrincipal",
  "personas",
  "bootstrap"
]);
const HOST_HTTP_KEYS = new Set(["host", "port", "maxBodyBytes", "serveFrontend"]);
const HOST_SECURITY_KEYS = new Set(["mode", "oidc", "cors", "systemPrincipal"]);
const HOST_OIDC_KEYS = new Set(["jwksUrl", "inlineJwks", "issuer", "audience", "clockSkewSeconds"]);
const HOST_CORS_KEYS = new Set(["allowedOrigins", "allowCredentials"]);
const HOST_PRINCIPAL_KEYS = new Set(["subject", "tenantId", "roles", "claims"]);
const HOST_PERSONA_KEYS = new Set(["label", "subject", "tenantId", "roles", "claims", "homeRoute"]);
const HOST_STORAGE_KEYS = new Set([
  "adapter",
  "path",
  "connectionString",
  "schema",
  "poolMax",
  "autoMigrateDdl"
]);
const HOST_BLOBS_KEYS = new Set([
  "adapter",
  "directory",
  "endpoint",
  "region",
  "bucket",
  "keyPrefix",
  "accessKeyId",
  "secretAccessKey",
  "signingSecret",
  "objectLockMode",
  "objectLockRetentionDays",
  "maxBytes",
  "allowedMimeTypes",
  "ensureBucket"
]);
const HOST_MESSAGING_KEYS = new Set([
  "adapter",
  "clientId",
  "brokers",
  "partitions",
  "ensureTopics",
  "backgroundWorkerIntervalMs",
  "shutdownTimeoutMs"
]);
const HOST_BOOTSTRAP_KEYS = new Set([
  "seedMessages",
  "seedMessagesIfTopicEmpty",
  "seedSuites",
  "ensureRecords"
]);
const HOST_SEED_MESSAGE_KEYS = new Set(["topic", "fromYaml", "value", "key", "keyField", "headers"]);
const HOST_ENSURE_RECORD_KEYS = new Set([
  "actor",
  "readOperation",
  "targetId",
  "ifMissingCall",
  "body"
]);

export function validateHostManifestStructure(raw: JsonObj, sourceLabel = "HostManifest"): void {
  assertAllowedKeys(raw, HOST_ROOT_KEYS, sourceLabel);
  if (raw["assembly"] && typeof raw["assembly"] === "object") {
    assertAllowedKeys(raw["assembly"], HOST_ASSEMBLY_KEYS, `${sourceLabel}.assembly`);
  }
  const profiles = (raw["profiles"] as JsonObj | undefined) ?? {};
  for (const [pName, pVal] of Object.entries(profiles)) {
    const pLoc = `${sourceLabel}.profiles.${pName}`;
    const pObj = (pVal as JsonObj | undefined) ?? {};
    assertAllowedKeys(pObj, HOST_PROFILE_KEYS, pLoc);
    if (pObj["http"]) assertAllowedKeys(pObj["http"], HOST_HTTP_KEYS, `${pLoc}.http`);
    if (pObj["security"] && typeof pObj["security"] === "object") {
      const sec = pObj["security"] as JsonObj;
      assertAllowedKeys(sec, HOST_SECURITY_KEYS, `${pLoc}.security`);
      if (sec["oidc"]) assertAllowedKeys(sec["oidc"], HOST_OIDC_KEYS, `${pLoc}.security.oidc`);
      if (sec["cors"]) assertAllowedKeys(sec["cors"], HOST_CORS_KEYS, `${pLoc}.security.cors`);
      if (sec["systemPrincipal"]) {
        assertAllowedKeys(sec["systemPrincipal"], HOST_PRINCIPAL_KEYS, `${pLoc}.security.systemPrincipal`);
      }
    }
    if (pObj["storage"]) assertAllowedKeys(pObj["storage"], HOST_STORAGE_KEYS, `${pLoc}.storage`);
    if (pObj["blobs"]) assertAllowedKeys(pObj["blobs"], HOST_BLOBS_KEYS, `${pLoc}.blobs`);
    if (pObj["messaging"]) assertAllowedKeys(pObj["messaging"], HOST_MESSAGING_KEYS, `${pLoc}.messaging`);
    if (pObj["defaultPrincipal"]) {
      assertAllowedKeys(pObj["defaultPrincipal"], HOST_PRINCIPAL_KEYS, `${pLoc}.defaultPrincipal`);
    }
    const personas = (pObj["personas"] as readonly JsonObj[] | undefined) ?? [];
    for (let i = 0; i < personas.length; i++) {
      assertAllowedKeys(personas[i], HOST_PERSONA_KEYS, `${pLoc}.personas[${i}]`);
    }
    if (pObj["bootstrap"] && typeof pObj["bootstrap"] === "object") {
      const bObj = pObj["bootstrap"] as JsonObj;
      assertAllowedKeys(bObj, HOST_BOOTSTRAP_KEYS, `${pLoc}.bootstrap`);
      for (const mKey of ["seedMessages", "seedMessagesIfTopicEmpty"] as const) {
        const list = (bObj[mKey] as readonly JsonObj[] | undefined) ?? [];
        for (let i = 0; i < list.length; i++) {
          assertAllowedKeys(list[i], HOST_SEED_MESSAGE_KEYS, `${pLoc}.bootstrap.${mKey}[${i}]`);
        }
      }
      const ens = (bObj["ensureRecords"] as readonly JsonObj[] | undefined) ?? [];
      for (let i = 0; i < ens.length; i++) {
        const er = ens[i]!;
        assertAllowedKeys(er, HOST_ENSURE_RECORD_KEYS, `${pLoc}.bootstrap.ensureRecords[${i}]`);
        if (er["actor"]) {
          assertAllowedKeys(er["actor"], HOST_PRINCIPAL_KEYS, `${pLoc}.bootstrap.ensureRecords[${i}].actor`);
        }
      }
    }
  }
}
