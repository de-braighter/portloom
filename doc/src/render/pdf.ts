// Renders the document model to PDF with pdfmake and its embedded font Roboto.
import { createRequire } from "node:module";
import { show } from "../format.ts";
import { GAP, SMALL, type Block, type Renderer, type Run } from "../model.ts";
const require = createRequire(import.meta.url);
const Printer = require("pdfmake");
const vfs = require("pdfmake/build/vfs_fonts.js") as Record<string, string>;
const font = (name: string) => Buffer.from(vfs[`Roboto-${name}.ttf`]!, "base64"); // the four files ship with pdfmake
const fonts = { Roboto: { normal: font("Regular"), bold: font("Medium"), italics: font("Italic"), bolditalics: font("MediumItalic") } };
const MM = 72 / 25.4;
type Numbers = { current: number; total: number };

export const renderPdf: Renderer = async (doc) => {
  const { theme, page } = doc, color = `#${theme.color}`;
  const m = { top: page.margin.top * MM, right: page.margin.right * MM, bottom: page.margin.bottom * MM, left: page.margin.left * MM };
  const sides = page.size === "A4" ? [595.28, 841.89] : [612, 792];
  const width = sides[page.landscape ? 1 : 0]! - m.left - m.right;
  const runs = (rs: Run[], n?: Numbers) => rs.map((r) => ({ text: r.page ? String(n?.[r.page] ?? "") : r.text, bold: r.bold, italics: r.italic }));
  const block = (b: Block, width: number, n?: Numbers): object => {
    switch (b.kind) {
      case "heading": return { text: runs(b.runs, n), alignment: b.align, bold: true, color, fontSize: theme.size * [1.8, 1.35, 1.1][b.level - 1]!, margin: [0, 10, 0, 6] };
      case "paragraph": return { text: runs(b.runs, n), alignment: b.align, margin: [0, 0, 0, n ? 2 : 8] };
      case "image": return { image: Buffer.from(b.image.data), width: Math.min(width, b.mm * MM), alignment: b.align, margin: [0, 0, 0, n ? 2 : 8] };
      case "list": return { [b.ordered ? "ol" : "ul"]: b.items.map((i) => ({ text: runs(i, n) })), margin: [0, 0, 0, 8] };
      case "pagebreak": return { text: "", pageBreak: "after" };
      case "row": {
        const free = width - GAP * MM * (b.cells.length - 1);
        return { columnGap: GAP * MM, columns: b.cells.map((c) => ({ width: free * c.share, stack: c.blocks.map((x) => block(x, free * c.share, n)) })) };
      }
      case "fields": {
        const label = Math.min(width / 2, Math.max(width * 0.28, ...b.rows.map((r) => r.label.length * theme.size * 0.58)));
        return { layout: "noBorders", margin: [0, 0, 0, 10], table: { widths: [label, "*"], body: b.rows.map((r) => [{ text: r.label, color: "#666666" }, show(r.cell, theme)]) } };
      }
      case "table": {
        const all = b.columns.reduce((n, c) => n + c.weight, 0);
        const align = (i: number) => (b.columns[i]!.numeric ? "right" : "left");
        const body = [
          b.columns.map((c, i) => ({ text: c.label, bold: true, color: "#FFFFFF", fillColor: color, alignment: align(i) })),
          ...b.rows.map((r) => r.map((c, i) => ({ text: show(c, theme), alignment: align(i) }))),
          ...(b.totals ? [b.totals.map((c, i) => ({ text: c ? show(c, theme) : i === 0 ? b.totalLabel : "", bold: true, alignment: align(i) }))] : []),
        ];
        const last = body.length;
        return { margin: [0, 2, 0, 12], table: { headerRows: 1, dontBreakRows: true, widths: b.columns.map((c) => (width * c.weight) / all - 8), body },
          layout: { vLineWidth: () => 0, hLineWidth: (i: number) => (b.totals && i === last - 1 ? 1 : 0.5), hLineColor: (i: number) => (b.totals && i === last - 1 ? color : "#CCCCCC"), paddingTop: () => 4, paddingBottom: () => 4 } };
      }
    }
  };
  const base = { pageSize: page.size, pageOrientation: page.landscape ? "landscape" : "portrait", defaultStyle: { font: "Roboto", fontSize: theme.size, lineHeight: 1.15 } };
  const strip = (blocks: Block[], n: Numbers) => ({ stack: blocks.map((b) => block(b, width, n)), fontSize: SMALL.size, color: `#${SMALL.color}` });
  const print = (definition: object): Promise<Buffer> => new Promise((resolve, reject) => {
    const pdf = new Printer(fonts).createPdfKitDocument({ ...base, ...definition });
    const chunks: Buffer[] = [];
    pdf.on("data", (c: Buffer) => chunks.push(c)); pdf.on("end", () => resolve(Buffer.concat(chunks))); pdf.on("error", reject); pdf.end();
  });
  // pdfmake does not make room for a header, so each one is laid out once alone to learn its height.
  const height = async (blocks: Block[]) => {
    if (blocks.length === 0) return 0;
    let end = 0;
    await print({ pageMargins: [m.left, 0, m.right, 0], content: [strip(blocks, { current: 88, total: 88 }), { text: " ", id: "end" }],
      pageBreakBefore: (node: { id?: string; startPosition: { top: number } }) => { if (node.id === "end") end = node.startPosition.top; return false; } });
    return end;
  };
  const head = { first: await height(doc.header.first), rest: await height(doc.header.rest) };
  const foot = { first: await height(doc.footer.first), rest: await height(doc.footer.rest) };
  const topFor = (h: number) => Math.max(m.top, h ? m.top / 2 + h + 6 : 0);
  // All pages share one margin: a spacer makes up for a taller first header, and the taller footer counts for all.
  const top = topFor(head.rest), bottom = Math.max(m.bottom, m.bottom / 2 + Math.max(foot.first, foot.rest) + 6), extra = topFor(head.first) - top;
  const which = (current: number) => (current === 1 ? "first" : "rest");
  return print({
    info: { title: doc.title }, pageMargins: [m.left, top, m.right, bottom],
    header: (current: number, total: number) => ({ ...strip(doc.header[which(current)], { current, total }), margin: [m.left, m.top / 2, m.right, 0] }),
    footer: (current: number, total: number) => ({ ...strip(doc.footer[which(current)], { current, total }), margin: [m.left, bottom - m.bottom / 2 - foot[which(current)], m.right, 0] }),
    content: [...(extra > 0 ? [{ text: " ", fontSize: 1, lineHeight: 1, margin: [0, 0, 0, extra] }] : []), ...doc.blocks.map((b) => block(b, width))],
  });
};
