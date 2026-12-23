import type {
  CompiledDecisionTablePlan,
  CompiledFieldDescriptor,
  FieldType,
  JsonLogicAst,
  JsonObj
} from "../kernel/skeleton-types.js";
import {
  bindDecisionTableParams,
  compileDecisionTablePlan,
  type DecisionInputColumnSpec,
  type ValidatedLibraryDecisionTable
} from "./decision-table-compiler.js";
import { SkeletonCompileError } from "./errors.js";
import { desugarJsonLogicInput } from "./expr-dsl.js";
import type { ValidatedLibraryRule, ValidatedRuleLibrary } from "./rule-library.js";

export type ScopeModelsMap = Readonly<
  Record<string, Readonly<Record<string, CompiledFieldDescriptor>>>
>;

const DYNAMIC_SCOPE_ROOT: Readonly<Record<string, CompiledFieldDescriptor>> = Object.freeze({
  __dynamicRoot__: {
    name: "__dynamicRoot__",
    type: "object",
    required: false,
    readOnly: true,
    writeOnly: false
  }
});

export interface InlinedRuleResult {
  readonly ast: JsonLogicAst;
  readonly defaultErrorKey?: string;
}

export function inlineAndTypecheckRule(
  rawExprInput: unknown,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scopeModels: ScopeModelsMap,
  requiredExtensionsOut: Set<string>,
  location: string,
  localDecisionTables?: Readonly<Record<string, CompiledDecisionTablePlan>>
): InlinedRuleResult {
  const rawExpr = desugarJsonLogicInput(rawExprInput, location);
  if (rawExpr && typeof rawExpr === "object" && !Array.isArray(rawExpr)) {
    const obj = rawExpr as JsonObj;
    if (typeof obj["$useDecision"] === "string") {
      const boundPlan = resolveAndBindDecisionTableRef(
        obj["$useDecision"],
        (obj["with"] as JsonObj | undefined) ?? {},
        libraries,
        localDecisionTables,
        scopeModels,
        requiredExtensionsOut,
        location
      );
      const astNode = { evalDecision: boundPlan as unknown as JsonLogicAst };
      typecheckAstNode(astNode, scopeModels, requiredExtensionsOut, location);
      return { ast: astNode };
    }
    if (typeof obj["$useRule"] === "string") {
      const ruleRef = obj["$useRule"];
      const libRule = resolveLibraryRule(libraries, ruleRef, location);
      const withArgs = (obj["with"] as JsonObj | undefined) ?? {};

      // Verify exact parameter match & static argument types
      for (const [paramName, paramSpec] of Object.entries(libRule.params)) {
        if (!Object.hasOwn(withArgs, paramName)) {
          throw new SkeletonCompileError(
            "RULE_PARAM_MISMATCH",
            `Missing required parameter '${paramName}' for rule '${ruleRef}'`,
            location
          );
        }
        const boundExpr = inlineAndTypecheckRule(
          withArgs[paramName],
          libraries,
          scopeModels,
          requiredExtensionsOut,
          `${location}.with.${paramName}`,
          localDecisionTables
        ).ast;
        const inferredArgType = inferExpressionType(boundExpr, scopeModels, `${location}.with.${paramName}`);
        if (inferredArgType && !areTypesCompatible(inferredArgType, paramSpec.type)) {
          throw new SkeletonCompileError(
            "RULE_PARAM_TYPE_MISMATCH",
            `Parameter '${paramName}' of '${ruleRef}' expects '${paramSpec.type}', got '${inferredArgType}'`,
            `${location}.with.${paramName}`
          );
        }
      }

      for (const supplied of Object.keys(withArgs)) {
        if (!Object.hasOwn(libRule.params, supplied)) {
          throw new SkeletonCompileError(
            "RULE_PARAM_MISMATCH",
            `Unknown parameter '${supplied}' passed to rule '${ruleRef}'`,
            location
          );
        }
      }

      const expandedBindings: Record<string, JsonLogicAst> = {};
      for (const [k, v] of Object.entries(withArgs)) {
        expandedBindings[k] = inlineAndTypecheckRule(
          v,
          libraries,
          scopeModels,
          requiredExtensionsOut,
          `${location}.with.${k}`,
          localDecisionTables
        ).ast;
      }

      const inlinedAst = substituteRuleParams(libRule.logic, expandedBindings);
      typecheckAstNode(inlinedAst, scopeModels, requiredExtensionsOut, location);
      return {
        ast: inlinedAst,
        defaultErrorKey: libRule.defaultErrorKey
      };
    }
  }

  const expanded = expandNestedUseRules(
    rawExpr,
    libraries,
    scopeModels,
    requiredExtensionsOut,
    location,
    localDecisionTables
  );
  typecheckAstNode(expanded, scopeModels, requiredExtensionsOut, location);
  return { ast: expanded };
}

