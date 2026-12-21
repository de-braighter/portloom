import { evaluateDecisionTable } from "./decision-engine.js";
import type { ExtensionPort } from "./ports.js";
import type { CompiledDecisionTablePlan, JsonLogicAst, JsonObj } from "./skeleton-types.js";

export function getPathValue(root: unknown, dottedPath: string): unknown {
  if (dottedPath === "") return root;
  const parts = dottedPath.split(".");
  let cursor: unknown = root;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return undefined;
    if (typeof cursor === "string" && part === "length") {
      return cursor.length;
    }
    if (Array.isArray(cursor)) {
      if (part === "length") return cursor.length;
      const idx = Number(part);
      cursor = Number.isInteger(idx) ? cursor[idx] : undefined;
      continue;
    }
    if (typeof cursor === "object") {
      cursor = (cursor as JsonObj)[part];
      continue;
    }
    return undefined;
  }
  return cursor;
}

export function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function toNumber(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : 0;
}

export function evalJsonLogic(
  ast: JsonLogicAst,
  scope: JsonObj,
  extensions?: ExtensionPort
): unknown {
  if (ast === null || typeof ast !== "object") {
    return ast;
  }
  if (Array.isArray(ast)) {
    return ast.map((item) => evalJsonLogic(item, scope, extensions));
  }

  const keys = Object.keys(ast);
  const op = keys[0];
  if (!op) return ast;
  const rawArgs = (ast as Readonly<Record<string, JsonLogicAst>>)[op]!;

  // Short-circuit control operators before evaluating all arguments
  if (op === "var") {
    const evaluated = evalJsonLogic(rawArgs, scope, extensions);
    if (Array.isArray(evaluated)) {
      const path = String(evaluated[0] ?? "");
      const resolved = getPathValue(scope, path);
      return resolved === undefined ? evaluated[1] : resolved;
    }
    return getPathValue(scope, String(evaluated ?? ""));
  }

  if (op === "and") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    let last: unknown = true;
    for (const item of list) {
      last = evalJsonLogic(item, scope, extensions);
      if (!isTruthy(last)) return last;
    }
    return last;
  }

  if (op === "or") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    let last: unknown = false;
    for (const item of list) {
      last = evalJsonLogic(item, scope, extensions);
      if (isTruthy(last)) return last;
    }
    return last;
  }

  if (op === "if" || op === "?:") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    for (let i = 0; i < list.length - 1; i += 2) {
      if (isTruthy(evalJsonLogic(list[i]!, scope, extensions))) {
        return evalJsonLogic(list[i + 1]!, scope, extensions);
      }
    }
    return list.length % 2 === 1
      ? evalJsonLogic(list[list.length - 1]!, scope, extensions)
      : null;
  }

  if (op === "all" || op === "every" || op === "some" || op === "none") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    const predAst = list[1] ?? true;
    if (!Array.isArray(col)) {
      return op === "some" ? false : true;
    }
    if (op === "all" || op === "every") {
      return col.every((item, index) =>
        isTruthy(evalJsonLogic(predAst, { ...scope, item, index }, extensions))
      );
    }
    if (op === "some") {
      return col.some((item, index) =>
        isTruthy(evalJsonLogic(predAst, { ...scope, item, index }, extensions))
      );
    }
    return !col.some((item, index) =>
      isTruthy(evalJsonLogic(predAst, { ...scope, item, index }, extensions))
    );
  }

  if (op === "updateByKey") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    if (!Array.isArray(col)) return [];
    const keyField = String(evalJsonLogic(list[1] ?? "", scope, extensions) ?? "");
    const matchVal = evalJsonLogic(list[2] ?? null, scope, extensions);
    const rawPatch = list[3];
    if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
      return col;
    }
    return col.map((curItem, index) => {
      if (!curItem || typeof curItem !== "object" || Array.isArray(curItem)) {
        return curItem;
      }
      const itemObj = curItem as JsonObj;
      if (itemObj[keyField] !== matchVal) {
        return itemObj;
      }
      const evaluatedPatch: JsonObj = {};
      const itemScope: JsonObj = { ...scope, item: itemObj, index };
      for (const [pKey, pAst] of Object.entries(rawPatch as Readonly<Record<string, JsonLogicAst>>)) {
        evaluatedPatch[pKey] = evalJsonLogic(pAst, itemScope, extensions);
      }
      return { ...itemObj, ...evaluatedPatch };
    });
  }

  // Inline compiled DMN Decision Table evaluation (preserves lazy row condition & result evaluation!)
  if (op === "evalDecision") {
    const plan = rawArgs as unknown as CompiledDecisionTablePlan;
    return evaluateDecisionTable(plan, scope, extensions).outcome;
  }

  const argsList = Array.isArray(rawArgs)
    ? rawArgs.map((arg) => evalJsonLogic(arg, scope, extensions))
    : [evalJsonLogic(rawArgs, scope, extensions)];

  switch (op) {
    case "!":
      return !isTruthy(argsList[0]);
    case "!!":
      return isTruthy(argsList[0]);
    case "===":
      return argsList[0] === argsList[1];
    case "!==":
      return argsList[0] !== argsList[1];
    case "==":
      // eslint-disable-next-line eqeqeq
      return argsList[0] == argsList[1];
    case "!=":
      // eslint-disable-next-line eqeqeq
      return argsList[0] != argsList[1];
    case "<":
      if (argsList.length === 3) {
        return toNumber(argsList[0]) < toNumber(argsList[1]) && toNumber(argsList[1]) < toNumber(argsList[2]);
      }
      return toNumber(argsList[0]) < toNumber(argsList[1]);
    case "<=":
      if (argsList.length === 3) {
        return toNumber(argsList[0]) <= toNumber(argsList[1]) && toNumber(argsList[1]) <= toNumber(argsList[2]);
      }
      return toNumber(argsList[0]) <= toNumber(argsList[1]);
    case ">":
      return toNumber(argsList[0]) > toNumber(argsList[1]);
    case ">=":
      return toNumber(argsList[0]) >= toNumber(argsList[1]);
    case "+":
      return argsList.reduce<number>((acc, cur) => acc + toNumber(cur), 0);
    case "-":
      return argsList.length === 1
        ? -toNumber(argsList[0])
        : toNumber(argsList[0]) - toNumber(argsList[1]);
    case "*":
      return argsList.reduce<number>((acc, cur) => acc * toNumber(cur), 1);
    case "/":
      return toNumber(argsList[1]) === 0 ? 0 : toNumber(argsList[0]) / toNumber(argsList[1]);
    case "%":
      return toNumber(argsList[1]) === 0 ? 0 : toNumber(argsList[0]) % toNumber(argsList[1]);
    case "min":
      return Math.min(...argsList.map(toNumber));
    case "max":
      return Math.max(...argsList.map(toNumber));
    case "in": {
      const [needle, haystack] = argsList;
      if (Array.isArray(haystack)) return haystack.includes(needle);
      if (typeof haystack === "string") return haystack.includes(String(needle ?? ""));
      return false;
    }
    case "cat":
      return argsList.map((v) => (v === null || v === undefined ? "" : String(v))).join("");
    case "substr": {
      const str = String(argsList[0] ?? "");
      const start = toNumber(argsList[1]);
      if (argsList[2] === undefined) {
        return start < 0 ? str.slice(start) : str.slice(start);
      }
      const len = toNumber(argsList[2]);
      const begin = start < 0 ? Math.max(0, str.length + start) : start;
      return len < 0 ? str.slice(begin, str.length + len) : str.slice(begin, begin + len);
    }
    case "missing": {
      const paths = Array.isArray(argsList[0]) ? argsList[0] : argsList;
      return paths.filter((p) => {
        const val = getPathValue(scope, String(p));
        return val === undefined || val === null || val === "";
      });
    }

    // --- 4 Controlled USM Pure Aggregate Operators ---
    case "len": {
      const target = argsList[0];
      if (typeof target === "string" || Array.isArray(target)) return target.length;
      return 0;
    }
    case "count": {
      const target = argsList[0];
      return Array.isArray(target) ? target.length : 0;
    }
    case "sum": {
      const [collection, field] = argsList;
      if (!Array.isArray(collection)) return 0;
      return collection.reduce<number>((acc, item) => {
        const val = typeof field === "string" ? getPathValue(item, field) : item;
        return acc + toNumber(val);
      }, 0);
    }
    case "sumMap": {
      // sumMap: [itemsArray, "*" | "+", fieldA, fieldB]
      const [collection, combineOp, fieldA, fieldB] = argsList;
      if (!Array.isArray(collection)) return 0;
      return collection.reduce<number>((acc, item) => {
        const a = toNumber(getPathValue(item, String(fieldA)));
        const b = toNumber(getPathValue(item, String(fieldB)));
        const term = combineOp === "+" ? a + b : a * b;
        return acc + term;
      }, 0);
    }
    case "customFn": {
      const [fnName, ...fnArgs] = argsList;
      if (!extensions) throw new Error(`ExtensionPort required for customFn '${String(fnName)}'`);
      return extensions.callFunction(String(fnName), fnArgs);
    }
    default:
      throw new Error(`Unsupported JSONLogic operator: '${op}'`);
  }
}

export function evalPredicate(
  ast: JsonLogicAst | undefined,
  scope: JsonObj,
  extensions?: ExtensionPort
): boolean {
  if (ast === undefined) return true;
  return isTruthy(evalJsonLogic(ast, scope, extensions));
}
