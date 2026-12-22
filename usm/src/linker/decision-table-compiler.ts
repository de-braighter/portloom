import { evaluateDecisionTable } from "../kernel/decision-engine.js";
import { deepEqual } from "../kernel/delta-projector.js";
import type {
  CompiledDecisionRuleRow,
  CompiledDecisionTablePlan,
  DecisionHitPolicy,
  FieldType,
  JsonLogicAst,
  JsonObj
} from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";
import { desugarJsonLogicInput } from "./expr-dsl.js";

export interface ValidatedLibraryDecisionTable {
  readonly name: string;
  readonly hitPolicy: DecisionHitPolicy;
  readonly params: Readonly<Record<string, { readonly type: FieldType }>>;
  readonly returns: FieldType;
  readonly plan: CompiledDecisionTablePlan;
}

const VALID_HIT_POLICIES = new Set<DecisionHitPolicy>(["FIRST", "UNIQUE", "COLLECT", "SUM"]);
const INTERVAL_REGEX = /^([[(])\s*(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)\s*([\])])$/;
const COMPARISON_REGEX = /^(<=|>=|!=|<|>)\s*(.+)$/;

export function parseFeelCellCondition(
  inputExpr: JsonLogicAst,
  inputType: FieldType,
  cellVal: unknown,
  location: string
): { readonly ast: JsonLogicAst; readonly isWildcard: boolean; readonly signature: string } {
  if (cellVal === undefined || cellVal === null || cellVal === "*" || cellVal === "-") {
    return { ast: true, isWildcard: true, signature: "*" };
  }

  if (typeof cellVal === "boolean") {
    if (inputType !== "boolean") {
      throw new SkeletonCompileError(
        "OPERATOR_TYPE_MISMATCH",
        `Boolean cell '${String(cellVal)}' cannot test input of type '${inputType}'`,
        location
      );
    }
    return {
      ast: { "===": [inputExpr, cellVal] },
      isWildcard: false,
      signature: `bool:${String(cellVal)}`
    };
  }

  if (typeof cellVal === "number") {
    if (inputType !== "number" && inputType !== "integer") {
      throw new SkeletonCompileError(
        "OPERATOR_TYPE_MISMATCH",
        `Numeric cell '${String(cellVal)}' cannot test input of type '${inputType}'`,
        location
      );
    }
    if (inputType === "integer" && !Number.isInteger(cellVal)) {
      throw new SkeletonCompileError(
        "INVALID_DECISION_CELL",
        `Float cell '${String(cellVal)}' is invalid for integer column`,
        location
      );
    }
    return {
      ast: { "===": [inputExpr, cellVal] },
      isWildcard: false,
      signature: `num:${String(cellVal)}`
    };
  }

  if (Array.isArray(cellVal)) {
    if (cellVal.length === 0) {
      throw new SkeletonCompileError(
        "INVALID_DECISION_CELL",
        "Decision cell array cannot be empty",
        location
      );
    }
    for (const item of cellVal) {
      const itemType = typeof item;
      const ok =
        (inputType === "string" && itemType === "string") ||
        ((inputType === "number" || inputType === "integer") && itemType === "number") ||
        (inputType === "boolean" && itemType === "boolean");
      if (!ok) {
        throw new SkeletonCompileError(
          "OPERATOR_TYPE_MISMATCH",
          `Set membership element '${String(item)}' does not match column type '${inputType}'`,
          location
        );
      }
    }
    return {
      ast: { in: [inputExpr, cellVal as readonly JsonLogicAst[]] },
      isWildcard: false,
      signature: `in:${JSON.stringify([...cellVal].sort())}`
    };
  }

  if (typeof cellVal === "object") {
    return {
      ast: cellVal as JsonLogicAst,
      isWildcard: false,
      signature: `ast:${JSON.stringify(cellVal)}`
    };
  }

  if (typeof cellVal === "string") {
    const trimmed = cellVal.trim();

    // 1. Interval / Range syntax: [1000..10000), (0..100], [0..500]
    const intMatch = INTERVAL_REGEX.exec(trimmed);
    if (intMatch) {
      if (inputType !== "number" && inputType !== "integer") {
        throw new SkeletonCompileError(
          "OPERATOR_TYPE_MISMATCH",
          `Range interval '${trimmed}' requires numeric input column, got '${inputType}'`,
          location
        );
      }
      const leftBr = intMatch[1]!;
      const low = Number(intMatch[2]!);
      const high = Number(intMatch[3]!);
      const rightBr = intMatch[4]!;
      const validRange = leftBr === "[" && rightBr === "]" ? low <= high : low < high;
      if (!validRange) {
        throw new SkeletonCompileError(
          "INVALID_DECISION_CELL",
          `Inverted or empty range interval '${trimmed}'`,
          location
        );
      }
      const lowerOp = leftBr === "[" ? ">=" : ">";
      const upperOp = rightBr === "]" ? "<=" : "<";
      return {
        ast: {
          and: [{ [lowerOp]: [inputExpr, low] }, { [upperOp]: [inputExpr, high] }]
        },
        isWildcard: false,
        signature: `range:${leftBr}${low}..${high}${rightBr}`
      };
    }

    // 2. Comparison syntax: < 1000, <= 500, > 0, >= 10, != BLOCKED
    const cmpMatch = COMPARISON_REGEX.exec(trimmed);
    if (cmpMatch) {
      const op = cmpMatch[1]!;
      const rhsRaw = cmpMatch[2]!.trim();

      if (op === "!=") {
        const parsedRhs = parseScalarForColumnType(rhsRaw, inputType, location);
        return {
          ast: { "!==": [inputExpr, parsedRhs] },
          isWildcard: false,
          signature: `neq:${String(parsedRhs)}`
        };
      }

      if (inputType !== "number" && inputType !== "integer") {
        throw new SkeletonCompileError(
          "OPERATOR_TYPE_MISMATCH",
          `Numeric comparison '${trimmed}' cannot test input of type '${inputType}'`,
          location
        );
      }
      const numVal = Number(rhsRaw);
      if (!Number.isFinite(numVal)) {
        throw new SkeletonCompileError(
          "INVALID_DECISION_CELL",
          `Invalid numeric threshold in '${trimmed}'`,
          location
        );
      }
      return {
        ast: { [op]: [inputExpr, numVal] },
        isWildcard: false,
        signature: `cmp:${op}:${numVal}`
      };
    }

    // 3. Plain string equality
    if (inputType !== "string") {
      throw new SkeletonCompileError(
        "OPERATOR_TYPE_MISMATCH",
        `String literal '${cellVal}' cannot test input of type '${inputType}'`,
        location
      );
    }
    return {
      ast: { "===": [inputExpr, cellVal] },
      isWildcard: false,
      signature: `str:${cellVal}`
    };
  }

  throw new SkeletonCompileError(
    "INVALID_DECISION_CELL",
    `Unsupported decision cell value '${String(cellVal)}'`,
    location
  );
}