function expandNestedUseRules(
  node: unknown,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scopeModels: ScopeModelsMap,
  requiredExtensionsOut: Set<string>,
  location: string,
  localDecisionTables?: Readonly<Record<string, CompiledDecisionTablePlan>>
): JsonLogicAst {
  if (node === null || typeof node !== "object") {
    return (node ?? null) as JsonLogicAst;
  }
  if (Array.isArray(node)) {
    return node.map((item, idx) =>
      expandNestedUseRules(item, libraries, scopeModels, requiredExtensionsOut, `${location}[${idx}]`, localDecisionTables)
    );
  }
  const obj = node as JsonObj;
  if (typeof obj["$useRule"] === "string" || typeof obj["$useDecision"] === "string") {
    return inlineAndTypecheckRule(
      obj,
      libraries,
      scopeModels,
      requiredExtensionsOut,
      location,
      localDecisionTables
    ).ast;
  }
  const opKey = Object.keys(obj)[0];
  if (opKey === "let" && Array.isArray(obj["let"])) {
    const rawList = obj["let"] as readonly unknown[];
    const rawBindings = rawList[0];
    let letScope: ScopeModelsMap = { ...scopeModels };
    const expandedBindings: Record<string, JsonLogicAst> = {};
    if (rawBindings && typeof rawBindings === "object" && !Array.isArray(rawBindings)) {
      for (const [varName, bindVal] of Object.entries(rawBindings as JsonObj)) {
        expandedBindings[varName] = expandNestedUseRules(
          bindVal,
          libraries,
          letScope,
          requiredExtensionsOut,
          `${location}.let.${varName}`,
          localDecisionTables
        );
        letScope = { ...letScope, [varName]: DYNAMIC_SCOPE_ROOT };
      }
    }
    const expandedBody = expandNestedUseRules(
      rawList[1] ?? null,
      libraries,
      letScope,
      requiredExtensionsOut,
      `${location}.let.body`,
      localDecisionTables
    );
    return { let: [expandedBindings, expandedBody] };
  }
  if (
    (opKey === "map" ||
      opKey === "flatMap" ||
      opKey === "filter" ||
      opKey === "find" ||
      opKey === "all" ||
      opKey === "every" ||
      opKey === "some" ||
      opKey === "none" ||
      opKey === "distinct" ||
      opKey === "sortBy") &&
    Array.isArray(obj[opKey])
  ) {
    const rawList = obj[opKey] as readonly unknown[];
    const colAst = expandNestedUseRules(
      rawList[0] ?? null,
      libraries,
      scopeModels,
      requiredExtensionsOut,
      `${location}.${opKey}[0]`,
      localDecisionTables
    );
    const iterScope: ScopeModelsMap = {
      ...scopeModels,
      item: DYNAMIC_SCOPE_ROOT,
      index: {}
    };
    const restAst = rawList.slice(1).map((arg, idx) =>
      expandNestedUseRules(
        arg,
        libraries,
        iterScope,
        requiredExtensionsOut,
        `${location}.${opKey}[${idx + 1}]`,
        localDecisionTables
      )
    );
    return { [opKey]: [colAst, ...restAst] };
  }
  if (opKey === "reduce" && Array.isArray(obj["reduce"])) {
    const rawList = obj["reduce"] as readonly unknown[];
    const colAst = expandNestedUseRules(
      rawList[0] ?? null,
      libraries,
      scopeModels,
      requiredExtensionsOut,
      `${location}.reduce[0]`,
      localDecisionTables
    );
    const stepScope: ScopeModelsMap = {
      ...scopeModels,
      acc: DYNAMIC_SCOPE_ROOT,
      item: DYNAMIC_SCOPE_ROOT,
      index: {}
    };
    const stepAst = expandNestedUseRules(
      rawList[1] ?? null,
      libraries,
      stepScope,
      requiredExtensionsOut,
      `${location}.reduce[1]`,
      localDecisionTables
    );
    const initAst =
      rawList[2] !== undefined
        ? expandNestedUseRules(
            rawList[2],
            libraries,
            scopeModels,
            requiredExtensionsOut,
            `${location}.reduce[2]`,
            localDecisionTables
          )
        : null;
    return { reduce: [colAst, stepAst, initAst] };
  }
  const out: Record<string, JsonLogicAst> = {};
  for (const [op, val] of Object.entries(obj)) {
    out[op] = expandNestedUseRules(
      val,
      libraries,
      scopeModels,
      requiredExtensionsOut,
      `${location}.${op}`,
      localDecisionTables
    );
  }
  return out;
}

function substituteRuleParams(
  node: JsonLogicAst,
  bindings: Readonly<Record<string, JsonLogicAst>>
): JsonLogicAst {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => substituteRuleParams(item, bindings));
  }
  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  if (Object.hasOwn(obj, "var")) {
    const rawVar = obj["var"];
    const varPath = Array.isArray(rawVar) ? String(rawVar[0] ?? "") : String(rawVar ?? "");
    const parts = varPath.split(".");
    const rootParam = parts[0] ?? "";
    const bound = bindings[rootParam];
    if (bound !== undefined && parts.length === 1) {
      return structuredClone(bound);
    }
    if (bound !== undefined && parts.length > 1) {
      if (
        typeof bound === "object" &&
        bound !== null &&
        !Array.isArray(bound) &&
        typeof (bound as Readonly<Record<string, unknown>>)["var"] === "string"
      ) {
        const targetRoot = String((bound as Readonly<Record<string, unknown>>)["var"]);
        return { var: [targetRoot, ...parts.slice(1)].join(".") };
      }
      return { get: [structuredClone(bound), parts.slice(1).join(".")] };
    }
  }
  const out: Record<string, JsonLogicAst> = {};
  for (const [op, child] of Object.entries(obj)) {
    out[op] = substituteRuleParams(child, bindings);
  }
  return out;
}

