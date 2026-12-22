import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { parse } from "yaml";
import { build, readImage, renderDocx, renderPdf, renderXlsx } from "../src/index.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const example = (name: string) => parse(readFileSync(at(`../examples/${name}`), "utf8"));
const image = (name: string) => readImage(at(`../examples/${name}`));
const doc = (yaml: object) => build({ yaml: { title: "T", ...yaml }, image });
const invoice = (data = example("invoice.data.yaml")) => build({ yaml: example("invoice.doc.portloom.yaml"), image }, data, { yaml: example("company.theme.yaml"), image });
const long = () => {
  const data = example("invoice.data.yaml");
  return { ...data, lines: Array.from({ length: 70 }, (_, i) => ({ text: `Item ${i}`, quantity: i, price: 10 })) };
};
const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length;
const sheets = async (file: Buffer) => {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(file as unknown as ExcelJS.Buffer);
  return book;
};

describe("schema", () => {
  const ajv = new Ajv2020({ strict: false });
  const schema = JSON.parse(readFileSync(at("../../schemas/v1/doc-portloom.schema.json"), "utf8"));
  const validate = ajv.compile(schema);
  for (const file of readdirSync(at("../examples")).filter((f) => f.endsWith(".doc.portloom.yaml")))
    it(`accepts ${file}`, () => assert.ok(validate(example(file)), JSON.stringify(validate.errors)));
  it("accepts the theme file", () => {
    const theme = ajv.compile({ $ref: `${schema.$id}#/$defs/Theme` });
    assert.ok(theme(example("company.theme.yaml")), JSON.stringify(theme.errors));
  });
  it("refuses an unknown block and a block of two kinds", () => {
    assert.equal(validate({ title: "T", body: [{ tabel: "x" }] }), false);
    assert.equal(validate({ title: "T", body: [{ text: "x", table: "y" }] }), false);
  });
});

describe("build", () => {
  it("never reads data as markup", () => {
    const { blocks } = doc({ body: "{v}", data: { v: "# *no* {x}" } });
    assert.deepEqual(blocks, [{ kind: "paragraph", runs: [{ text: "# *no* {x}" }] }]);
  });
  it("repeats with each and leaves out with if", () => {
    const { blocks } = doc({ body: [{ each: "xs", if: "n > 1", text: "{n}" }], data: { xs: [{ n: 1 }, { n: 2 }, { n: 3 }] } });
    assert.deepEqual(blocks.map((b) => b.kind === "paragraph" && b.runs[0]?.text), ["2", "3"]);
  });
  it("respects precedence and parentheses", () => {
    const { blocks } = doc({ body: "{1 + 2 * 3} {(1 + 2) * 3} {10 - 2 - 3}" });
    assert.equal(blocks[0]?.kind === "paragraph" && blocks[0].runs.map((r) => r.text).join(""), "7 9 5");
  });
  it("splits a header line into left, center and right but not at a format", () => {
    const { header } = doc({ header: "{n | money} | b | {page}", body: "x", data: { n: 1 } });
    const row = header.rest[0];
    assert.ok(row?.kind === "row");
    assert.deepEqual(row.cells.map((c) => c.blocks[0]), [
      { kind: "paragraph", runs: [{ text: "EUR 1.00" }], align: "left" },
      { kind: "paragraph", runs: [{ text: "b" }], align: "center" },
      { kind: "paragraph", runs: [{ text: "", page: "current" }], align: "right" },
    ]);
  });
  it("lets the document's header and page replace the theme's", () => {
    const d = doc({ theme: { header: "theme", page: { landscape: true, margin: 30 } }, header: "own", page: { margin: [10, 15] }, body: "x" });
    assert.deepEqual(d.header.rest, [{ kind: "paragraph", runs: [{ text: "own" }] }]);
    assert.deepEqual(d.page, { size: "A4", landscape: true, margin: { top: 10, right: 15, bottom: 10, left: 15 } });
  });
  for (const [name, yaml, message] of [
    ["a missing path", { body: "{a.b}", data: { a: {} } }, 'body[1]: "a.b" is not in the data'],
    ["an unknown block", { body: [{ tabel: "x" }] }, "body[1]: exactly one of text, fields, table, row, body is needed, found: tabel"],
    ["a sum over an unknown column", { body: [{ table: "x", sum: "Z" }], data: { x: [{ a: 1 }] } }, 'body[1]: sum: there is no column "Z"'],
    ["text in arithmetic", { body: "{a * 2}", data: { a: "1" } }, 'body[1]: "a" is not a number: "1"'],
    ["{page} outside a header", { body: "{page}" }, 'body[1]: "page" is not in the data'],
    ["a page break in a row", { body: [{ row: ["a", "---"] }] }, "body[1]: the page break --- is not allowed in: row"],
    ["four header parts", { header: "a | b | c | d", body: "x" }, "header: at most three parts: left | center | right"],
  ] as const) it(`names the place of ${name}`, () => assert.throws(() => doc(yaml), { message }));
});

