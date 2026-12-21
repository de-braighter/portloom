import type {
  CompiledFieldDescriptor,
  FieldType,
  JsonLogicAst,
  JsonObj
} from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";
import type { ValidatedLibraryRule, ValidatedRuleLibrary } from "./rule-library.js";

export type ScopeModelsMap = Readonly<
  Record<string, Readonly<Record<string, CompiledFieldDescriptor>>>
>;

export interface InlinedRuleResult {
  readonly ast: JsonLogicAst;
  readonly defaultErrorKey?: string;
}

export function inlineAndTypecheckRule(
  rawExpr: unknown,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scopeModels: ScopeModelsMap,
  requiredExtensionsOut: Set<string>,
  location: string
): InlinedRuleResult {
  if (rawExpr && typeof rawExpr === "object" && !Array.isArray(rawExpr)) {
    const obj = rawExpr as JsonObj;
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
          `${location}.with.${paramName}`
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
          `${location}.with.${k}`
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

  const expanded = expandNestedUseRules(rawExpr, libraries, scopeModels, requiredExtensionsOut, location);
  typecheckAstNode(expanded, scopeModels, requiredExtensionsOut, location);
  return { ast: expanded };
}

function expandNestedUseRules(
  node: unknown,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scopeModels: ScopeModelsMap,
  requiredExtensionsOut: Set<string>,
  location: string
): JsonLogicAst {
  if (node === null || typeof node !== "object") {
    return (node ?? null) as JsonLogicAst;
  }
  if (Array.isArray(node)) {
    return node.map((item, idx) =>
      expandNestedUseRules(item, libraries, scopeModels, requiredExtensionsOut, `${location}[${idx}]`)
    );
  }
  const obj = node as JsonObj;
  if (typeof obj["$useRule"] === "string") {
    return inlineAndTypecheckRule(obj, libraries, scopeModels, requiredExtensionsOut, location).ast;
  }
  const out: Record<string, JsonLogicAst> = {};
  for (const [op, val] of Object.entries(obj)) {
    out[op] = expandNestedUseRules(val, libraries, scopeModels, requiredExtensionsOut, `${location}.${op}`);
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
    if (
      bound &&
      typeof bound === "object" &&
      !Array.isArray(bound) &&
      typeof (bound as Readonly<Record<string, unknown>>)["var"] === "string"
    ) {
      const targetRoot = String((bound as Readonly<Record<string, unknown>>)["var"]);
      return { var: [targetRoot, ...parts.slice(1)].join(".") };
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

  if (root === "now") return "string";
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

  let currentFields: Readonly<Record<string, CompiledFieldDescriptor>> | undefined = rootFields;
  let currentDesc: CompiledFieldDescriptor | undefined;

  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    if (currentDesc && (currentDesc.type === "string" || currentDesc.type === "array") && seg === "length") {
      return "integer";
    }
    if (!currentFields || !Object.hasOwn(currentFields, seg)) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `Field '${seg}' in var '${varPath}' does not exist on '${root}'`,
        location
      );
    }
    currentDesc = currentFields[seg]!;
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
  if (op === "len" || op === "count") return "integer";
  if (op === "cat" || op === "substr") return "string";
  if (op === "sum" || op === "sumMap" || op === "+" || op === "-" || op === "*" || op === "/") return "number";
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
  location: string
): string[] {
  const aliases = new Set(typeof rootAlias === "string" ? [rootAlias] : rootAlias);
  const primaryLabel = typeof rootAlias === "string" ? rootAlias : (rootAlias[0] ?? "entity");
  const fields = Object.keys(derivations);
  const fieldSet = new Set(fields);
  const deps = new Map<string, Set<string>>();

  for (const [field, ast] of Object.entries(derivations)) {
    const referenced = new Set<string>();
    collectReferencedFieldsOnRoots(ast, aliases, referenced);
    const filtered = new Set([...referenced].filter((r) => fieldSet.has(r)));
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