function resolveLibraryRule(
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  ruleRef: string,
  location: string
): ValidatedLibraryRule {
  const dotIdx = ruleRef.indexOf(".");
  if (dotIdx <= 0) {
    throw new SkeletonCompileError(
      "UNKNOWN_RULE_REFERENCE",
      `Expected '<libraryAlias>.<ruleName>', got '${ruleRef}'`,
      location
    );
  }
  const alias = ruleRef.slice(0, dotIdx);
  const name = ruleRef.slice(dotIdx + 1);
  const lib = libraries[alias];
  if (!lib) {
    throw new SkeletonCompileError("UNKNOWN_RULE_REFERENCE", `Unknown ruleLibrary alias '${alias}'`, location);
  }
  const rule = lib.rules[name];
  if (!rule) {
    throw new SkeletonCompileError(
      "UNKNOWN_RULE_REFERENCE",
      `Rule '${name}' not found in ruleLibrary '${lib.library}'`,
      location
    );
  }
  return rule;
}

function typecheckAstNode(
  node: JsonLogicAst,
  scopeModels: ScopeModelsMap,
  requiredExtensionsOut: Set<string>,
  location: string
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) typecheckAstNode(item, scopeModels, requiredExtensionsOut, location);
    return;
  }

  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  const op = Object.keys(obj)[0];
  if (!op) return;
  const args = obj[op]!;

  if (op === "var") {
    const varPath = Array.isArray(args) ? String(args[0] ?? "") : String(args ?? "");
    resolveVarFieldType(varPath, scopeModels, location);
    return;
  }

  if (op === "evalDecision") {
    const plan = args as unknown as CompiledDecisionTablePlan;
    for (const row of plan.rows) {
      typecheckAstNode(row.conditionAst, scopeModels, requiredExtensionsOut, `${location}.row(${row.id}).when`);
      typecheckAstNode(row.resultAst, scopeModels, requiredExtensionsOut, `${location}.row(${row.id}).then`);
    }
    if (plan.defaultResultAst !== undefined) {
      typecheckAstNode(plan.defaultResultAst, scopeModels, requiredExtensionsOut, `${location}.defaultResult`);
    }
    return;
  }

  if (op === "all" || op === "every" || op === "some" || op === "none") {
    const list = Array.isArray(args) ? args : [args];
    const colAst = list[0] ?? null;
    const predAst = list[1] ?? true;
    typecheckAstNode(colAst, scopeModels, requiredExtensionsOut, `${location}.${op}[0]`);
    const itemProps = resolveArrayItemProperties(colAst, scopeModels) ?? DYNAMIC_SCOPE_ROOT;
    const innerScope: ScopeModelsMap = {
      ...scopeModels,
      item: itemProps,
      index: {}
    };
    typecheckAstNode(predAst, innerScope, requiredExtensionsOut, `${location}.${op}[1]`);
    return;
  }

  if (op === "let") {
    const list = Array.isArray(args) ? args : [args];
    const rawBindings = list[0];
    const bodyAst = list[1] ?? null;
    let letScope: ScopeModelsMap = { ...scopeModels };
    if (rawBindings && typeof rawBindings === "object" && !Array.isArray(rawBindings)) {
      for (const [varName, bindAst] of Object.entries(rawBindings as Readonly<Record<string, JsonLogicAst>>)) {
        typecheckAstNode(bindAst, letScope, requiredExtensionsOut, `${location}.let.${varName}`);
        letScope = {
          ...letScope,
          [varName]: DYNAMIC_SCOPE_ROOT
        };
      }
    }
    typecheckAstNode(bodyAst, letScope, requiredExtensionsOut, `${location}.let.body`);
    return;
  }

  if (op === "obj") {
    if (args && typeof args === "object" && !Array.isArray(args)) {
      for (const [k, vAst] of Object.entries(args as Readonly<Record<string, JsonLogicAst>>)) {
        typecheckAstNode(vAst, scopeModels, requiredExtensionsOut, `${location}.obj.${k}`);
      }
    }
    return;
  }

  if (op === "applyCaps") {
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const specObj = args as Readonly<Record<string, JsonLogicAst>>;
      if (!Object.hasOwn(specObj, "obj") && !Object.hasOwn(specObj, "var")) {
        for (const [k, vAst] of Object.entries(specObj)) {
          typecheckAstNode(vAst, scopeModels, requiredExtensionsOut, `${location}.applyCaps.${k}`);
        }
        return;
      }
    }
    typecheckAstNode(args, scopeModels, requiredExtensionsOut, `${location}.applyCaps`);
    return;
  }

  if (
    op === "filter" ||
    op === "map" ||
    op === "flatMap" ||
    op === "find" ||
    op === "distinct" ||
    op === "sortBy"
  ) {
    const list = Array.isArray(args) ? args : [args];
    const colAst = list[0] ?? null;
    typecheckAstNode(colAst, scopeModels, requiredExtensionsOut, `${location}.${op}[0]`);
    const itemProps = resolveArrayItemProperties(colAst, scopeModels) ?? DYNAMIC_SCOPE_ROOT;
    const innerScope: ScopeModelsMap = {
      ...scopeModels,
      item: itemProps,
      index: {}
    };
    if (list[1] !== undefined) {
      typecheckAstNode(list[1], innerScope, requiredExtensionsOut, `${location}.${op}[1]`);
    }
    if (list[2] !== undefined) {
      typecheckAstNode(list[2], scopeModels, requiredExtensionsOut, `${location}.${op}[2]`);
    }
    return;
  }

  if (op === "reduce") {
    const list = Array.isArray(args) ? args : [args];
    const colAst = list[0] ?? null;
    typecheckAstNode(colAst, scopeModels, requiredExtensionsOut, `${location}.reduce[0]`);
    if (list[2] !== undefined) {
      typecheckAstNode(list[2], scopeModels, requiredExtensionsOut, `${location}.reduce[2]`);
    }
    const itemProps = resolveArrayItemProperties(colAst, scopeModels) ?? DYNAMIC_SCOPE_ROOT;
    const innerScope: ScopeModelsMap = {
      ...scopeModels,
      acc: DYNAMIC_SCOPE_ROOT,
      item: itemProps,
      index: {}
    };
    if (list[1] !== undefined) {
      typecheckAstNode(list[1], innerScope, requiredExtensionsOut, `${location}.reduce[1]`);
    }
    return;
  }

  if (op === "fromEntries") {
    const list = Array.isArray(args) ? args : [args];
    const colAst = list[0] ?? null;
    typecheckAstNode(colAst, scopeModels, requiredExtensionsOut, `${location}.fromEntries[0]`);
    const itemProps = resolveArrayItemProperties(colAst, scopeModels) ?? DYNAMIC_SCOPE_ROOT;
    const innerScope: ScopeModelsMap = {
      ...scopeModels,
      item: itemProps,
      index: {}
    };
    if (list[1] !== undefined) {
      typecheckAstNode(list[1], innerScope, requiredExtensionsOut, `${location}.fromEntries[1]`);
    }
    if (list[2] !== undefined) {
      typecheckAstNode(list[2], innerScope, requiredExtensionsOut, `${location}.fromEntries[2]`);
    }
    return;
  }

  if (op === "groupBy") {
    const list = Array.isArray(args) ? args : [args];
    const colAst = list[0] ?? null;
    typecheckAstNode(colAst, scopeModels, requiredExtensionsOut, `${location}.groupBy[0]`);
    const itemProps = resolveArrayItemProperties(colAst, scopeModels) ?? DYNAMIC_SCOPE_ROOT;
    const itemScope: ScopeModelsMap = {
      ...scopeModels,
      item: itemProps,
      index: {}
    };
    if (list[1] !== undefined) {
      typecheckAstNode(list[1], itemScope, requiredExtensionsOut, `${location}.groupBy[1]`);
    }
    if (list[2] !== undefined) {
      const groupScope: ScopeModelsMap = {
        ...scopeModels,
        groupKey: {},
        count: {},
        items: DYNAMIC_SCOPE_ROOT
      };
      typecheckAstNode(list[2], groupScope, requiredExtensionsOut, `${location}.groupBy[2]`);
    }
    return;
  }

  if (op === "evalFindings") {
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const spec = args as Readonly<Record<string, JsonLogicAst>>;
      if (spec["activeRuleIds"] !== undefined) {
        typecheckAstNode(spec["activeRuleIds"], scopeModels, requiredExtensionsOut, `${location}.evalFindings.activeRuleIds`);
      }
      if (spec["severityOverrides"] !== undefined) {
        typecheckAstNode(spec["severityOverrides"], scopeModels, requiredExtensionsOut, `${location}.evalFindings.severityOverrides`);
      }
      if (spec["organisationId"] !== undefined) {
        typecheckAstNode(spec["organisationId"], scopeModels, requiredExtensionsOut, `${location}.evalFindings.organisationId`);
      }
      const rawRules = Array.isArray(spec["rules"]) ? spec["rules"] : [];
      for (let rIdx = 0; rIdx < rawRules.length; rIdx++) {
        const rawRule = rawRules[rIdx];
        if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) continue;
        const rObj = rawRule as Readonly<Record<string, JsonLogicAst>>;
        const rLoc = `${location}.evalFindings.rules[${String(rObj["id"] ?? rIdx)}]`;
        let ruleScope: ScopeModelsMap = scopeModels;
        if (rObj["forEach"] !== undefined) {
          typecheckAstNode(rObj["forEach"], scopeModels, requiredExtensionsOut, `${rLoc}.forEach`);
          const itemProps = resolveArrayItemProperties(rObj["forEach"], scopeModels) ?? DYNAMIC_SCOPE_ROOT;
          ruleScope = {
            ...scopeModels,
            item: itemProps,
            index: {}
          };
        }
        for (const fieldKey of [
          "when",
          "title",
          "severity",
          "level",
          "source",
          "remedy",
          "text",
          "entryId",
          "subjectId",
          "organisationId",
          "emit"
        ]) {
          if (rObj[fieldKey] !== undefined) {
            typecheckAstNode(rObj[fieldKey]!, ruleScope, requiredExtensionsOut, `${rLoc}.${fieldKey}`);
          }
        }
      }
    }
    return;
  }

  if (op === "updateByKey") {
    const list = Array.isArray(args) ? args : [args];
    const colAst = list[0] ?? null;
    const keyAst = list[1] ?? "";
    const matchAst = list[2] ?? null;
    const patchMap = list[3];
    typecheckAstNode(colAst, scopeModels, requiredExtensionsOut, `${location}.updateByKey[0]`);
    typecheckAstNode(keyAst, scopeModels, requiredExtensionsOut, `${location}.updateByKey[1]`);
    typecheckAstNode(matchAst, scopeModels, requiredExtensionsOut, `${location}.updateByKey[2]`);
    const itemProps = resolveArrayItemProperties(colAst, scopeModels);
    if (typeof keyAst === "string" && itemProps && !Object.hasOwn(itemProps, keyAst)) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `updateByKey key field '${keyAst}' does not exist on target array items`,
        `${location}.updateByKey`
      );
    }
    const innerScope: ScopeModelsMap = itemProps ? { ...scopeModels, item: itemProps } : scopeModels;
    if (patchMap && typeof patchMap === "object" && !Array.isArray(patchMap)) {
      for (const [pKey, pAst] of Object.entries(patchMap as Readonly<Record<string, JsonLogicAst>>)) {
        if (itemProps && !Object.hasOwn(itemProps, pKey)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `updateByKey patch field '${pKey}' does not exist on target array items`,
            `${location}.updateByKey.${pKey}`
          );
        }
        typecheckAstNode(pAst, innerScope, requiredExtensionsOut, `${location}.updateByKey.${pKey}`);
      }
    }
    return;
  }

  if (op === "customFn") {
    const list = Array.isArray(args) ? args : [args];
    if (typeof list[0] === "string") {
      requiredExtensionsOut.add(list[0]);
    }
    for (const item of list.slice(1)) {
      typecheckAstNode(item, scopeModels, requiredExtensionsOut, location);
    }
    return;
  }

  if (Array.isArray(args)) {
    for (const item of args) typecheckAstNode(item, scopeModels, requiredExtensionsOut, `${location}.${op}`);
  } else {
    typecheckAstNode(args, scopeModels, requiredExtensionsOut, `${location}.${op}`);
  }

  if (op === "<" || op === "<=" || op === ">" || op === ">=" || op === "+" || op === "-" || op === "*" || op === "/") {
    const list = Array.isArray(args) ? args : [args];
    for (const arg of list) {
      const t = inferExpressionType(arg, scopeModels, `${location}.${op}`);
      if (t && t !== "number" && t !== "integer") {
        throw new SkeletonCompileError(
          "OPERATOR_TYPE_MISMATCH",
          `Numeric operator '${op}' cannot be applied to operand of type '${t}'`,
          `${location}.${op}`
        );
      }
    }
  }
}

