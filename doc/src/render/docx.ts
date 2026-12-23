// Renders the document model to Word with real heading styles, lists, repeating table headers and page fields.
import { AlignmentType, BorderStyle, Document, Footer, Header, HeadingLevel, ImageRun, LevelFormat, LineRuleType, Packer, PageBreak, PageNumber, PageOrientation, Paragraph, ShadingType, Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType, type IRunOptions } from "docx";
import { show } from "../format.ts";
import { GAP, SMALL, type Align, type Block, type Cell, type Renderer, type Run, type Theme } from "../model.ts";
const TWIP = 1440 / 25.4;
const NONE = { style: BorderStyle.NONE, size: 0, color: "auto" };
const LONGEST_WHOLE_WORD = 20; // signs; a longer word may break, so it widens no column
const CELL_PADDING = 160; // twips, left and right of a cell's text
const SIGN_WIDTH = 12.5; // twips per point of the font size, for a wide sign of a bold sans-serif font
const LONGEST_WHOLE_CELL = 500; // signs; the lines of a row taller than a page vanish unless the row may break

/** The widths of a table's columns: no short word, amount or day breaks while the page has room; the rest goes by weight. */
function columnWidthsOf(b: Block & { kind: "table" }, width: number, theme: Theme): number[] {
  const wordOf = (text: string) => Math.max(...text.split(/\s+/).map((w) => Math.min(LONGEST_WHOLE_WORD, w.length)));
  const wholeOf = (c: Cell | undefined) => (c === undefined ? 0 : typeof c.value === "string" ? wordOf(show(c, theme)) : show(c, theme).length);
  const least = b.columns.map((c, i) => CELL_PADDING + SIGN_WIDTH * theme.size * Math.max(wordOf(c.label), i === 0 && b.totals ? wordOf(b.totalLabel) : 0, wholeOf(b.totals?.[i]), ...b.rows.map((r) => wholeOf(r[i]))));
  const needed = least.reduce((n, l) => n + l, 0);
  if (needed >= width) { // texts give way first, since a broken amount or day misleads more than a broken word
    const firm = b.columns.map((_, i) => b.rows.every((r) => typeof r[i]!.value !== "string") && least[i]! < width / 4); // every row has every column
    const kept = least.reduce((n, l, i) => n + (firm[i] ? l : 0), 0), soft = needed - kept;
    if (soft > 0 && width - kept > soft / 2) return least.map((l, i) => Math.floor(firm[i] ? l : ((width - kept) * l) / soft));
    return least.map((l) => Math.floor((width * l) / needed));
  }
  let open = b.columns.map((_, i) => i), room = width;
  const sizes = [...least];
  for (;;) { // a column whose share is below its least keeps the least; the others share what is left
    const weights = open.reduce((n, i) => n + b.columns[i]!.weight, 0), narrow = open.filter((i) => (room * b.columns[i]!.weight) / weights < least[i]!);
    if (narrow.length === 0) {
      for (const i of open) sizes[i] = (room * b.columns[i]!.weight) / weights;
      return sizes.map(Math.floor);
    }
    room -= narrow.reduce((n, i) => n + least[i]!, 0);
    open = open.filter((i) => !narrow.includes(i));
  }
}

