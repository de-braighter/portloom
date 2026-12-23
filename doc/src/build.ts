// Interprets a YAML definition with its data into the neutral document model.
import { computes, evaluate, asRows, parse, toFormula, type Scope } from "./expr.ts";
import { infer, isNumeric, MONEY_DIGITS, rounded, show } from "./format.ts";
import type { Align, Band, Block, Cell, Doc, Image, Page, Run, Theme } from "./model.ts";

export const DEFAULT_THEME: Theme = { font: "Arial", size: 10, color: "1F3A5F", locale: "en", currency: "EUR", total: "Total" };
const DEFAULT_FOOTER = "| {page} / {pages}";
const LAYOUT = ["page", "header", "footer"];
const SIGNS = ["group", "decimal"] as const;
/** The font sizes in points that a page can still set. */
const SMALLEST_SIZE = 4, LARGEST_SIZE = 72;
/** Width and height in mm. */
const PAPER = { A4: [210, 297], LETTER: [215.9, 279.4] } as const;
/** A YAML file and the loader for the images beside it. */
export type Source = { yaml: unknown; image: (path: string) => Image };
/** `band` is set while a header or footer is built: only there {page} and {pages} exist. */
type Ctx = { theme: Theme; image: Source["image"]; expressions: Expressions; band?: "header" | "footer" };
/**
 * What an expression may do. `core` reads paths and compares them, which every host of a document answers alike: the host
 * computes the values, by its rules or its queries. `computed` adds arithmetic, `sum`, `count`, `round` and a table's `sum`.
 */
export const Expressions = { core: "core", computed: "computed" } as const;
export type Expressions = (typeof Expressions)[keyof typeof Expressions];
export type Options = { expressions?: Expressions };
const read = (source: string, ctx: Ctx) => {
  const parsed = parse(source);
  if (ctx.expressions === Expressions.core && computes(parsed.expr)) throw new Error(`expression "${source}": the core computes no value, so the data must hold it`);
  return parsed;
};
type Map_ = Record<string, unknown>;
const isMap = (v: unknown): v is Map_ => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
function only(map: Map_, allowed: readonly string[], where: string) {
  for (const key of Object.keys(map)) if (!allowed.includes(key)) throw new Error(`${where}: "${key}" is unknown, allowed: ${allowed.join(", ")}`);
}
const at = <T>(where: string, run: () => T): T => {
  try { return run(); } catch (e) {
    const message = (e as Error).message;
    throw new Error(/^(body|header|footer)\b/.test(message) ? message : `${where}: ${message}`);
  }
};

const CORE_SUM = "sum: the core computes no value, so the data must hold the total; name it in totals";
/**
 * Refuses a definition that computes, without its data: a branch that this data does not reach is checked too,
 * so a host can judge a definition when it is stored. It names the place as the build does.
 */
function refuseComputation(own: Map_, theme: Map_) {
  const ctx = { expressions: Expressions.core } as Ctx; // read() needs the profile alone
  const expression = (source: unknown) => { read(String(source), ctx); };
  const filled = (source: unknown) => { for (const [, inner] of String(source).matchAll(/\{([^}]*)\}/g)) expression(inner); };
  const value = (source: unknown) => (String(source).includes("{") ? filled(source) : expression(source));
  const values = (v: unknown) => { if (isMap(v) || Array.isArray(v)) for (const [, source] of named(v)) value(source); };
  const listed = (body: unknown, where: string) => (Array.isArray(body) ? body : [body]).forEach((item, i) => at(`${where}[${i + 1}]`, () => one(item, `${where}[${i + 1}]`)));
  const one = (item: unknown, where: string) => {
    if (typeof item === "string") return filled(item);
    if (!isMap(item)) return;
    if (item.each !== undefined) expression(item.each);
    if (item.if !== undefined) expression(item.if);
    if (item.text !== undefined) filled(item.text);
    if (item.body !== undefined) listed(item.body, `${where}.body`);
    if (Array.isArray(item.row)) item.row.forEach((c, i) => listed(c, `${where}.row[${i + 1}]`));
    values(item.fields);
    if (item.table === undefined) return;
    expression(item.table);
    values(item.columns);
    if (item.sum !== undefined && [item.sum].flat().length > 0) throw new Error(CORE_SUM);
    if (isMap(item.totals)) for (const source of Object.values(item.totals)) value(source);
  };
  const strip = (v: unknown, key: string) => (v === "" ? undefined : partsOf(v).length > 1 ? filled(v) : listed(v, key));
  const banded = (key: "header" | "footer") => at(key, () => {
    const v = (own[key] !== undefined ? own : theme)[key];
    if (isMap(v) && ("first" in v || "rest" in v)) { strip(v.first ?? "", key); strip(v.rest ?? "", key); }
    else if (v !== undefined) strip(v, key);
  });
  at("title", () => filled(own.title ?? ""));
  banded("header");
  banded("footer");
  listed(own.body, "body");
}