export function resolveVarFieldType(
  varPath: string,
  scopeModels: ScopeModelsMap,
  location: string
): FieldType | undefined {
  if (!varPath) return undefined;
  const parts = varPath.split(".");
  const root = parts[0]!;

  if (root === "now" || root === "state") {
    if (parts.length > 1) {
      throw new SkeletonCompileError("UNKNOWN_VAR_PATH", `Scalar '${root}' has no nested field '${varPath}'`, location);
    }
    return "string";
  }
  if (root === "index" && scopeModels["index"] !== undefined) {
    return "integer";
  }
  if (root === "count" && scopeModels["count"] !== undefined) {
    return "integer";
  }
  if (root === "groupKey" && scopeModels["groupKey"] !== undefined) {
    return "string";
  }
  if (root === "principal") {
    const sub = parts[1];
    if (!sub) return "object";
    if (sub === "subject" || sub === "tenantId") return "string";
    if (sub === "roles") return "array";
    if (sub === "claims") return undefined;
    throw new SkeletonCompileError("UNKNOWN_VAR_PATH", `Unknown principal property '${varPath}'`, location);
  }

  const rootFields = scopeModels[root];
  if (!rootFields) {
    throw new SkeletonCompileError(
      "UNKNOWN_VAR_PATH",
      `Unknown model or scope root '${root}' in var '${varPath}'`,
      location
    );
  }
  if (Object.hasOwn(rootFields, "__dynamicRoot__")) {
    return undefined;
  }

  let currentFields: Readonly<Record<string, CompiledFieldDescriptor>> | undefined = rootFields;
  let currentDesc: CompiledFieldDescriptor | undefined;

  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    if (currentDesc && (currentDesc.type === "string" || currentDesc.type === "array") && seg === "length") {
      return "integer";
    }
    if (currentFields && Object.hasOwn(currentFields, seg)) {
      currentDesc = currentFields[seg]!;
    } else if (i > 1 && currentDesc?.type === "object" && currentDesc.additionalProperties) {
      currentDesc = currentDesc.additionalProperties;
    } else if (i > 1 && currentDesc?.type === "object" && !currentFields) {
      return undefined;
    } else {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `Field '${seg}' in var '${varPath}' does not exist on '${root}'`,
        location
      );
    }
    currentFields =
      currentDesc.type === "object"
        ? currentDesc.properties
        : currentDesc.type === "array"
          ? currentDesc.items?.properties
          : undefined;
  }

  return currentDesc?.type ?? "object";
}

