// The document model as JSON, the form in which it leaves TypeScript: a port in another language builds the same value,
// and schemas/v1/doc-model.schema.json describes it. A day is its ISO text, an image its bytes in base64, no total is null.
import type { Block, Cell, Doc, Image } from "./model.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const ISO_DAY_LENGTH = "2026-12-21".length;
const BASE64_CHUNK = 0x8000; // bytes per call, below the argument limit of every engine

/** A day without a time is `2026-12-21`; any other moment keeps its time in UTC. */
const dayOf = (moment: Date): string => {
  const iso = moment.toISOString();
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, ISO_DAY_LENGTH) : iso;
};
function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  return btoa(binary);
}
const cellOf = (c: Cell): Json => ({
  value: c.value instanceof Date ? dayOf(c.value) : (c.value ?? null),
  format: c.format,
  ...(c.formula && { formula: c.formula.map((part) => (typeof part === "string" ? part : { col: part.col })) }),
  ...(c.sum && { sum: true }),
});
const imageOf = (i: Image): Json => ({ type: i.type, width: i.width, height: i.height, data: base64Of(i.data) });
function blockOf(b: Block): Json {
  switch (b.kind) {
    case "heading": return { kind: b.kind, level: b.level, runs: b.runs, ...(b.align && { align: b.align }) };
    case "paragraph": return { kind: b.kind, runs: b.runs, ...(b.align && { align: b.align }) };
    case "image": return { kind: b.kind, image: imageOf(b.image), mm: b.mm, ...(b.align && { align: b.align }) };
    case "row": return { kind: b.kind, cells: b.cells.map((c) => ({ share: c.share, blocks: c.blocks.map(blockOf) })) };
    case "list": return { kind: b.kind, ordered: b.ordered, items: b.items };
    case "fields": return { kind: b.kind, rows: b.rows.map((r) => ({ label: r.label, cell: cellOf(r.cell) })) };
    case "table": return { kind: b.kind, columns: b.columns, rows: b.rows.map((r) => r.map(cellOf)), ...(b.totals && { totals: b.totals.map((c) => (c ? cellOf(c) : null)) }), totalLabel: b.totalLabel };
    case "pagebreak": return { kind: b.kind };
  }
}
const bandOf = (band: Doc["header"]): Json => ({ first: band.first.map(blockOf), rest: band.rest.map(blockOf) });

/** The model as a value that `JSON.stringify` writes whole. */
export function jsonOf(doc: Doc): Json {
  return { title: doc.title, theme: { ...doc.theme }, page: { ...doc.page, margin: { ...doc.page.margin } }, header: bandOf(doc.header), footer: bandOf(doc.footer), blocks: doc.blocks.map(blockOf) };
}