export const renderDocx: Renderer = async (doc) => {
  const { theme, page } = doc, half = theme.size * 2, mm = (n: number) => Math.round(n * TWIP);
  const [w, h] = page.size === "A4" ? [11906, 16838] : [12240, 15840];
  const width = (page.landscape ? h! : w!) - mm(page.margin.left) - mm(page.margin.right);
  const ALIGN = { left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT };
  const align = (a?: Align) => (a ? { alignment: ALIGN[a] } : {});
  const run = (text: string, options: IRunOptions = {}) => text.split("\n").map((t, i) => new TextRun({ ...options, text: t, ...(i > 0 && { break: 1 }) }));
  const runs = (rs: Run[], small?: IRunOptions) => rs.flatMap((r) => {
    const o = { ...small, bold: r.bold, italics: r.italic };
    return r.page ? [new TextRun({ ...o, children: [r.page === "current" ? PageNumber.CURRENT : PageNumber.TOTAL_PAGES] })] : run(r.text, o);
  });
  // Word asks for a paragraph after every table; its exact height is the gap.
  const gap = (twips: number) => new Paragraph({ spacing: { before: 0, after: 0, line: twips, lineRule: LineRuleType.EXACT }, children: [] });
  let lists = 0;
  const cell = (text: string, size: number, o: { right?: boolean; run?: IRunOptions; fill?: string; line?: string } = {}) => new TableCell({
    width: { size, type: WidthType.DXA }, margins: { top: 60, bottom: 60, left: 80, right: 80 },
    ...(o.fill && { shading: { type: ShadingType.CLEAR, fill: o.fill, color: "auto" } }),
    borders: { left: NONE, right: NONE, top: o.line ? { style: BorderStyle.SINGLE, size: 8, color: o.line } : NONE },
    children: [new Paragraph({ alignment: o.right ? AlignmentType.RIGHT : AlignmentType.LEFT, children: run(text, o.run) })] });
  const grid = (sizes: number[], rows: TableRow[], lines: boolean) => [new Table({
    width: { size: sizes.reduce((a, b) => a + b, 0), type: WidthType.DXA }, columnWidths: sizes, layout: TableLayoutType.FIXED, rows,
    borders: { top: NONE, left: NONE, right: NONE, insideVertical: NONE, bottom: NONE, insideHorizontal: lines ? { style: BorderStyle.SINGLE, size: 4, color: "CCCCCC" } : NONE } }),
    gap(240)];
  const block = (b: Block, width: number, small?: IRunOptions): (Paragraph | Table)[] => {
    switch (b.kind) {
      case "heading": return [new Paragraph({ heading: [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3][b.level - 1]!, ...align(b.align), children: runs(b.runs) })];
      case "paragraph": return [new Paragraph({ spacing: { after: small ? 40 : 160 }, ...align(b.align), children: runs(b.runs, small) })];
      case "image": {
        const px = Math.min(b.mm / 25.4, width / 1440) * 96;
        return [new Paragraph({ spacing: { after: small ? 40 : 160 }, ...align(b.align), children: [new ImageRun({ type: b.image.type, data: b.image.data, transformation: { width: px, height: (px * b.image.height) / b.image.width } })] })];
      }
      case "row": {
        const free = width - mm(GAP) * (b.cells.length - 1), last = b.cells.length - 1;
        const s = b.cells.map((c, i) => Math.floor(free * c.share) + (i < last ? mm(GAP) : 0));
        return [new Table({ width: { size: s.reduce((x, y) => x + y, 0), type: WidthType.DXA }, columnWidths: s, layout: TableLayoutType.FIXED,
          borders: { top: NONE, left: NONE, right: NONE, bottom: NONE, insideVertical: NONE, insideHorizontal: NONE },
          rows: [new TableRow({ children: b.cells.map((c, i) => {
            const inner = c.blocks.flatMap((x) => block(x, Math.floor(free * c.share), small));
            return new TableCell({ width: { size: s[i]!, type: WidthType.DXA }, margins: { top: 0, bottom: 0, left: 0, right: i < last ? mm(GAP) : 0 }, children: inner.length ? inner : [gap(20)] });
          }) })] }), gap(20)];
      }
      case "list": { const instance = lists++; return b.items.map((i) => new Paragraph({ numbering: { reference: b.ordered ? "ol" : "ul", level: 0, instance }, spacing: { after: 60 }, children: runs(i, small) })); }
      case "pagebreak": return [new Paragraph({ children: [new PageBreak()] })];
      case "fields": { const label = Math.round(Math.min(width / 2, Math.max(width * 0.28, ...b.rows.map((r) => r.label.length * theme.size * 12)))), s = [label, width - label];
        return grid(s, b.rows.map((r) => new TableRow({ cantSplit: true, children: [cell(r.label, s[0]!, { run: { color: "666666" } }), cell(show(r.cell, theme), s[1]!)] })), false); }
      case "table": {
        const s = columnWidthsOf(b, width, theme);
        const right = (i: number) => b.columns[i]!.numeric;
        return grid(s, [
          new TableRow({ tableHeader: true, cantSplit: true, children: b.columns.map((c, i) => cell(c.label, s[i]!, { right: right(i), fill: theme.color, run: { bold: true, color: "FFFFFF" } })) }),
          ...b.rows.map((r) => new TableRow({ cantSplit: r.every((c) => show(c, theme).length < LONGEST_WHOLE_CELL), children: r.map((c, i) => cell(show(c, theme), s[i]!, { right: right(i) })) })),
          ...(b.totals ? [new TableRow({ cantSplit: true, children: b.totals.map((c, i) => cell(c ? show(c, theme) : i === 0 ? b.totalLabel : "", s[i]!, { right: right(i), line: theme.color, run: { bold: true } })) })] : []),
        ], true);
      }
    }
  };
  const strip = (blocks: Block[]) => ({ children: blocks.length ? blocks.flatMap((b) => block(b, width, { size: SMALL.size * 2, color: SMALL.color })) : [new Paragraph({ children: [] })] });
  const heading = (scale: number) => ({ run: { font: theme.font, bold: true, color: theme.color, size: Math.round(half * scale) }, paragraph: { spacing: { before: 200, after: 120 }, keepNext: true } });
  const level = (format: (typeof LevelFormat)[keyof typeof LevelFormat], text: string) => [{ level: 0, format, text, alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 360, hanging: 260 } } } }];
  return new Uint8Array(await Packer.toArrayBuffer(new Document({
    title: doc.title, creator: "Portloom",
    styles: { default: { document: { run: { font: theme.font, size: half } }, heading1: heading(1.8), heading2: heading(1.35), heading3: heading(1.1) } },
    numbering: { config: [{ reference: "ul", levels: level(LevelFormat.BULLET, "•") }, { reference: "ol", levels: level(LevelFormat.DECIMAL, "%1.") }] },
    sections: [{
      properties: { titlePage: true, page: {
        size: { width: w!, height: h!, orientation: page.landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
        margin: { top: mm(page.margin.top), right: mm(page.margin.right), bottom: mm(page.margin.bottom), left: mm(page.margin.left), header: mm(page.margin.top / 2), footer: mm(page.margin.bottom / 2) } } },
      headers: { first: new Header(strip(doc.header.first)), default: new Header(strip(doc.header.rest)) },
      footers: { first: new Footer(strip(doc.footer.first)), default: new Footer(strip(doc.footer.rest)) },
      children: doc.blocks.flatMap((b) => block(b, width)) }],
  })));
};