function inferExpressionType(
  node: JsonLogicAst,
  scopeModels: ScopeModelsMap,
  location: string
): FieldType | undefined {
  if (typeof node === "boolean") return "boolean";
  if (typeof node === "number") return Number.isInteger(node) ? "integer" : "number";
  if (typeof node === "string") return "string";
  if (node === null || Array.isArray(node)) return undefined;
  const objNode = node as Readonly<Record<string, JsonLogicAst>>;
  const op = Object.keys(objNode)[0];
  if (!op) return undefined;
  const args = objNode[op]!;

  if (op === "var") {
    const varPath = Array.isArray(args) ? String(args[0] ?? "") : String(args ?? "");
    return resolveVarFieldType(varPath, scopeModels, location);
  }
  if (op === "evalDecision") {
    const plan = args as unknown as CompiledDecisionTablePlan;
    if (plan.hitPolicy === "SUM") return "number";
    if (plan.hitPolicy === "COLLECT") return "array";
    const firstRow = plan.rows[0];
    return firstRow ? inferExpressionType(firstRow.resultAst, scopeModels, location) : undefined;
  }
  if (op === "len" || op === "count" || op === "ceil" || op === "floor" || op === "daysBetween") return "integer";
  if (
    op === "updateByKey" ||
    op === "filter" ||
    op === "map" ||
    op === "flatMap" ||
    op === "distinct" ||
    op === "groupBy" ||
    op === "sortBy" ||
    op === "slice" ||
    op === "append" ||
    op === "keys" ||
    op === "values" ||
    op === "entries" ||
    op === "split" ||
    op === "range" ||
    op === "deterministicSample" ||
    op === "parseCsv" ||
    op === "evalFindings" ||
    op === "bundleFindingsToTasks"
  ) {
    return "array";
  }
  if (op === "obj" || op === "fromEntries" || op === "setKey" || op === "omitKey" || op === "applyCaps" || op === "isoWeek") {
    return "object";
  }
  if (op === "let") {
    const list = Array.isArray(args) ? args : [args];
    let letScope: ScopeModelsMap = { ...scopeModels };
    if (list[0] && typeof list[0] === "object" && !Array.isArray(list[0])) {
      for (const k of Object.keys(list[0] as JsonObj)) {
        letScope = { ...letScope, [k]: DYNAMIC_SCOPE_ROOT };
      }
    }
    return list[1] !== undefined ? inferExpressionType(list[1], letScope, location) : undefined;
  }
  if (op === "all" || op === "every" || op === "some" || op === "none" || op === "startsWith" || op === "regexMatch") {
    return "boolean";
  }
  if (op === "cat" || op === "substr" || op === "trim" || op === "lower" || op === "upper" || op === "join" || op === "padStart" || op === "hashKey" || op === "colLetters") {
    return "string";
  }
  if (op === "colNumber" || op === "indexOf") {
    return "integer";
  }
  if (op === "parseCsv" || op === "parseXlsx" || op === "inspectWorkbook") {
    return "object";
  }
  if (op === "reduce") {
    const list = Array.isArray(args) ? args : [args];
    return list[2] !== undefined ? inferExpressionType(list[2], scopeModels, location) : undefined;
  }
  if (
    op === "sum" ||
    op === "sumMap" ||
    op === "+" ||
    op === "-" ||
    op === "*" ||
    op === "/" ||
    op === "%" ||
    op === "min" ||
    op === "max" ||
    op === "round" ||
    op === "abs"
  ) {
    return "number";
  }
  if (
    op === "and" ||
    op === "or" ||
    op === "!" ||
    op === "!!" ||
    op === "===" ||
    op === "!==" ||
    op === "==" ||
    op === "!=" ||
    op === "<" ||
    op === "<=" ||
    op === ">" ||
    op === ">=" ||
    op === "in"
  ) {
    return "boolean";
  }
  return undefined;
}