export function build(source: Source, data?: Map_, themeFile?: Source, options: Options = {}): Doc {
  const expressions = options.expressions ?? Expressions.computed;
  const own = source.yaml;
  if (!isMap(own)) throw new Error("a document needs title and body");
  only(own, ["title", "theme", "data", "body", ...LAYOUT], "document");
  const base = themeFile ?? { yaml: own.theme ?? {}, image: source.image };
  const baseYaml = base.yaml;
  if (!isMap(baseYaml)) throw new Error("theme: expected a file or {key: value}");
  only(baseYaml, [...Object.keys(DEFAULT_THEME), ...SIGNS, ...LAYOUT], "theme");
  for (const key of [...SIGNS, "font", "color", "locale", "currency", "total"]) if (baseYaml[key] !== undefined && typeof baseYaml[key] !== "string") throw new Error(`theme: ${key} must be a text`);
  const size = baseYaml.size;
  if (size !== undefined && (typeof size !== "number" || !(size >= SMALLEST_SIZE && size <= LARGEST_SIZE))) throw new Error(`theme: size must be a number from ${SMALLEST_SIZE} to ${LARGEST_SIZE}`);
  try { Intl.getCanonicalLocales(String(baseYaml.locale ?? DEFAULT_THEME.locale)); } catch { throw new Error(`theme: locale "${String(baseYaml.locale)}" is not a language tag`); }
  const theme = { ...DEFAULT_THEME, ...Object.fromEntries(Object.entries(baseYaml).filter(([k]) => !LAYOUT.includes(k))) } as Theme;
  if (expressions === Expressions.core) refuseComputation(own, baseYaml);
  const root: Scope = { vars: data ?? (isMap(own.data) ? own.data : {}) };
  const title = at("title", () => plainText(String(own.title ?? ""), root, { theme, image: source.image, expressions }));
  const banding: Scope = { vars: { title }, parent: root };
  // The document's header or footer replaces the theme's; images resolve beside the file that names them.
  const bandOf = (key: "header" | "footer", standard: string) => {
    const mine = own[key] !== undefined;
    return at(key, () => band((mine ? own : baseYaml)[key] ?? standard, banding, { theme, image: (mine ? source : base).image, expressions, band: key }));
  };
  return { title, theme, page: at("page", () => pageOf(baseYaml, own)), header: bandOf("header", ""), footer: bandOf("footer", DEFAULT_FOOTER),
    blocks: blocks(own.body, root, { theme, image: source.image, expressions }, "body") };
}

function pageOf(theme: Map_, own: Map_): Page {
  for (const given of [theme.page, own.page]) if (given !== undefined && given !== null && !isMap(given)) throw new Error("expected {size, landscape, margin}");
  const p: Map_ = { size: "A4", landscape: false, margin: 20, ...(theme.page as Map_ | undefined), ...(own.page as Map_ | undefined) };
  only(p, ["size", "landscape", "margin"], "page");
  if (p.size !== "A4" && p.size !== "LETTER") throw new Error(`size "${String(p.size)}" is unknown, allowed: A4, LETTER`);
  const m: unknown[] = [p.margin].flat();
  if (![1, 2, 4].includes(m.length) || m.some((n) => typeof n !== "number" || n < 0)) throw new Error("margin: one number, [top/bottom, left/right] or [top, right, bottom, left] in mm");
  const [top, right = top, bottom = top, left = right] = m as [number, number?, number?, number?];
  const [short, long] = PAPER[p.size];
  const [width, height] = p.landscape === true ? [long, short] : [short, long];
  if (left + right >= width || top + bottom >= height) throw new Error("margin: the margins leave no room on the page");
  return { size: p.size, landscape: p.landscape === true, margin: { top, right, bottom, left } };
}