function parseScalarForColumnType(
  raw: string,
  inputType: FieldType,
  location: string
): string | number | boolean {
  const unquoted = raw.replace(/^["']|["']$/g, "");
  if (inputType === "boolean") {
    if (unquoted === "true") return true;
    if (unquoted === "false") return false;
    throw new SkeletonCompileError(
      "INVALID_DECISION_CELL",
      `Expected boolean literal after '!=', got '${raw}'`,
      location
    );
  }
  if (inputType === "number" || inputType === "integer") {
    const n = Number(unquoted);
    if (!Number.isFinite(n)) {
      throw new SkeletonCompileError(
        "INVALID_DECISION_CELL",
        `Expected numeric literal after '!=', got '${raw}'`,
        location
      );
    }
    return n;
  }
  return unquoted;
}

export interface DecisionInputColumnSpec {
  readonly name: string;
  readonly type: FieldType;
  readonly expr: JsonLogicAst;
}

export function compileDecisionTablePlan(opts: {
  readonly tableId: string;
  readonly rawTable: JsonObj;
  readonly columns: readonly DecisionInputColumnSpec[];
  readonly compileResultExpr?: (rawThen: unknown, loc: string) => JsonLogicAst;
  readonly location: string;
}): CompiledDecisionTablePlan {
  const { tableId, rawTable, columns, location } = opts;
  const hitPolicy = (rawTable["hitPolicy"] as DecisionHitPolicy | undefined) ?? "FIRST";
  if (!VALID_HIT_POLICIES.has(hitPolicy)) {
    throw new SkeletonCompileError(
      "INVALID_DECISION_CELL",
      `Unsupported hitPolicy '${String(hitPolicy)}' (expected FIRST, UNIQUE, COLLECT, or SUM)`,
      `${location}.hitPolicy`
    );
  }

  const rawRows = (rawTable["rows"] as readonly JsonObj[] | undefined) ?? [];
  if (rawRows.length === 0) {
    throw new SkeletonCompileError(
      "INCOMPLETE_DECISION_TABLE",
      `Decision table '${tableId}' must declare at least one rule row`,
      `${location}.rows`
    );
  }

  const colMap = new Map(columns.map((c) => [c.name, c]));
  const compiledRows: CompiledDecisionRuleRow[] = [];
  const seenRowIds = new Set<string>();
  const seenSignatures = new Map<string, string>();
  const literalOutcomes = new Set<string>();
  let unconditionalCatchAllSeenAt: string | undefined;

  for (let idx = 0; idx < rawRows.length; idx++) {
    const r = rawRows[idx]!;
    const rowLoc = `${location}.rows[${idx}]`;
    const rowId = typeof r["id"] === "string" && r["id"].trim() ? r["id"].trim() : `R${idx + 1}`;
    if (seenRowIds.has(rowId)) {
      throw new SkeletonCompileError(
        "INVALID_DECISION_CELL",
        `Duplicate rule row id '${rowId}' in decision table '${tableId}'`,
        rowLoc
      );
    }
    seenRowIds.add(rowId);

    if (hitPolicy === "FIRST" && unconditionalCatchAllSeenAt) {
      throw new SkeletonCompileError(
        "UNREACHABLE_DECISION_ROW",
        `Row '${rowId}' in FIRST decision table '${tableId}' is shadowed by earlier catch-all row '${unconditionalCatchAllSeenAt}'`,
        rowLoc
      );
    }

    const whenObj = (r["when"] as JsonObj | undefined) ?? {};
    for (const key of Object.keys(whenObj)) {
      if (!colMap.has(key)) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `Decision row '${rowId}' references undeclared input column '${key}'`,
          `${rowLoc}.when.${key}`
        );
      }
    }

    const predicates: JsonLogicAst[] = [];
    const sigParts: string[] = [];
    let allWildcard = true;

    for (const col of columns) {
      const cell = parseFeelCellCondition(
        col.expr,
        col.type,
        whenObj[col.name],
        `${rowLoc}.when.${col.name}`
      );
      sigParts.push(`${col.name}=${cell.signature}`);
      if (!cell.isWildcard) {
        allWildcard = false;
        predicates.push(cell.ast);
      }
    }

    const rowSig = sigParts.join("&&");
    if (hitPolicy === "UNIQUE" && seenSignatures.has(rowSig)) {
      throw new SkeletonCompileError(
        "UNREACHABLE_DECISION_ROW",
        `UNIQUE decision table '${tableId}' has duplicate condition rows '${seenSignatures.get(rowSig)}' and '${rowId}'`,
        rowLoc
      );
    }
    seenSignatures.set(rowSig, rowId);

    if (allWildcard) {
      unconditionalCatchAllSeenAt = rowId;
    }

    if (!Object.hasOwn(r, "then")) {
      throw new SkeletonCompileError(
        "INVALID_DECISION_CELL",
        `Decision row '${rowId}' is missing 'then' result`,
        rowLoc
      );
    }
    const rawThen = r["then"];
    const resultAst = opts.compileResultExpr
      ? opts.compileResultExpr(rawThen, `${rowLoc}.then`)
      : desugarJsonLogicInput(rawThen, `${rowLoc}.then`);

    if (hitPolicy === "SUM" && typeof resultAst !== "number" && (typeof resultAst !== "object" || resultAst === null)) {
      throw new SkeletonCompileError(
        "OPERATOR_TYPE_MISMATCH",
        `SUM decision table '${tableId}' row '${rowId}' must return a numeric 'then' value`,
        `${rowLoc}.then`
      );
    }

    if (typeof resultAst === "string") {
      literalOutcomes.add(resultAst);
    }

    const conditionAst: JsonLogicAst =
      predicates.length === 0 ? true : predicates.length === 1 ? predicates[0]! : { and: predicates };

    compiledRows.push({
      id: rowId,
      annotation: typeof r["annotation"] === "string" ? r["annotation"] : undefined,
      conditionAst,
      resultAst
    });
  }

  const hasDefaultResult = Object.hasOwn(rawTable, "defaultResult");
  const defaultResultAst = hasDefaultResult
    ? opts.compileResultExpr
      ? opts.compileResultExpr(rawTable["defaultResult"], `${location}.defaultResult`)
      : desugarJsonLogicInput(rawTable["defaultResult"], `${location}.defaultResult`)
    : undefined;

  if (hasDefaultResult && typeof defaultResultAst === "string") {
    literalOutcomes.add(defaultResultAst);
  }

  // Exhaustiveness guarantee for single-result FIRST & UNIQUE tables!
  if ((hitPolicy === "FIRST" || hitPolicy === "UNIQUE") && !unconditionalCatchAllSeenAt && !hasDefaultResult) {
    throw new SkeletonCompileError(
      "INCOMPLETE_DECISION_TABLE",
      `Decision table '${tableId}' (${hitPolicy}) must end with a catch-all wildcard row ('*') or declare 'defaultResult' so every input is covered`,
      location
    );
  }

  return {
    id: tableId,
    hitPolicy,
    rows: compiledRows,
    hasDefaultResult,
    defaultResultAst,
    staticLiteralOutcomes: literalOutcomes.size > 0 ? [...literalOutcomes] : undefined
  };
}