function resolveArrayItemProperties(
  colAst: JsonLogicAst,
  scopeModels: ScopeModelsMap
): Readonly<Record<string, CompiledFieldDescriptor>> | undefined {
  if (!colAst || typeof colAst !== "object" || Array.isArray(colAst)) return undefined;
  const rawVar = (colAst as Readonly<Record<string, unknown>>)["var"];
  const varPath = Array.isArray(rawVar)
    ? String(rawVar[0] ?? "")
    : typeof rawVar === "string"
      ? rawVar
      : "";
  if (!varPath) return undefined;
  const parts = varPath.split(".");
  let fields: Readonly<Record<string, CompiledFieldDescriptor>> | undefined = scopeModels[parts[0]!];
  let curDesc: CompiledFieldDescriptor | undefined;
  for (let i = 1; i < parts.length; i++) {
    curDesc = fields?.[parts[i]!];
    if (!curDesc) return undefined;
    fields = curDesc.properties;
  }
  return curDesc?.type === "array" ? curDesc.items?.properties : undefined;
}

function areTypesCompatible(actual: FieldType, expected: FieldType): boolean {
  if (actual === expected) return true;
  if ((actual === "integer" || actual === "number") && (expected === "number" || expected === "integer")) {
    return true;
  }
  return false;
}

