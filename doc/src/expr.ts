// The expression language of the YAML: paths, numbers, 'strings', + - * /, comparisons, sum(list, expr), count(list).
import type { Format, Formula } from "./model.ts";
export type Expr =
  | { t: "lit"; v: string | number }
  | { t: "path"; p: string }
  | { t: "bin"; op: string; l: Expr; r: Expr }
  | { t: "call"; fn: string; args: Expr[] };
export type Scope = { vars: Record<string, unknown>; parent?: Scope };
const FORMATS: Format[] = ["text", "number", "int", "money", "percent", "date"];
const LEVEL: Record<string, number> = { "==": 1, "!=": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "+": 2, "-": 2, "*": 3, "/": 3 };

/** Parses `expression | format`. */
export function parse(source: string): { expr: Expr; format?: Format } {
  const tokens = source.match(/'[^']*'|\d+(?:\.\d+)?|[\p{L}_][\p{L}\d_.]*|[<>=!]=|[-+*/()<>,|]|\S/gu) ?? [];
  let i = 0;
  const fail = (): never => { throw new Error(`expression "${source}": unexpected ${tokens[i] ?? "end"}`); };
  const eat = (t: string) => { if (tokens[i] !== t) fail(); i++; };
  function primary(): Expr {
    const t = tokens[i++];
    if (t === undefined) return fail();
    if (t === "(") { const e = binary(1); eat(")"); return e; }
    if (t === "-") return { t: "bin", op: "-", l: { t: "lit", v: 0 }, r: primary() };
    if (t.startsWith("'") && t.length > 1) return { t: "lit", v: t.slice(1, -1) };
    if (/^\d/.test(t)) return { t: "lit", v: Number(t) };
    if (!/^[\p{L}_]/u.test(t)) { i--; return fail(); }
    if (tokens[i] !== "(") return { t: "path", p: t };
    i++;
    const args = [binary(1)];
    while (tokens[i] === ",") { i++; args.push(binary(1)); }
    eat(")");
    return { t: "call", fn: t, args };
  }
  function binary(min: number): Expr {
    let l = primary();
    for (;;) {
      const op = tokens[i] ?? "";
      const level = LEVEL[op] ?? 0;
      if (level < min) return l;
      i++;
      l = { t: "bin", op, l, r: binary(level + 1) };
    }
  }
  const expr = binary(1);
  let format: Format | undefined;
  if (tokens[i] === "|") {
    format = tokens[i + 1] as Format;
    if (!FORMATS.includes(format)) throw new Error(`expression "${source}": format "${format}" is unknown, allowed: ${FORMATS.join(", ")}`);
    i += 2;
  }
  if (i < tokens.length) fail();
  return { expr, format };
}

function lookup(path: string, scope: Scope): unknown {
  const [head = "", ...rest] = path.split(".");
  let s: Scope | undefined = scope;
  while (s && !Object.hasOwn(s.vars, head)) s = s.parent;
  if (!s) throw new Error(`"${path}" is not in the data`);
  let v: unknown = s.vars[head];
  for (const key of rest) {
    if (v === null || typeof v !== "object" || !Object.hasOwn(v, key)) throw new Error(`"${path}" is not in the data`);
    v = (v as Record<string, unknown>)[key];
  }
  return v ?? undefined;
}
const num = (v: unknown, e: Expr): number => {
  if (typeof v !== "number") throw new Error(`"${show(e)}" is not a number: ${JSON.stringify(v)}`);
  return v;
};
const show = (e: Expr): string => e.t === "lit" ? String(e.v) : e.t === "path" ? e.p : e.t === "call" ? `${e.fn}(…)` : `${show(e.l)} ${e.op} ${show(e.r)}`;
export const asRows = (v: unknown, name: string): Record<string, unknown>[] => {
  if (!Array.isArray(v)) throw new Error(`"${name}" is not a list`);
  return v.map((x) => (x !== null && typeof x === "object" ? x : { value: x }));
};

export function evaluate(e: Expr, scope: Scope): unknown {
  if (e.t === "lit") return e.v;
  if (e.t === "path") return lookup(e.p, scope);
  if (e.t === "call") {
    const [list, item] = e.args as [Expr, Expr | undefined];
    const rows = asRows(evaluate(list, scope), show(list));
    if (e.fn === "count" && !item) return rows.length;
    if (e.fn === "sum" && item) return rows.reduce((n, vars) => n + num(evaluate(item, { vars, parent: scope }), item), 0);
    throw new Error(`unknown: ${e.fn}() with ${e.args.length} argument(s), allowed: sum(list, expression), count(list)`);
  }
  const l = evaluate(e.l, scope), r = evaluate(e.r, scope);
  if (e.op === "==") return l === r;
  if (e.op === "!=") return l !== r;
  if (LEVEL[e.op] === 1 && typeof l === "string" && typeof r === "string") return e.op === "<" ? l < r : e.op === ">" ? l > r : e.op === "<=" ? l <= r : l >= r;
  const a = num(l, e.l), b = num(r, e.r);
  switch (e.op) {
    case "+": return a + b;
    case "-": return a - b;
    case "*": return a * b;
    case "/": if (b === 0) throw new Error(`"${show(e)}" divides by 0`); return a / b;
    case "<": return a < b;
    case ">": return a > b;
    case "<=": return a <= b;
    default: return a >= b;
  }
}

/** A live formula over the row's own columns; values that no column shows become constants. */
export function toFormula(e: Expr, scope: Scope, columns: ReadonlyMap<string, number>): Formula | undefined {
  if (e.t !== "bin" || LEVEL[e.op] === 1) return undefined;
  const parts = (x: Expr): (string | { col: number })[] => {
    if (x.t === "bin") return ["(", ...parts(x.l), x.op, ...parts(x.r), ")"];
    const col = x.t === "path" ? columns.get(x.p) : undefined;
    return [col === undefined ? String(num(evaluate(x, scope), x)) : { col }];
  };
  return parts(e).slice(1, -1);
}
