import type { FilterComparison, FilterOp } from "../core/types.js";
import { createFieldValidationError } from "../errors/problem.js";
import type { RelationalBinding, RelationalColumnRule } from "../spec/model.js";
import type { SqlDatabase } from "./dialect.js";

const SAFE_SQL_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function requireSafeIdentifier(identifier: string, kind: string): string {
  if (!SAFE_SQL_IDENTIFIER.test(identifier)) {
    throw createFieldValidationError("query", kind, `contains illegal SQL identifier: ${identifier}`);
  }
  return identifier;
}

export function toSnakeCase(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    const lower = ch.toLowerCase();
    const isUpper = ch !== lower && ch === ch.toUpperCase();
    if (isUpper && i > 0 && input[i - 1] !== "_") {
      out += "_";
    }
    out += lower;
  }
  return out;
}

export function escapeLikePattern(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function resolveColumnName(
  rules: Map<string, RelationalColumnRule>,
  fieldPath: string,
): string {
  const rule = rules.get(fieldPath);
  if (rule?.column.trim()) {
    return requireSafeIdentifier(rule.column, "column");
  }
  return requireSafeIdentifier(toSnakeCase(fieldPath.replaceAll(".", "_")), "column");
}

export interface CompiledFilters {
  whereClause: string;
  args: unknown[];
}

/**
 * Compiles closed-world FilterComparisons into a parameterized WHERE clause,
 * including EXISTS subqueries for 1:N child paths such as "lines.productId".
 */
export function compileFilters(
  rel: RelationalBinding,
  rootAlias: string,
  filters: FilterComparison[],
  db: SqlDatabase,
): CompiledFilters {
  if (filters.length === 0) {
    return { whereClause: "", args: [] };
  }
  const clauses: string[] = [];
  const args: unknown[] = [];
  const nextPh = (val: unknown): string => {
    args.push(val);
    return db.placeholder(args.length);
  };

  const buildOp = (colRef: string, op: FilterOp, value: unknown): string => {
    switch (op) {
      case "isNull": {
        const expectNull = value === null || value === undefined || String(value).toLowerCase() === "true";
        return expectNull ? `${colRef} IS NULL` : `${colRef} IS NOT NULL`;
      }
      case "in": {
        const items = Array.isArray(value) ? value : [];
        if (items.length === 0) return "1 = 0";
        const phs = items.map((item) => nextPh(item));
        return `${colRef} IN (${phs.join(", ")})`;
      }
      case "eq":
        return `${colRef} = ${nextPh(value)}`;
      case "neq":
        return `${colRef} <> ${nextPh(value)}`;
      case "gt":
        return `${colRef} > ${nextPh(value)}`;
      case "gte":
        return `${colRef} >= ${nextPh(value)}`;
      case "lt":
        return `${colRef} < ${nextPh(value)}`;
      case "lte":
        return `${colRef} <= ${nextPh(value)}`;
      case "contains":
        return `${colRef} LIKE ${nextPh(`%${escapeLikePattern(String(value))}%`)} ESCAPE '\\'`;
      case "containsIgnoreCase":
        return `LOWER(${colRef}) LIKE ${nextPh(`%${escapeLikePattern(String(value).toLowerCase())}%`)} ESCAPE '\\'`;
      case "startsWith":
        return `${colRef} LIKE ${nextPh(`${escapeLikePattern(String(value))}%`)} ESCAPE '\\'`;
      default:
        throw createFieldValidationError("query", "op", `unsupported filter operator: ${String(op)}`);
    }
  };

  for (const filter of filters) {
    const dot = filter.field.indexOf(".");
    if (dot > 0) {
      const prefix = filter.field.slice(0, dot);
      const child = rel.children.get(prefix);
      if (child) {
        const childField = filter.field.slice(dot + 1);
        const childCol = requireSafeIdentifier(toSnakeCase(childField), "filterField");
        const childTable = requireSafeIdentifier(child.table, "childTable");
        const fkCol = requireSafeIdentifier(child.foreignKey, "foreignKey");
        const pkCol = resolveColumnName(rel.columns, rel.primaryKey);
        const inner = buildOp(`c.${childCol}`, filter.op, filter.value);
        clauses.push(
          `EXISTS (SELECT 1 FROM ${childTable} c WHERE c.${fkCol} = ${rootAlias}.${pkCol} AND ${inner})`,
        );
        continue;
      }
    }
    const col = resolveColumnName(rel.columns, filter.field);
    clauses.push(buildOp(`${rootAlias}.${col}`, filter.op, filter.value));
  }

  return { whereClause: ` WHERE ${clauses.join(" AND ")}`, args };
}