export function sortDerivationsTopologically(
  rootAlias: string | readonly string[],
  derivations: Readonly<Record<string, JsonLogicAst>>,
  location: string,
  allowPreStateSelfRead = false
): string[] {
  const aliases = new Set(typeof rootAlias === "string" ? [rootAlias] : rootAlias);
  const primaryLabel = typeof rootAlias === "string" ? rootAlias : (rootAlias[0] ?? "entity");
  const fields = Object.keys(derivations);
  const fieldSet = new Set(fields);
  const deps = new Map<string, Set<string>>();

  for (const [field, ast] of Object.entries(derivations)) {
    const referenced = new Set<string>();
    collectReferencedFieldsOnRoots(ast, aliases, referenced);
    const filtered = new Set(
      [...referenced].filter((r) => fieldSet.has(r) && (!allowPreStateSelfRead || r !== field))
    );
    deps.set(field, filtered);
  }

  const state = new Map<string, "visiting" | "done">();
  const ordered: string[] = [];

  const visit = (f: string): void => {
    const st = state.get(f);
    if (st === "done") return;
    if (st === "visiting") {
      throw new SkeletonCompileError(
        "DERIVATION_CYCLE",
        `Cyclic field derivation detected involving '${primaryLabel}.${f}'`,
        location
      );
    }
    state.set(f, "visiting");
    for (const dep of deps.get(f) ?? []) {
      visit(dep);
    }
    state.set(f, "done");
    ordered.push(f);
  };

  for (const f of fields) {
    visit(f);
  }

  return ordered;
}

export function verifyStateLiteralsInAst(
  node: JsonLogicAst,
  knownStates: ReadonlySet<string>,
  location: string
): void {
  if (node === null || typeof node !== "object" || knownStates.size === 0) return;
  if (Array.isArray(node)) {
    for (const item of node) verifyStateLiteralsInAst(item, knownStates, location);
    return;
  }
  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  const op = Object.keys(obj)[0];
  if (!op) return;
  const args = obj[op]!;

  if (op === "evalDecision") {
    const plan = args as unknown as CompiledDecisionTablePlan;
    for (const row of plan.rows) {
      verifyStateLiteralsInAst(row.conditionAst, knownStates, `${location}.row(${row.id})`);
      verifyStateLiteralsInAst(row.resultAst, knownStates, `${location}.row(${row.id})`);
    }
    return;
  }

  const isStateVar = (n: JsonLogicAst): boolean =>
    Boolean(n && typeof n === "object" && !Array.isArray(n) && (n as Readonly<Record<string, unknown>>)["var"] === "state");

  if ((op === "===" || op === "!==" || op === "==" || op === "!=") && Array.isArray(args) && args.length === 2) {
    const lit = isStateVar(args[0]!) ? args[1] : isStateVar(args[1]!) ? args[0] : undefined;
    if (typeof lit === "string" && !knownStates.has(lit)) {
      throw new SkeletonCompileError(
        "UNKNOWN_STATE_TARGET",
        `Rule compares 'state' against unknown state '${lit}'`,
        location
      );
    }
  }

  if (op === "in" && Array.isArray(args) && args.length === 2 && isStateVar(args[0]!) && Array.isArray(args[1])) {
    for (const item of args[1]) {
      if (typeof item === "string" && !knownStates.has(item)) {
        throw new SkeletonCompileError(
          "UNKNOWN_STATE_TARGET",
          `Rule checks 'state' membership against unknown state '${item}'`,
          location
        );
      }
    }
  }

  if (Array.isArray(args)) {
    for (const item of args) verifyStateLiteralsInAst(item, knownStates, location);
  } else {
    verifyStateLiteralsInAst(args, knownStates, location);
  }
}

function collectReferencedFieldsOnRoots(
  node: JsonLogicAst,
  rootAliases: ReadonlySet<string>,
  out: Set<string>
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectReferencedFieldsOnRoots(item, rootAliases, out);
    return;
  }
  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  if (Object.hasOwn(obj, "var")) {
    const rawVar = obj["var"];
    const path = Array.isArray(rawVar) ? String(rawVar[0] ?? "") : String(rawVar ?? "");
    const parts = path.split(".");
    if (parts[0] && rootAliases.has(parts[0]) && parts[1]) {
      out.add(parts[1]);
    }
    return;
  }
  for (const child of Object.values(obj)) {
    collectReferencedFieldsOnRoots(child, rootAliases, out);
  }
}

