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
import { casesText } from "../conformance/cases.ts";
import { MONEY_DIGITS, rounded } from "../src/format.ts";
import { build, Expressions, jsonOf, readImage, renderDocx, renderPdf, renderXlsx } from "../src/index.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const example = (name: string) => parse(readFileSync(at(`../examples/${name}`), "utf8"));
const image = (name: string) => readImage(readFileSync(at(`../examples/${name}`)), name);
const doc = (yaml: object) => build({ yaml: { title: "T", ...yaml }, image });
const invoice = (data = example("invoice.data.yaml")) => build({ yaml: example("invoice.doc.portloom.yaml"), image }, data, { yaml: example("company.theme.yaml"), image });
const long = () => {
  const data = example("invoice.data.yaml");
  return { ...data, lines: Array.from({ length: 70 }, (_, i) => ({ text: `Item ${i}`, quantity: i, price: 10 })) };
};
const pages = (pdf: Uint8Array) => Buffer.from(pdf).toString("latin1").match(/\/Type \/Page\b/g)?.length;
const sheets = async (file: Uint8Array) => {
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

describe("conformance", () => {
  const cases = JSON.parse(readFileSync(at("../conformance/cases.json"), "utf8")) as { name: string; core: boolean; model?: unknown; error?: string; coreError?: string }[];
  it("answers every case as cases.json holds it", () => assert.equal(casesText(), readFileSync(at("../conformance/cases.json"), "utf8"), "run: node conformance/cases.ts --write, and review the diff"));
  it("holds models that the model's schema accepts", () => {
    const validate = new Ajv2020({ strict: false }).compile(JSON.parse(readFileSync(at("../../schemas/v1/doc-model.schema.json"), "utf8")));
    for (const { name, model } of cases) if (model !== undefined) assert.ok(validate(model), `${name}: ${JSON.stringify(validate.errors)}`);
  });
  it("refuses in the core what computes a value, and keeps a total of the data out of a sheet's formulas", async () => {
    const computed = { body: [{ table: "x", columns: { A: "a * 2" } }], data: { x: [{ a: 1 }] } };
    assert.throws(() => build({ yaml: { title: "T", ...computed }, image }, undefined, undefined, { expressions: Expressions.core }), { message: 'body[1]: expression "a * 2": the core computes no value, so the data must hold it' });
    const given = doc({ body: [{ table: "x", columns: { A: "a | money" }, totals: { A: "t | money" } }], data: { t: 5, x: [{ a: 1 }] } });
    const formulas: string[] = [];
    (await sheets(await renderXlsx(given))).worksheets[0]?.eachRow((row) => row.eachCell((c) => { if (c.formula) formulas.push(c.formula); }));
    assert.deepEqual(formulas, []);
  });
  it("holds a model or a refusal for every case, and both kinds", () => {
    for (const c of cases) assert.equal((c.model !== undefined ? 1 : 0) + (c.error !== undefined ? 1 : 0), 1, c.name);
    assert.ok(cases.some((c) => c.error !== undefined) && cases.some((c) => c.model !== undefined));
  });
});

describe("money", () => {
  // A small generator with a fixed seed, so a failure can be run again.
  const SEED = 20261223, RUNS = 300;
  let state = SEED;
  const next = (below: number) => { state = (state * 1103515245 + 12345) % 2147483648; return state % below; };
  it("rounds half away from zero on the decimal form", () => {
    assert.deepEqual([1.005, -1.005, 2.675, 0.125, 1e21, 0].map((v) => rounded(v, MONEY_DIGITS)), [1.01, -1.01, 2.68, 0.13, 1e21, 0]);
  });
  it("shows a total that is the sum of the amounts the lines show", () => {
    for (let run = 0; run < RUNS; run++) {
      const lines = Array.from({ length: 1 + next(12) }, () => ({ quantity: next(4000) / 8, price: next(100000) / 1000 }));
      const table = doc({ body: [{ table: "lines", columns: { Amount: "quantity * price | money" }, sum: "Amount" }], data: { lines } }).blocks[0];
      assert.ok(table?.kind === "table");
      const cents = (value: unknown) => Math.round((value as number) * 100);
      const shown = table.rows.map((r) => cents(r[0]?.value));
      for (const [i, line] of lines.entries()) assert.ok(Math.abs(shown[i]! - line.quantity * line.price * 100) <= 0.5 + 1e-6, JSON.stringify(line)); // one per line
      assert.equal(cents(table.totals?.[0]?.value), shown.reduce((a, b) => a + b, 0), JSON.stringify(lines));
      assert.equal(table.totals?.[0]?.value, cents(table.totals?.[0]?.value) / 100, "the total holds no more than two decimals");
    }
  });
});

describe("renderers", () => {
  it("reads an image from its bytes and names it in a refusal", () => {
    assert.deepEqual({ ...image("logo.png"), data: undefined }, { data: undefined, type: "png", width: 600, height: 160 });
    assert.throws(() => readImage(new Uint8Array([1, 2, 3]), "note.txt"), { message: "note.txt: only PNG and JPEG" });
  });
  it("answers bytes", async () => {
    for (const render of [renderDocx, renderXlsx, renderPdf]) assert.ok((await render(doc({ body: "x" }))) instanceof Uint8Array);
  });
  it("keeps a sheet's name valid and tells two sheets of one name apart", async () => {
    const long = "A name of more than thirty-one signs";
    const book = await sheets(await renderXlsx(doc({ body: [`# Member's list`, `# ${long}`, `# ${long}`, "# History"] })));
    assert.deepEqual(book.worksheets.map((s) => s.name), ["Member’s list", "A name of more than thirty-one", "A name of more than thirty-on 2", "History 2"]);
  });
  it("writes a day before March 1900 as text, escapes what Excel would decode and refuses a text too long for a cell", async () => {
    const book = await sheets(await renderXlsx(doc({ body: [{ fields: { Born: "born", Code: "code" } }], data: { born: "1899-12-31", code: "a_x0041_b" } })));
    const values: unknown[] = [];
    book.worksheets[0]?.eachRow((row) => row.eachCell((c) => values.push(c.value)));
    assert.deepEqual(values, ["Born", "12/31/1899", "Code", "a_x0041_b"]);
    await assert.rejects(renderXlsx(doc({ body: [{ table: "rows" }], data: { rows: [{ text: "x".repeat(32768) }] } })), /at most 32767 characters per cell/);
  });
  it("lets a very tall row of a Word table break across pages, and no other", async () => {
    const zip = await JSZip.loadAsync(await renderDocx(doc({ body: [{ table: "rows" }], data: { rows: [{ text: "short" }, { text: "long ".repeat(200) }] } })));
    const rows = (await zip.file("word/document.xml")!.async("string")).split("<w:tr>").slice(1); // every Word file has it
    assert.deepEqual(rows.map((r) => r.includes("<w:cantSplit/>")), [true, true, false]);
  });
  it("writes live formulas, totals and dates to Excel", async () => {
    const sheet = (await sheets(await renderXlsx(invoice()))).getWorksheet("Invoice 2026-0147");
    const found: Record<string, unknown> = {};
    sheet?.eachRow((row) => row.eachCell((c) => { if (c.formula) found[c.formula] = c.result; if (c.value instanceof Date) found[c.value.toISOString().slice(0, 10)] = "date"; }));
    assert.equal(found["SUM(D9:D11)"], 10853.5);
    assert.equal(found["ROUND(B10*C10,2)"], 7672.5);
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

describe("review of 2026-12-23", () => {
  it("rounds without NaN, without -0 and without a wrong cent on a large number", () => {
    assert.equal(rounded(1e19, MONEY_DIGITS), 1e19);
    assert.equal(rounded(123456789012345.67, MONEY_DIGITS), 123456789012345.67);
    assert.ok(Object.is(rounded(-0.004, MONEY_DIGITS), 0));
    assert.equal(rounded(1e-9, MONEY_DIGITS), 0);
    assert.equal(rounded(-1.005, MONEY_DIGITS), -1.01);
  });
  it("computes an amount from the price that the row shows, as the sheet's formula does", async () => {
    const built = doc({ body: [{ table: "l", columns: { Qty: "q", Price: "p | money", Amount: "q * p | money" }, sum: "Amount" }], data: { l: [{ q: 100, p: 1.005 }, { q: 3, p: 0.335 }] } });
    const table = built.blocks[0];
    assert.ok(table?.kind === "table");
    assert.deepEqual(table.rows.map((r) => r[2]?.value), [101, 1.02]);
    assert.equal(table.totals?.[2]?.value, 102.02);
    const sheet = (await sheets(await renderXlsx(built))).worksheets[0];
    assert.deepEqual([sheet?.getCell("B2").value, (sheet?.getCell("C2").value as ExcelJS.CellFormulaValue).formula], [1.01, "ROUND(A2*B2,2)"]);
  });
  it("refuses in the core a computation that the data does not reach", () => {
    const core = (body: unknown, data: Record<string, unknown>) => () => build({ yaml: { title: "T", body }, image }, data, undefined, { expressions: Expressions.core });
    assert.throws(core([{ if: "a == 2", text: "{b * 2}" }], { a: 1, b: 2 }), /body\[1\]: expression "b \* 2": the core computes no value/);
    assert.throws(core([{ each: "l", body: ["x", { fields: { A: "sum(l, v)" } }] }], { l: [] }), /body\[1\]\.body\[2\]: expression "sum\(l, v\)"/);
    assert.doesNotThrow(core([{ if: "a == 2", text: "{b}" }], { a: 1 }));
  });
  it("takes a day as it is written and refuses one that no calendar holds", () => {
    const day = (d: unknown) => { const b = doc({ body: [{ fields: { D: "d | date" } }], data: { d } }).blocks[0]; return b?.kind === "fields" ? b.rows[0]?.cell.value : undefined; };
    assert.deepEqual(day("2026-12-21T00:30:00+01:00"), new Date("2026-12-21T00:00:00Z"));
    for (const bad of ["2026-02-30", "2026-02-29", "2026-13-01", "21.12.2026", 45000, true]) assert.throws(() => day(bad), /is not a date|needs a day/, String(bad));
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