describe("renderers", () => {
  it("writes live formulas, totals and dates to Excel", async () => {
    const sheet = (await sheets(await renderXlsx(invoice()))).getWorksheet("Invoice 2026-0147");
    const found: Record<string, unknown> = {};
    sheet?.eachRow((row) => row.eachCell((c) => { if (c.formula) found[c.formula] = c.result; if (c.value instanceof Date) found[c.value.toISOString().slice(0, 10)] = "date"; }));
    assert.equal(found["SUM(D9:D11)"], 10853.5);
    assert.equal(found["B10*C10"], 7672.5);
    assert.equal(found["2026-12-21"], "date");
  });
  it("gives each level 1 heading a sheet and separates tables side by side", async () => {
    const book = await sheets(await renderXlsx(build({ yaml: example("report.doc.portloom.yaml"), image })));
    assert.deepEqual(book.worksheets.map((s) => s.name), ["Overview", "East", "West"]);
    const head = [1, 2, 3, 4, 5].map((c) => book.worksheets[0]?.getRow(7).getCell(c).value);
    assert.deepEqual(head, ["Name", "Revenue", null, "Region", "Deviation"]);
  });
  it("prints the first and the later headers in Excel", async () => {
    const sheet = (await sheets(await renderXlsx(invoice()))).worksheets[0];
    assert.equal(sheet?.headerFooter.differentFirst, true);
    assert.match(sheet?.headerFooter.firstHeader ?? "", /&R&8 Example Ltd/);
    assert.equal(sheet?.headerFooter.oddFooter, "&L&8 Example Ltd&C&8 Invoice 2026-0147&R&8 Page &P of &N");
  });
  it("gives Word a first header with the logo, page fields and heading styles", async () => {
    const zip = await JSZip.loadAsync(await renderDocx(invoice()));
    const xml = await Promise.all(Object.keys(zip.files).filter((f) => /^word\/(header|footer)\d\.xml$/.test(f)).map((f) => zip.file(f)!.async("string"))); // the names come from the archive
    assert.equal(xml.filter((x) => x.includes("<w:drawing>")).length, 1);
    assert.ok(xml.some((x) => x.includes("NUMPAGES")));
    const body = await zip.file("word/document.xml")!.async("string"); // every Word file has it
    assert.match(body, /<w:titlePg\/>/);
    assert.match(body, /w:val="Heading1"/);
    assert.match(body, /<w:tblHeader\/>/);
  });
  it("breaks a long table over pages in PDF", async () => {
    assert.equal(pages(await renderPdf(invoice())), 1);
    assert.equal(pages(await renderPdf(invoice(long()))), 3);
  });
});

describe("cli", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [at("../src/cli.ts"), ...args], { encoding: "utf8" });
  it("writes one file per format", () => {
    const out = mkdtempSync(join(tmpdir(), "portloom-doc-"));
    try {
      const { status, stderr } = run(at("../examples/invoice.doc.portloom.yaml"), "--out", out);
      assert.equal(status, 0, stderr);
      assert.deepEqual(readdirSync(out).sort(), ["invoice.docx", "invoice.pdf", "invoice.xlsx"]);
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
  it("exits 1 on an unknown format", () => {
    const { status, stderr } = run(at("../examples/invoice.doc.portloom.yaml"), "--to", "odt", "--out", tmpdir());
    assert.equal(status, 1);
    assert.match(stderr, /format "odt" is unknown/i);
  });
});
