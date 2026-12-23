import { deepEqual } from "../kernel/delta-projector.js";
import { evalJsonLogic } from "../kernel/json-logic.js";
import type { FieldType, JsonLogicAst, JsonObj } from "../kernel/skeleton-types.js";
import {
  compileAndVerifyLibraryDecisionTable,
  type ValidatedLibraryDecisionTable
} from "./decision-table-compiler.js";
import { SkeletonCompileError } from "./errors.js";
import { desugarJsonLogicInput } from "./expr-dsl.js";
import { validateRuleLibraryStructure } from "./structural-validator.js";

export interface ValidatedLibraryRule {
  readonly name: string;
  readonly params: Readonly<Record<string, { readonly type: FieldType; readonly itemType?: FieldType }>>;
  readonly returns: FieldType;
  readonly defaultErrorKey?: string;
  readonly logic: JsonLogicAst;
}

export interface ValidatedRuleLibrary {
  readonly library: string;
  readonly version: string;
  readonly rules: Readonly<Record<string, ValidatedLibraryRule>>;
  readonly decisionTables: Readonly<Record<string, ValidatedLibraryDecisionTable>>;
}

export function compileAndVerifyRuleLibrary(raw: JsonObj, sourceLabel = "RuleLibrary"): ValidatedRuleLibrary {
  if (raw["usmVersion"] !== "1.0" || raw["kind"] !== "RuleLibrary") {
    throw new SkeletonCompileError(
      "INVALID_MODULE_HEADER",
      `Expected usmVersion='1.0' and kind='RuleLibrary'`,
      sourceLabel
    );
  }
  validateRuleLibraryStructure(raw, sourceLabel);
  const libraryName = String(raw["library"] ?? "");
  const version = String(raw["version"] ?? "");
  const rawRules = (raw["rules"] as JsonObj | undefined) ?? {};
  const rawTables = (raw["decisionTables"] as JsonObj | undefined) ?? {};
  if (!libraryName || (Object.keys(rawRules).length === 0 && Object.keys(rawTables).length === 0)) {
    throw new SkeletonCompileError(
      "INVALID_MODULE_HEADER",
      "RuleLibrary requires 'library' and non-empty 'rules' or 'decisionTables'",
      sourceLabel
    );
  }

  const compiledRules: Record<string, ValidatedLibraryRule> = {};
  const compiledTables: Record<string, ValidatedLibraryDecisionTable> = {};

  for (const [ruleName, ruleDefRaw] of Object.entries(rawRules)) {
    const ruleDef = ruleDefRaw as JsonObj;
    const loc = `${libraryName}.${ruleName}`;
    const rawParams = (ruleDef["params"] as JsonObj | undefined) ?? {};
    const params: Record<string, { type: FieldType; itemType?: FieldType }> = {};

    for (const [paramName, paramSchemaRaw] of Object.entries(rawParams)) {
      const pSchema = paramSchemaRaw as JsonObj;
      const pType = (pSchema["type"] as FieldType | undefined) ?? "string";
      const itemsObj = pSchema["items"] as JsonObj | undefined;
      params[paramName] = {
        type: pType,
        itemType: itemsObj?.["type"] as FieldType | undefined
      };
    }

    const logic = desugarJsonLogicInput(ruleDef["logic"], `${loc}.logic`);
    verifyRuleOnlyUsesDeclaredParams(logic, params, loc);

    const tests = (ruleDef["tests"] as readonly JsonObj[] | undefined) ?? [];
    if (tests.length === 0) {
      throw new SkeletonCompileError(
        "RULE_SELF_TEST_FAILED",
        `Rule '${loc}' must declare at least one self-test vector`,
        loc
      );
    }

    for (const testCase of tests) {
      const testName = String(testCase["name"] ?? "unnamed");
      const given = (testCase["given"] as JsonObj | undefined) ?? {};
      const expected = testCase["expect"];
      const actual = evalJsonLogic(logic, given);
      if (!deepEqual(actual, expected)) {
        throw new SkeletonCompileError(
          "RULE_SELF_TEST_FAILED",
          `Self-test '${testName}' failed: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
          loc
        );
      }
    }

    compiledRules[ruleName] = {
      name: ruleName,
      params,
      returns: (ruleDef["returns"] as ValidatedLibraryRule["returns"]) ?? "boolean",
      defaultErrorKey: typeof ruleDef["defaultErrorKey"] === "string" ? ruleDef["defaultErrorKey"] : undefined,
      logic
    };
  }

  for (const [tableName, tableRawVal] of Object.entries(rawTables)) {
    compiledTables[tableName] = compileAndVerifyLibraryDecisionTable(
      libraryName,
      tableName,
      tableRawVal as JsonObj
    );
  }

  return {
    library: libraryName,
    version,
    rules: compiledRules,
    decisionTables: compiledTables
  };
}

function verifyRuleOnlyUsesDeclaredParams(
  node: JsonLogicAst,
  params: Readonly<Record<string, unknown>>,
  location: string,
  lexicalVars: ReadonlySet<string> = new Set()
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) verifyRuleOnlyUsesDeclaredParams(item, params, location, lexicalVars);
    return;
  }
  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  if (Object.hasOwn(obj, "var")) {
    const rawVar = obj["var"];
    const varPath = Array.isArray(rawVar) ? String(rawVar[0] ?? "") : String(rawVar ?? "");
    const rootParam = varPath.split(".")[0] ?? "";
    if (lexicalVars.has(rootParam)) {
      return;
    }
    if (!rootParam || !Object.hasOwn(params, rootParam)) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `Rule references undeclared parameter '${rootParam}' (var '${varPath}')`,
        location
      );
    }
    return;
  }

  const op = Object.keys(obj)[0];
  const args = op ? obj[op] : undefined;

  if (op === "let" && Array.isArray(args)) {
    const rawBindings = args[0];
    const nextLexical = new Set(lexicalVars);
    if (rawBindings && typeof rawBindings === "object" && !Array.isArray(rawBindings)) {
      for (const [bKey, bAst] of Object.entries(rawBindings as Readonly<Record<string, JsonLogicAst>>)) {
        verifyRuleOnlyUsesDeclaredParams(bAst, params, `${location}.let.${bKey}`, nextLexical);
        nextLexical.add(bKey);
      }
    }
    if (args[1] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(args[1], params, `${location}.let.body`, nextLexical);
    }
    return;
  }

  if (
    (op === "all" ||
      op === "every" ||
      op === "some" ||
      op === "none" ||
      op === "filter" ||
      op === "map" ||
      op === "flatMap" ||
      op === "find" ||
      op === "distinct" ||
      op === "sortBy" ||
      op === "fromEntries" ||
      op === "updateByKey") &&
    Array.isArray(args)
  ) {
    if (args[0] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(args[0], params, `${location}.${op}[0]`, lexicalVars);
    }
    const itemLexical = new Set([...lexicalVars, "item", "index"]);
    for (let i = 1; i < args.length; i++) {
      verifyRuleOnlyUsesDeclaredParams(args[i]!, params, `${location}.${op}[${String(i)}]`, itemLexical);
    }
    return;
  }

  if (op === "reduce" && Array.isArray(args)) {
    if (args[0] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(args[0], params, `${location}.reduce[0]`, lexicalVars);
    }
    if (args[2] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(args[2], params, `${location}.reduce[2]`, lexicalVars);
    }
    if (args[1] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(
        args[1],
        params,
        `${location}.reduce[1]`,
        new Set([...lexicalVars, "acc", "item", "index"])
      );
    }
    return;
  }

  if (op === "groupBy" && Array.isArray(args)) {
    if (args[0] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(args[0], params, `${location}.groupBy[0]`, lexicalVars);
    }
    if (args[1] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(
        args[1],
        params,
        `${location}.groupBy[1]`,
        new Set([...lexicalVars, "item", "index"])
      );
    }
    if (args[2] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(
        args[2],
        params,
        `${location}.groupBy[2]`,
        new Set([...lexicalVars, "groupKey", "items", "count"])
      );
    }
    return;
  }

  if (op === "evalFindings" && args && typeof args === "object" && !Array.isArray(args)) {
    const spec = args as Readonly<Record<string, JsonLogicAst>>;
    if (spec["activeRuleIds"] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(spec["activeRuleIds"], params, `${location}.activeRuleIds`, lexicalVars);
    }
    if (spec["organisationId"] !== undefined) {
      verifyRuleOnlyUsesDeclaredParams(spec["organisationId"], params, `${location}.organisationId`, lexicalVars);
    }
    const rawRules = Array.isArray(spec["rules"]) ? spec["rules"] : [];
    for (const r of rawRules) {
      if (!r || typeof r !== "object" || Array.isArray(r)) continue;
      const rObj = r as Readonly<Record<string, JsonLogicAst>>;
      let rLex = lexicalVars;
      if (rObj["forEach"] !== undefined) {
        verifyRuleOnlyUsesDeclaredParams(rObj["forEach"], params, `${location}.forEach`, lexicalVars);
        rLex = new Set([...lexicalVars, "item", "index"]);
      }
      for (const [k, v] of Object.entries(rObj)) {
        if (k === "id" || k === "forEach") continue;
        verifyRuleOnlyUsesDeclaredParams(v, params, `${location}.${k}`, rLex);
      }
    }
    return;
  }

  for (const child of Object.values(obj)) {
    verifyRuleOnlyUsesDeclaredParams(child, params, location, lexicalVars);
  }
}