/** `left | center | right`, a list of blocks, or `{first, rest}` for a first page of its own. */
function band(v: unknown, scope: Scope, ctx: Ctx): Band {
  if (isMap(v) && ("first" in v || "rest" in v)) {
    only(v, ["first", "rest"], "header/footer");
    return { first: strip(v.first ?? "", scope, ctx), rest: strip(v.rest ?? "", scope, ctx) };
  }
  const both = strip(v, scope, ctx);
  return { first: both, rest: both };
}
const partsOf = (v: unknown): string[] => typeof v === "string" && !v.trim().includes("\n")
  ? (v.match(/(?:\{[^}]*\}|[^|{])+|\|/g) ?? []).reduce<string[]>((a, t) => (t === "|" ? [...a, ""] : [...a.slice(0, -1), t.trim()]), [""]) : [];
function strip(v: unknown, scope: Scope, ctx: Ctx): Block[] {
  if (v === "") return [];
  // The bar inside {value | format} is no separator.
  const parts = partsOf(v);
  if (parts.length > 3) throw new Error("at most three parts: left | center | right");
  if (parts.length > 1) {
    const aligns = parts.length === 2 ? (["left", "right"] as const) : (["left", "center", "right"] as const);
    return [{ kind: "row", cells: parts.map((p, i) => ({ share: 1 / parts.length, blocks: aligned(text(p, scope, ctx), aligns[i]!) })) }]; // one align per part
  }
  return unbroken(blocks(v, scope, ctx, ctx.band ?? ""), "header/footer");
}
function unbroken(bs: Block[], where: string): Block[] {
  if (bs.some((b) => b.kind === "pagebreak")) throw new Error(`the page break --- is not allowed in: ${where}`);
  return bs;
}
const aligned = (bs: Block[], align: Align): Block[] => bs.map((b) => {
  if (b.kind === "row") return { ...b, cells: b.cells.map((c) => ({ ...c, blocks: aligned(c.blocks, align) })) };
  if (b.kind === "heading" || b.kind === "paragraph" || b.kind === "image") return { ...b, align: b.align ?? align };
  if (b.kind === "pagebreak") return b;
  throw new Error("align applies to text and images only");
});

const KINDS = ["text", "fields", "table", "row", "body"] as const;
function blocks(body: unknown, scope: Scope, ctx: Ctx, where: string): Block[] {
  return (Array.isArray(body) ? body : [body]).flatMap((item, i) => at(`${where}[${i + 1}]`, () => block(item, scope, ctx, `${where}[${i + 1}]`)));
}
function block(item: unknown, scope: Scope, ctx: Ctx, where: string): Block[] {
  if (typeof item === "string") return text(item, scope, ctx);
  if (!isMap(item)) throw new Error("expected text or a block");
  const kind = KINDS.filter((k) => k in item);
  if (kind.length !== 1) throw new Error(`exactly one of ${KINDS.join(", ")} is needed, found: ${Object.keys(item).join(", ")}`);
  only(item, ["if", "each", "align", kind[0]!, ...(kind[0] === "table" ? ["columns", "sum", "totals"] : kind[0] === "row" ? ["widths"] : [])], "block"); // length checked above
  if (item.each !== undefined) {
    const { each, ...rest } = item;
    return asRows(evaluate(read(String(each), ctx).expr, scope), String(each)).flatMap((vars) => block(rest, { vars, parent: scope }, ctx, where));
  }
  if (item.if !== undefined) {
    const test = evaluate(read(String(item.if), ctx).expr, scope);
    if (!test || (Array.isArray(test) && test.length === 0)) return [];
  }
  if (item.align !== undefined) {
    const { align, if: _done, ...rest } = item;
    if (align !== "left" && align !== "center" && align !== "right") throw new Error("align: left, center or right");
    return aligned(block(rest, scope, ctx, where), align);
  }
  if (kind[0] === "row") return [row(item, scope, ctx, where)];
  if (kind[0] === "text") return text(String(item.text), scope, ctx);
  if (kind[0] === "body") return blocks(item.body, scope, ctx, `${where}.body`);
  if (kind[0] === "fields") return [{ kind: "fields", rows: named(item.fields).map(([label, e]) => ({ label, cell: cell(e, scope, ctx) })) }];
  const built = table(item, scope, ctx);
  // An empty list without columns names no column, and a table of none is no table.
  return built.kind === "table" && built.columns.length === 0 ? [] : [built];
}