export function resolveAndBindDecisionTableRef(
  tableRef: string,
  withArgs: JsonObj,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  localDecisionTables: Readonly<Record<string, CompiledDecisionTablePlan>> | undefined,
  scopeModels: ScopeModelsMap,
  requiredExtensionsOut: Set<string>,
  location: string
): CompiledDecisionTablePlan {
  if (!tableRef.includes(".")) {
    const local = localDecisionTables?.[tableRef];
    if (!local) {
      throw new SkeletonCompileError(
        "UNKNOWN_RULE_REFERENCE",
        `Unknown local decisionTable '${tableRef}'`,
        location
      );
    }
    return local;
  }

  const dotIdx = tableRef.indexOf(".");
  const alias = tableRef.slice(0, dotIdx);
  const name = tableRef.slice(dotIdx + 1);
  const lib = libraries[alias];
  if (!lib) {
    throw new SkeletonCompileError(
      "UNKNOWN_RULE_REFERENCE",
      `Unknown ruleLibrary alias '${alias}' in decisionTable ref '${tableRef}'`,
      location
    );
  }
  const libTable: ValidatedLibraryDecisionTable | undefined = lib.decisionTables[name];
  if (!libTable) {
    throw new SkeletonCompileError(
      "UNKNOWN_RULE_REFERENCE",
      `DecisionTable '${name}' not found in ruleLibrary '${lib.library}'`,
      location
    );
  }

  for (const [paramName, paramSpec] of Object.entries(libTable.params)) {
    if (!Object.hasOwn(withArgs, paramName)) {
      throw new SkeletonCompileError(
        "RULE_PARAM_MISMATCH",
        `Missing required input parameter '${paramName}' for decisionTable '${tableRef}'`,
        location
      );
    }
    const boundExpr = inlineAndTypecheckRule(
      withArgs[paramName],
      libraries,
      scopeModels,
      requiredExtensionsOut,
      `${location}.with.${paramName}`,
      localDecisionTables
    ).ast;
    const inferredType = inferExpressionType(boundExpr, scopeModels, `${location}.with.${paramName}`);
    if (inferredType && !areTypesCompatible(inferredType, paramSpec.type)) {
      throw new SkeletonCompileError(
        "RULE_PARAM_TYPE_MISMATCH",
        `DecisionTable '${tableRef}' input '${paramName}' expects '${paramSpec.type}', got '${inferredType}'`,
        `${location}.with.${paramName}`
      );
    }
  }

  for (const supplied of Object.keys(withArgs)) {
    if (!Object.hasOwn(libTable.params, supplied)) {
      throw new SkeletonCompileError(
        "RULE_PARAM_MISMATCH",
        `Unknown input parameter '${supplied}' passed to decisionTable '${tableRef}'`,
        location
      );
    }
  }

  const bindings: Record<string, JsonLogicAst> = {};
  for (const [k, v] of Object.entries(withArgs)) {
    bindings[k] = inlineAndTypecheckRule(
      v,
      libraries,
      scopeModels,
      requiredExtensionsOut,
      `${location}.with.${k}`,
      localDecisionTables
    ).ast;
  }

  return bindDecisionTableParams(libTable.plan, bindings, substituteRuleParams);
}

export function compileModuleDecisionTables(
  rawTables: JsonObj | undefined,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scopeModels: ScopeModelsMap,
  requiredExtensionsOut: Set<string>,
  locationPrefix = "rules.decisionTables"
): Record<string, CompiledDecisionTablePlan> {
  const compiled: Record<string, CompiledDecisionTablePlan> = {};
  if (!rawTables) return compiled;

  for (const [tableName, rawTableVal] of Object.entries(rawTables)) {
    const rawTable = rawTableVal as JsonObj;
    const loc = `${locationPrefix}.${tableName}`;

    // Option A: Re-export / bind a parameterized RuleLibrary decisionTable
    if (typeof rawTable["$useDecision"] === "string") {
      compiled[tableName] = {
        ...resolveAndBindDecisionTableRef(
          rawTable["$useDecision"],
          (rawTable["with"] as JsonObj | undefined) ?? {},
          libraries,
          compiled,
          scopeModels,
          requiredExtensionsOut,
          loc
        ),
        id: tableName
      };
      continue;
    }

    // Option B: Inline module decisionTable binding expressions directly against scopeModels
    const rawInputs = (rawTable["inputs"] as JsonObj | undefined) ?? {};
    const columns: DecisionInputColumnSpec[] = [];
    for (const [colName, colSpecRaw] of Object.entries(rawInputs)) {
      const colLoc = `${loc}.inputs.${colName}`;
      const colObj =
        colSpecRaw && typeof colSpecRaw === "object" && !Array.isArray(colSpecRaw)
          ? (colSpecRaw as JsonObj)
          : undefined;
      const hasExplicitExpr = Boolean(colObj && Object.hasOwn(colObj, "expr"));
      const exprRaw = hasExplicitExpr
        ? colObj!["expr"]
        : typeof colSpecRaw === "string"
          ? { var: colSpecRaw }
          : colSpecRaw;
      const compiledExpr = inlineAndTypecheckRule(
        exprRaw,
        libraries,
        scopeModels,
        requiredExtensionsOut,
        colLoc,
        compiled
      ).ast;
      const explicitType = hasExplicitExpr ? (colObj!["type"] as FieldType | undefined) : undefined;
      const inferredType =
        explicitType ?? inferExpressionType(compiledExpr, scopeModels, colLoc) ?? "string";

      columns.push({
        name: colName,
        type: inferredType,
        expr: compiledExpr
      });
    }

    if (columns.length === 0) {
      throw new SkeletonCompileError(
        "INVALID_DECISION_CELL",
        `Decision table '${tableName}' must declare at least one input column`,
        `${loc}.inputs`
      );
    }

    compiled[tableName] = compileDecisionTablePlan({
      tableId: tableName,
      rawTable,
      columns,
      compileResultExpr: (rawThen, thenLoc) =>
        inlineAndTypecheckRule(rawThen, libraries, scopeModels, requiredExtensionsOut, thenLoc, compiled).ast,
      location: loc
    });
  }

  return compiled;
}
