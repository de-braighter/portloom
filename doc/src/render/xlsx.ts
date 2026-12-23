// Renders the document model to Excel: real numbers and dates, live formulas, and one sheet per level 1 heading.
import ExcelJS from "exceljs";
import { isNumeric, show } from "../format.ts";
import { SMALL, plain, type Align, type Block, type Cell, type Renderer, type Run } from "../model.ts";

/** Excel shows no row higher than 409 points, and holds no longer text in a cell. */
const HIGHEST_ROW = 400, LONGEST_TEXT = 32767;
/** The width of a sheet without a table, in characters, about that of an upright page. */
const PAGE_WIDTH = 90;
/** Excel's own calendar counts from 1900 with a leap day that never was, so earlier days have no right number there. */
const FIRST_RIGHT_DAY = Date.UTC(1900, 2, 1);
const LONGEST_SHEET_NAME = 31;
/** The text as a cell stores it: Excel reads _x0041_ as the letter A, so such a text has its underscore written that way. */
const stored = (text: string) => {
  if (text.length > LONGEST_TEXT) throw new Error(`Excel allows at most ${LONGEST_TEXT} characters per cell, the text "${text.slice(0, 40)}…" has ${text.length}`);
  return text.replace(/_(?=x[0-9A-Fa-f]{4}_)/g, "_x005F_");
};

