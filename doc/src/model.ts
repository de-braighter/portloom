// The neutral document model: the only thing a renderer sees. It knows no YAML, no expressions and no output format.
export type Value = string | number | boolean | Date | undefined;
export type Format = "text" | "number" | "int" | "money" | "percent" | "date";
export type Align = "left" | "center" | "right";
/** `page` stands in headers and footers only; the renderer puts its own page field there. */
export type Run = { text: string; bold?: boolean; italic?: boolean; page?: "current" | "total" };
/** `data` holds the bytes of the file, so the model needs no Node.js. */
export type Image = { data: Uint8Array; type: "png" | "jpg"; width: number; height: number };
/** Formula parts: literal text, or a reference to a column of the same row. */
export type Formula = readonly (string | { col: number })[];
/** `sum` marks a total that is the sum of its column, so a sheet may compute it; a total without it is a value of the data. */
export type Cell = { value: Value; format: Format; formula?: Formula; sum?: true };
export type Column = { label: string; numeric: boolean; weight: number };
export type Block =
  | { kind: "heading"; level: number; runs: Run[]; align?: Align }
  | { kind: "paragraph"; runs: Run[]; align?: Align }
  | { kind: "image"; image: Image; mm: number; align?: Align }
  /** Blocks side by side; the shares add up to 1. */
  | { kind: "row"; cells: { share: number; blocks: Block[] }[] }
  | { kind: "list"; ordered: boolean; items: Run[][] }
  | { kind: "fields"; rows: { label: string; cell: Cell }[] }
  | { kind: "table"; columns: Column[]; rows: Cell[][]; totals?: (Cell | undefined)[]; totalLabel: string }
  | { kind: "pagebreak" };
export type Page = { size: "A4" | "LETTER"; landscape: boolean; margin: { top: number; right: number; bottom: number; left: number } }; // millimetres
/**
 * `group` and `decimal` are the signs between thousands and before decimals. Where a theme names them, every runtime shows
 * the same number; where it does not, the locale data of the runtime decides, and two runtimes may differ.
 */
export type Theme = { font: string; size: number; color: string; locale: string; currency: string; total: string; group?: string; decimal?: string };
/** What stands on the first page and on every other one. */
export type Band = { first: Block[]; rest: Block[] };
export type Doc = { title: string; theme: Theme; page: Page; header: Band; footer: Band; blocks: Block[] };
export const SMALL = { size: 8, color: "666666" }; // the text of headers and footers
export const GAP = 5; // millimetres between the cells of a row
export type Renderer = (doc: Doc) => Promise<Uint8Array>;
export const plain = (runs: Run[]) => runs.map((r) => r.text).join("");