/** Each entry is one cell: a block, or a list of blocks that stand below each other. */
function row(item: Map_, scope: Scope, ctx: Ctx, where: string): Block {
  if (!Array.isArray(item.row) || item.row.length === 0) throw new Error("row: expected a list");
  const cells: unknown[] = item.row;
  const widths = (item.widths ?? cells.map(() => 1)) as number[];
  if (!Array.isArray(widths) || widths.length !== cells.length || widths.some((w) => typeof w !== "number" || w <= 0)) throw new Error(`widths: ${cells.length} numbers above 0 are needed`);
  const all = widths.reduce((a, b) => a + b, 0);
  return { kind: "row", cells: cells.map((c, i) => ({ share: widths[i]! / all, blocks: unbroken(blocks(c, scope, ctx, `${where}.row[${i + 1}]`), "row") })) }; // same length, checked above
}

/** `{Label: expression}` or the short form `[path, path]`, whose labels come from the paths. */
function named(v: unknown): [string, string][] {
  if (isMap(v)) {
    // JavaScript moves a key that is a whole number before the others, so a map cannot keep such a label in its place.
    for (const label of Object.keys(v)) if (/^(0|[1-9]\d*)$/.test(label)) throw new Error(`the label "${label}" is a whole number, which a map does not keep in its place; write a list of {Label: expression}`);
    return Object.entries(v).map(([k, e]) => [k, String(e)]);
  }
  if (Array.isArray(v)) return v.map((e) => {
    if (isMap(e) && Object.keys(e).length === 1) return [Object.keys(e)[0]!, String(Object.values(e)[0])] as [string, string]; // one key, checked

    const name = String(e).split("|")[0]!.trim().split(".").at(-1)!; // split never answers an empty list
    return [name.charAt(0).toUpperCase() + name.slice(1), String(e)];
  });
  throw new Error("expected {Label: expression} or [path, …]");
}
function cell(source: string, scope: Scope, ctx: Ctx): Cell {
  if (source.includes("{")) return { value: plainText(source, scope, ctx), format: "text" };
  const { expr, format } = read(source, ctx);
  return infer(evaluate(expr, scope), format);
}

function table(item: Map_, scope: Scope, ctx: Ctx): Block {
  const data = asRows(evaluate(read(String(item.table), ctx).expr, scope), String(item.table));
  const keys = Object.keys(data[0] ?? {});
  if (item.columns === undefined && keys.some((k) => /^(0|[1-9]\d*)$/.test(k))) throw new Error("table: a key of the rows is a whole number, which does not keep its place; name the columns");
  const defs = named(item.columns ?? keys);
  const parsed = defs.map(([, source]) => (source.includes("{") ? undefined : read(source, ctx)));
  const byPath = new Map(parsed.flatMap((p, i) => (p?.expr.t === "path" ? [[p.expr.p, i] as const] : [])));
  const rows = data.map((vars) => {
    // A column that computes reads the amounts as the row shows them, rounded, so Word, PDF and the sheet's formula agree.
    const shown = new Map<string, unknown>();
    const row: Scope = { vars, parent: scope, shown };
    const paths = defs.map(([, source], i) => (parsed[i]?.expr.t === "path" ? cell(source, { vars, parent: scope }, ctx) : undefined));
    paths.forEach((c, i) => { const p = parsed[i]?.expr; if (c && p?.t === "path" && c.format === "money") shown.set(p.p, c.value); });
    return defs.map(([, source], i): Cell => {
      const p = parsed[i];
      const c = paths[i] ?? cell(source, row, ctx);
      const formula = p && isNumeric(c) ? toFormula(p.expr, row, byPath) : undefined;
      if (!formula) return c;
      // The sheet computes what the cell holds: an amount of money rounded, so its SUM equals the total of Word and PDF.
      return { ...c, formula: c.format === "money" ? [`ROUND(`, ...formula, `,${MONEY_DIGITS})`] : formula };
    });
  });
  // One column has one number format: a single decimal makes the whole column decimal.
  defs.forEach((_, i) => {
    const column = rows.map((r) => r[i]!); // every row has every column
    if (column.some((c) => c.format === "number")) for (const c of column) if (c.format === "int") c.format = "number";
  });
  const sum = item.sum === undefined ? [] : [item.sum].flat().map(String);
  if (sum.length > 0 && ctx.expressions === Expressions.core) throw new Error(CORE_SUM);
  for (const s of sum) if (!defs.some(([label]) => label === s)) throw new Error(`sum: there is no column "${s}"`);
  // A total that the data holds: {Column: expression}, read beside the table, not in a row.
  if (item.totals !== undefined && !isMap(item.totals)) throw new Error("totals: expected {Column: expression}");
  const given = new Map(Object.entries(item.totals ?? {}).map(([label, e]) => [label, String(e)]));
  for (const label of given.keys()) {
    if (!defs.some(([l]) => l === label)) throw new Error(`totals: there is no column "${label}"`);
    if (sum.includes(label)) throw new Error(`totals: column "${label}" is summed already`);
  }
  const totals = sum.length === 0 && given.size === 0 ? undefined : defs.map(([label], i): Cell | undefined => {
    const own = given.get(label);
    if (own !== undefined) return cell(own, scope, ctx);
    if (!sum.includes(label)) return undefined;
    const column = rows.map((r) => r[i]!);
    if (column.some((c) => c.value !== undefined && !isNumeric(c))) throw new Error(`sum: column "${label}" is not numeric`);
    const format = column.find((c) => c.value !== undefined)?.format ?? parsed[i]?.format ?? "int";
    const total = column.reduce((n, c) => n + ((c.value as number | undefined) ?? 0), 0);
    return { value: format === "money" ? rounded(total, MONEY_DIGITS) : total, format, sum: true }; // rounded lines can add up to 100.35000000000001
  });
  const columns = defs.map(([label], i) => {
    const cells = [...rows.map((r) => r[i]!), ...(totals?.[i] ? [totals[i]!] : [])];
    const filled = cells.filter((c) => c.value !== undefined);
    return { label, numeric: filled.length > 0 && filled.every(isNumeric), weight: Math.min(40, Math.max(8, label.length + 2, ...cells.map((c) => show(c, ctx.theme).length + 2))) };
  });
  return { kind: "table", columns, rows, totals, totalLabel: ctx.theme.total };
}

