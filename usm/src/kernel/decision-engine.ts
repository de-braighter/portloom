import { evalJsonLogic, evalPredicate } from "./json-logic.js";
import type { DecisionExecutionTrace, ExtensionPort } from "./ports.js";
import type { CompiledDecisionTablePlan, JsonObj } from "./skeleton-types.js";

export class DecisionEvaluationError extends Error {
  constructor(
    public readonly tableId: string,
    public readonly errorKey: string,
    message: string
  ) {
    super(message);
    this.name = "DecisionEvaluationError";
  }
}

function toFiniteNumber(val: unknown): number {
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : 0;
}

export function evaluateDecisionTable(
  table: CompiledDecisionTablePlan,
  scope: JsonObj,
  extensions?: ExtensionPort
): DecisionExecutionTrace {
  switch (table.hitPolicy) {
    case "FIRST": {
      for (const row of table.rows) {
        if (evalPredicate(row.conditionAst, scope, extensions)) {
          const outcome = evalJsonLogic(row.resultAst, scope, extensions);
          return {
            tableId: table.id,
            hitPolicy: "FIRST",
            outcome,
            matchedRuleIds: [row.id]
          };
        }
      }
      if (table.hasDefaultResult) {
        return {
          tableId: table.id,
          hitPolicy: "FIRST",
          outcome: evalJsonLogic(table.defaultResultAst ?? null, scope, extensions),
          matchedRuleIds: []
        };
      }
      throw new DecisionEvaluationError(
        table.id,
        `decision.${table.id}.noMatchingRule`,
        `Decision table '${table.id}' (FIRST) matched no rule row and has no defaultResult`
      );
    }

    case "UNIQUE": {
      const matchedIds: string[] = [];
      let singleOutcome: unknown;
      for (const row of table.rows) {
        if (evalPredicate(row.conditionAst, scope, extensions)) {
          matchedIds.push(row.id);
          if (matchedIds.length === 1) {
            singleOutcome = evalJsonLogic(row.resultAst, scope, extensions);
          }
        }
      }
      if (matchedIds.length > 1) {
        throw new DecisionEvaluationError(
          table.id,
          `decision.${table.id}.ambiguousHit`,
          `Decision table '${table.id}' (UNIQUE) matched multiple overlapping rules: [${matchedIds.join(", ")}]`
        );
      }
      if (matchedIds.length === 1) {
        return {
          tableId: table.id,
          hitPolicy: "UNIQUE",
          outcome: singleOutcome,
          matchedRuleIds: matchedIds
        };
      }
      if (table.hasDefaultResult) {
        return {
          tableId: table.id,
          hitPolicy: "UNIQUE",
          outcome: evalJsonLogic(table.defaultResultAst ?? null, scope, extensions),
          matchedRuleIds: []
        };
      }
      throw new DecisionEvaluationError(
        table.id,
        `decision.${table.id}.noMatchingRule`,
        `Decision table '${table.id}' (UNIQUE) matched no rule row and has no defaultResult`
      );
    }

    case "COLLECT": {
      const matchedIds: string[] = [];
      const collected: unknown[] = [];
      for (const row of table.rows) {
        if (evalPredicate(row.conditionAst, scope, extensions)) {
          matchedIds.push(row.id);
          collected.push(evalJsonLogic(row.resultAst, scope, extensions));
        }
      }
      return {
        tableId: table.id,
        hitPolicy: "COLLECT",
        outcome: collected,
        matchedRuleIds: matchedIds
      };
    }

    case "SUM": {
      const matchedIds: string[] = [];
      let total = 0;
      for (const row of table.rows) {
        if (evalPredicate(row.conditionAst, scope, extensions)) {
          matchedIds.push(row.id);
          total += toFiniteNumber(evalJsonLogic(row.resultAst, scope, extensions));
        }
      }
      return {
        tableId: table.id,
        hitPolicy: "SUM",
        outcome: total,
        matchedRuleIds: matchedIds
      };
    }
  }
}