export function compileAndVerifyLibraryDecisionTable(
  libraryName: string,
  tableName: string,
  rawTable: JsonObj
): ValidatedLibraryDecisionTable {
  const loc = `${libraryName}.${tableName}`;
  const rawInputs = (rawTable["inputs"] as JsonObj | undefined) ?? {};
  const params: Record<string, { type: FieldType }> = {};
  const columns: DecisionInputColumnSpec[] = [];

  for (const [colName, colSpecRaw] of Object.entries(rawInputs)) {
    const cType: FieldType =
      typeof colSpecRaw === "string"
        ? (colSpecRaw as FieldType)
        : (((colSpecRaw as JsonObj)["type"] as FieldType | undefined) ?? "string");
    params[colName] = { type: cType };
    columns.push({
      name: colName,
      type: cType,
      expr: { var: colName }
    });
  }

  if (columns.length === 0) {
    throw new SkeletonCompileError(
      "INVALID_DECISION_CELL",
      `Decision table '${loc}' must declare at least one input column`,
      `${loc}.inputs`
    );
  }

  const plan = compileDecisionTablePlan({
    tableId: loc,
    rawTable,
    columns,
    location: loc
  });

  const hitPolicy = plan.hitPolicy;
  const inferredReturn: FieldType =
    hitPolicy === "SUM"
      ? "number"
      : hitPolicy === "COLLECT"
        ? "array"
        : ((rawTable["returns"] as FieldType | undefined) ?? "string");

  // Mandatory self-tests on RuleLibrary decisionTables!
  const tests = (rawTable["tests"] as readonly JsonObj[] | undefined) ?? [];
  if (tests.length === 0) {
    throw new SkeletonCompileError(
      "RULE_SELF_TEST_FAILED",
      `Decision table '${loc}' in RuleLibrary must declare at least one self-test vector`,
      `${loc}.tests`
    );
  }

  for (const tc of tests) {
    const testName = String(tc["name"] ?? "unnamed");
    const given = (tc["given"] as JsonObj | undefined) ?? {};
    const expected = tc["expect"];
    const trace = evaluateDecisionTable(plan, given);
    if (!deepEqual(trace.outcome, expected)) {
      throw new SkeletonCompileError(
        "RULE_SELF_TEST_FAILED",
        `Decision table self-test '${testName}' failed on '${loc}': expected ${JSON.stringify(expected)}, got ${JSON.stringify(trace.outcome)}`,
        loc
      );
    }
    if (Array.isArray(tc["expectMatchedRules"])) {
      if (!deepEqual(trace.matchedRuleIds, tc["expectMatchedRules"])) {
        throw new SkeletonCompileError(
          "RULE_SELF_TEST_FAILED",
          `Decision table self-test '${testName}' matched rules ${JSON.stringify(trace.matchedRuleIds)}, expected ${JSON.stringify(tc["expectMatchedRules"])}`,
          loc
        );
      }
    }
  }

  return {
    name: tableName,
    hitPolicy,
    params,
    returns: inferredReturn,
    plan
  };
}

export function bindDecisionTableParams(
  plan: CompiledDecisionTablePlan,
  bindings: Readonly<Record<string, JsonLogicAst>>,
  substituteFn: (ast: JsonLogicAst, map: Readonly<Record<string, JsonLogicAst>>) => JsonLogicAst
): CompiledDecisionTablePlan {
  return {
    ...plan,
    rows: plan.rows.map((row) => ({
      ...row,
      conditionAst: substituteFn(row.conditionAst, bindings),
      resultAst: substituteFn(row.resultAst, bindings)
    })),
    defaultResultAst:
      plan.defaultResultAst !== undefined ? substituteFn(plan.defaultResultAst, bindings) : undefined
  };
}