export const renderXlsx: Renderer = async (doc) => {
  const { theme } = doc, argb = `FF${theme.color}`;
  const book = new ExcelJS.Workbook();
  book.title = doc.title;
  book.calcProperties.fullCalcOnLoad = true;
  const numFmt = (c: Cell) => ({ text: "@", int: "#,##0", number: "#,##0.00", money: `"${theme.currency}" #,##0.00`, percent: "0.0%", date: "mm-dd-yy" /* built-in format 14: Excel shows it in the reader's locale */ })[c.format];
  // Excel prints three texts per header, so blocks become left, centre and right. It takes no image there.
  const printed = (runs: Run[]) => runs.map((r) => (r.page ? (r.page === "current" ? "&P" : "&N") : r.text.replaceAll("&", "&&"))).join("");
  const strip = (blocks: Block[]) => {
    const texts: Record<Align, string[]> = { left: [], center: [], right: [] };
    const add = (b: Block, side: Align) => {
      if (b.kind === "heading" || b.kind === "paragraph") texts[b.align ?? side].push(printed(b.runs));
      if (b.kind === "list") for (const i of b.items) texts[side].push(printed(i));
      if (b.kind === "fields") for (const r of b.rows) texts[side].push(`${r.label}: ${show(r.cell, theme)}`.replaceAll("&", "&&"));
      if (b.kind === "row") b.cells.forEach((c, i) => { for (const x of c.blocks) add(x, i === 0 ? "left" : i === b.cells.length - 1 ? "right" : "center"); });
    };
    for (const b of blocks) add(b, "left");
    const out = (["left", "center", "right"] as const).map((k) => (texts[k].length ? `&${k[0]!.toUpperCase()}&${SMALL.size} ${texts[k].join("\n")}` : "")).join("");
    if (out.length > 255) throw new Error(`Excel allows at most 255 characters per header or footer, this one has ${out.length}`);
    return out;
  };
  /** The columns a block needs at least. */
  const need = (b: Block): number => b.kind === "table" ? b.columns.length : b.kind === "fields" ? 2 : b.kind === "row" ? b.cells.reduce((n, c) => n + Math.max(1, ...c.blocks.map(need)), b.cells.length - 1) : 1;
  /** Shares the columns from..to among the cells of a row, with one empty column between two cells; what is left over goes where the share lacks most. */
  const spread = (b: Block & { kind: "row" }, from: number, to: number) => {
    const counts = b.cells.map((c) => Math.max(1, ...c.blocks.map(need)));
    const all = to - from + 1 - (b.cells.length - 1);
    for (let free = all - counts.reduce((x, y) => x + y, 0); free > 0; free--) {
      const lack = counts.map((n, i) => b.cells[i]!.share * all - n);
      counts[lack.indexOf(Math.max(...lack))]!++;
    }
    let next = from;
    return counts.map((n) => { const range = [next, next + n - 1] as const; next += n + 1; return range; });
  };
  const h1 = (b: Block) => b.kind === "heading" && b.level === 1;
  const sheets: Block[][] = [[]];
  for (const b of doc.blocks) { if (h1(b) && sheets.at(-1)!.some(h1)) sheets.push([]); sheets.at(-1)!.push(b); }
  const used = new Set<string>(["history"]); // a name that Excel keeps for itself
  const name = (blocks: Block[]) => {
    const head = blocks.find(h1);
    const base = (head?.kind === "heading" ? plain(head.runs) : doc.title).replace(/[[\]:*?/\\]/g, " ").replaceAll("'", "’").trim() || "Document"; // an apostrophe breaks the reference of a repeated head
    // Whole characters only, with the number that tells two sheets of one name apart.
    const cut = (end: string) => {
      let kept = "";
      for (const sign of base) { if (kept.length + sign.length + end.length > LONGEST_SHEET_NAME) break; kept += sign; }
      return kept.trimEnd() + end;
    };
    let result = cut("");
    for (let n = 2; used.has(result.toLowerCase()); n++) result = cut(` ${n}`);
    used.add(result.toLowerCase());
    return result;
  };
  for (const blocks of sheets) {
    const sheet = book.addWorksheet(name(blocks), {
      views: [{ showGridLines: false }], headerFooter: { differentFirst: true, firstHeader: strip(doc.header.first), firstFooter: strip(doc.footer.first), oddHeader: strip(doc.header.rest), oddFooter: strip(doc.footer.rest) },
      pageSetup: { ...(doc.page.size === "A4" && { paperSize: 9 }), orientation: doc.page.landscape ? "landscape" : "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0,
        margins: { top: doc.page.margin.top / 25.4, bottom: doc.page.margin.bottom / 25.4, left: doc.page.margin.left / 25.4, right: doc.page.margin.right / 25.4, header: doc.page.margin.top / 50.8, footer: doc.page.margin.bottom / 50.8 } } });
    const widths = Array.from({ length: Math.max(2, ...blocks.map(need)) }, () => 0);
    const measure = (b: Block, from: number, to: number) => {
      const atLeast = (col: number, w: number) => { widths[col - 1] = Math.max(widths[col - 1]!, w); };
      if (b.kind === "table") b.columns.forEach((c, i) => atLeast(from + i, c.weight + 2));
      if (b.kind === "fields") for (const r of b.rows) { atLeast(from, Math.min(40, r.label.length + 2)); atLeast(from + 1, Math.max(14, Math.min(40, show(r.cell, theme).length + 2))); }
      if (b.kind === "row") spread(b, from, to).forEach(([f, t], i) => { if (i > 0) atLeast(f - 1, 3); for (const x of b.cells[i]!.blocks) measure(x, f, t); });
    };
    for (const b of blocks) measure(b, 1, widths.length);
    widths.forEach((w, i) => { widths[i] = w || 14; });
    const holdsTable = (b: Block): boolean => b.kind === "table" || (b.kind === "row" && b.cells.some((c) => c.blocks.some(holdsTable)));
    if (!blocks.some(holdsTable)) widths[widths.length - 1]! += Math.max(0, PAGE_WIDTH - widths.reduce((x, y) => x + y, 0));
    const tables = blocks.filter((b) => b.kind === "table").length;
    widths.forEach((w, i) => { sheet.getColumn(i + 1).width = w; });
    const font = (o: Partial<ExcelJS.Font> = {}) => ({ name: theme.font, size: theme.size, ...o });
    let row = 1;
    const taller = (h: number) => { sheet.getRow(row).height = Math.max(sheet.getRow(row).height ?? 0, h); };
    // Excel does not fit the height of merged cells itself. A word that wraps leaves room behind it, hence nine tenths.
    const heightOf = (text: string, from: number, to: number, size: number) => {
      const chars = (widths.slice(from - 1, to).reduce((a, b) => a + b, 0) * 10 * 0.9) / size;
      return text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / chars)), 0) * size * 1.4;
    };
    /** The runs in pieces that each fit one row; a piece ends behind a word. */
    const pieces = (runs: Run[], from: number, to: number, size: number): Run[][] => {
      if (heightOf(plain(runs), from, to, size) <= HIGHEST_ROW) return [runs];
      const out: Run[][] = [[]];
      let text = "", source: Run | undefined;
      for (const r of runs) for (const [word] of r.text.matchAll(/\s+|\S{1,100}/gu)) {
        if (heightOf(text + word, from, to, size) > HIGHEST_ROW) { out.push([]); text = ""; source = undefined; }
        text += word;
        const last = out.at(-1)!; // out starts with one piece
        if (source === r) last.at(-1)!.text += word; else last.push({ ...r, text: word });
        source = r;
      }
      return out;
    };
    const span = (runs: Run[], [from, to]: readonly [number, number], o: Partial<ExcelJS.Font> & { align?: Align } = {}): void => {
      const size = o.size ?? theme.size, parts = pieces(runs, from, to, size);
      if (parts.length > 1) { for (const part of parts) span(part, [from, to], o); return; }
      if (to > from) sheet.mergeCells(row, from, row, to);
      const cell = sheet.getCell(row, from);
      cell.value = { richText: runs.map((r) => ({ text: stored(r.text), font: font({ ...o, bold: r.bold ?? o.bold, italic: r.italic }) })) };
      cell.alignment = { wrapText: true, vertical: "top", horizontal: o.align ?? "left" };
      taller(heightOf(plain(runs), from, to, size));
      row++;
    };
    const put = (col: number, given: Cell, o: Partial<ExcelJS.Font> = {}, from = 1) => {
      const early = given.value instanceof Date && given.value.getTime() < FIRST_RIGHT_DAY;
      const c: Cell = early ? { value: show(given, theme), format: "text" } : given;
      const cell = sheet.getCell(row, col);
      cell.value = c.formula ? { formula: c.formula.map((p) => (typeof p === "string" ? p : `${sheet.getColumn(from + p.col).letter}${row}`)).join(""), result: c.value as number }
        : typeof c.value === "boolean" ? show(c, theme) : typeof c.value === "string" ? stored(c.value) : (c.value ?? null);
      cell.numFmt = numFmt(c);
      cell.font = font(o);
      cell.alignment = { vertical: "top", wrapText: c.format === "text", horizontal: isNumeric(c) ? "right" : "left" };
      return cell;
    };
    const draw = (b: Block, from: number, to: number) => {
      const all = [from, to] as const;
      switch (b.kind) {
        case "heading": span(b.runs, all, { align: b.align, bold: true, color: { argb }, size: Math.round(theme.size * [1.8, 1.35, 1.1][b.level - 1]!) }); break;
        case "paragraph": {
          // One Excel row per line, so a long address does not stretch the row of its neighbour.
          const lines: Run[][] = [[]];
          for (const r of b.runs) r.text.split("\n").forEach((text, i) => { if (i > 0) lines.push([]); lines.at(-1)!.push({ ...r, text }); });
          for (const line of lines) span(line, all, { align: b.align });
          row++; break;
        }
        case "image": {
          const room = widths.slice(from - 1, to).reduce((x, y) => x + y, 0) * 7;
          const width = Math.min(room, (b.mm / 25.4) * 96), height = (width * b.image.height) / b.image.width;
          // The left edge is a fraction of a column, so an aligned image starts in the column its offset reaches.
          let offset = b.align === "right" ? room - width : b.align === "center" ? (room - width) / 2 : 0, col = from - 1;
          while (offset >= widths[col]! * 7 && col < to - 1) offset -= widths[col++]! * 7;
          sheet.addImage(book.addImage({ buffer: b.image.data as unknown as ExcelJS.Buffer /* exceljs types a Node.js Buffer and takes any bytes */, extension: b.image.type === "jpg" ? "jpeg" : "png" }),
            { tl: { col: col + offset / (widths[col]! * 7), row: row - 1 }, ext: { width, height }, editAs: "oneCell" });
          taller(height * 0.75 + 4); row++; break;
        }
        case "row": {
          const start = row;
          let end = row;
          spread(b, from, to).forEach(([f, t], i) => { row = start; for (const x of b.cells[i]!.blocks) draw(x, f, t); end = Math.max(end, row); });
          row = end; break;
        }
        case "list": b.items.forEach((i, n) => span([{ text: b.ordered ? `${n + 1}. ` : "• " }, ...i], all)); row++; break;
        case "pagebreak": if (row > 1) sheet.getRow(row - 1).addPageBreak(); break;
        case "fields":
          for (const r of b.rows) {
            put(from, { value: r.label, format: "text" }, { color: { argb: "FF666666" } });
            if (to > from + 1) sheet.mergeCells(row, from + 1, row, to);
            const text = show(r.cell, theme);
            const [first = text, ...others] = typeof r.cell.value === "string" ? pieces([{ text }], from + 1, to, theme.size).map(plain) : [text];
            put(from + 1, others.length ? { ...r.cell, value: first } : r.cell).alignment = { horizontal: "left", vertical: "top", wrapText: true };
            taller(Math.max(heightOf(r.label, from, from, theme.size), heightOf(first, from + 1, to, theme.size)));
            row++;
            for (const other of others) span([{ text: other }], [from + 1, to]);
          }
          row++; break;
        case "table": {
          b.columns.forEach((c, i) => {
            const cell = put(from + i, { value: c.label, format: "text" }, { bold: true, color: { argb: "FFFFFFFF" } });
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
            cell.alignment = { horizontal: c.numeric ? "right" : "left" };
          });
          if (tables === 1) sheet.pageSetup.printTitlesRow = `${row}:${row}`;
          const first = ++row;
          for (const r of b.rows) {
            r.forEach((c, i) => { put(from + i, c, {}, from).border = { bottom: { style: "thin", color: { argb: "FFCCCCCC" } } }; });
            row++;
          }
          if (b.totals) {
            b.totals.forEach((c, i) => {
              const cell = c ? put(from + i, c, { bold: true }) : put(from + i, { value: i === 0 ? b.totalLabel : undefined, format: "text" }, { bold: true });
              if (c?.sum && b.rows.length) { const l = sheet.getColumn(from + i).letter; cell.value = { formula: `SUM(${l}${first}:${l}${row - 1})`, result: c.value as number }; }
              cell.border = { top: { style: "medium", color: { argb } } };
            });
            row++;
          }
          row++;
        }
      }
    };
    for (const b of blocks) draw(b, 1, widths.length);
  }
  return new Uint8Array(await book.xlsx.writeBuffer());
};
