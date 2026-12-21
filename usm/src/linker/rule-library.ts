import { deepEqual } from "../kernel/delta-projector.js";
import { evalJsonLogic } from "../kernel/json-logic.js";
import type { FieldType, JsonLogicAst, JsonObj } from "../kernel/skeleton-types.js";
import {
  compileAndVerifyLibraryDecisionTable,
  type ValidatedLibraryDecisionTable
} from "./decision-table-compiler.js";
import { SkeletonCompileError } from "./errors.js";
import { validateRuleLibraryStructure } from "./structural-validator.js";

export interface ValidatedLibraryRule {
  readonly name: string;
  readonly params: Readonly<Record<string, { readonly type: FieldType; readonly itemType?: FieldType }>>;
  readonly returns: "boolean" | "number" | "integer" | "string";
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

    const logic = ruleDef["logic"] as JsonLogicAst;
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
  location: string
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) verifyRuleOnlyUsesDeclaredParams(item, params, location);
    return;
  }
  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  if (Object.hasOwn(obj, "var")) {
    const rawVar = obj["var"];
    const varPath = Array.isArray(rawVar) ? String(rawVar[0] ?? "") : String(rawVar ?? "");
    const rootParam = varPath.split(".")[0] ?? "";
    if (!rootParam || !Object.hasOwn(params, rootParam)) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `Rule references undeclared parameter '${rootParam}' (var '${varPath}')`,
        location
      );
    }
    return;
  }
  for (const child of Object.values(obj)) {
    verifyRuleOnlyUsesDeclaredParams(child, params, location);
  }
}