const fill = (source: string, scope: Scope, ctx: Ctx) => {
  const { expr, format } = read(source, ctx);
  return show(infer(evaluate(expr, scope), format), ctx.theme);
};
const plainText = (s: string, scope: Scope, ctx: Ctx) => s.replace(/\{([^}]*)\}/g, (_, e: string) => fill(e, scope, ctx));

/** Markdown subset. Structure is read before the data is filled in, so data never becomes markup. */
function text(source: string, scope: Scope, ctx: Ctx): Block[] {
  const inline = (s: string): Run[] => {
    const runs: Run[] = [];
    // Neighbours of one look are one run, so the model does not show where a value was filled in.
    const push = (run: Run) => {
      const last = runs.at(-1);
      if (last && !last.page && !run.page && last.bold === run.bold && last.italic === run.italic) last.text += run.text;
      else runs.push(run);
    };
    let bold = false, italic = false;
    for (const part of s.split(/(\{[^}]*\}|\*\*|\*)/)) {
      if (part === "**") bold = !bold;
      else if (part === "*") italic = !italic;
      else if (ctx.band && (part === "{page}" || part === "{pages}")) push({ text: "", page: part === "{page}" ? "current" : "total", ...(bold && { bold }), ...(italic && { italic }) });
      else if (part) push({ text: part.startsWith("{") && part.endsWith("}") ? fill(part.slice(1, -1), scope, ctx) : part, ...(bold && { bold }), ...(italic && { italic }) });
    }
    return runs;
  };
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) out.push({ kind: "paragraph", runs: inline(para.join("\n")) }); para = []; };
  for (const line of source.split("\n").map((l) => l.trimEnd())) {
    const heading = /^(#{1,3}) (.+)$/.exec(line), image = /^!\[([\d.]*)\]\(([^)]+)\)$/.exec(line), item = /^(-|\d+\.) (.+)$/.exec(line);
    if (heading) { flush(); out.push({ kind: "heading", level: heading[1]!.length, runs: inline(heading[2]!) }); }
    else if (image) {
      flush();
      const loaded = ctx.image(image[2]!);
      const mm = image[1] ? Number(image[1]) : (loaded.width * 25.4) / 96;
      if (!(mm > 0)) throw new Error(`the width of the image ${image[2]!} must be a number of mm above 0`);
      out.push({ kind: "image", image: loaded, mm });
    }
    else if (line === "---") { flush(); out.push({ kind: "pagebreak" }); }
    else if (item) {
      flush();
      const ordered = item[1] !== "-", last = out.at(-1);
      if (last?.kind === "list" && last.ordered === ordered) last.items.push(inline(item[2]!));
      else out.push({ kind: "list", ordered, items: [inline(item[2]!)] });
    } else if (line === "") flush();
    else para.push(line);
  }
  flush();
  return out;
}
