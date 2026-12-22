import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { describe, it } from "node:test";
import {
  BackendDocumentEffectAdapter,
  InMemoryBlobClaimCheckAdapter,
  WorkbookTemplatePatchError,
  compileBackendModule,
  encodeBytesToBase64,
  evalJsonLogic,
  inspectOpenXmlWorkbook,
  parseOpenApiContract,
  parseOpenXmlWorkbookTables,
  patchOpenXmlWorkbook,
  writeZipArchive
} from "../src/index.js";
import { parse as parseYaml } from "yaml";

const utf8 = new TextEncoder();

function buildSyntheticXlsmTemplate(options?: {
  readonly withVba?: boolean;
  readonly withDtd?: boolean;
  readonly sparseBomb?: boolean;
}): Uint8Array {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection locked="0"/></xf>
  </cellXfs>
</styleSheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="VN &amp; UVN" sheetId="1" r:id="rId1"/>
    <sheet name="A" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`;
  const sharedXml = `${options?.withDtd ? "<!DOCTYPE foo [<!ENTITY xxe 'boom'>]>" : ""}<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">
  <si><t>Reporting Art. 74 IVG; Version 25.0</t></si>
</sst>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="4">
      <c r="A4" s="1"><v>0</v></c>
      <c r="B4" s="0"><f>VLOOKUP(A4,Basisdaten,2,0)</f><v>0</v></c>
      <c r="Q4" s="0"><v>2025</v></c>
    </row>
    <row r="5">
      <c r="D5" s="0"/>
    </row>
    ${options?.sparseBomb ? '<row r="99999"><c r="A99999"><v>1</v></c></row>' : ""}
  </sheetData>
</worksheet>`;
  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="40">
      <c r="F40" s="0"><f>SUM(F41:F48)</f><v>0</v></c>
      <c r="J40" s="1"><v>0</v></c>
    </row>
    <row r="43">
      <c r="F43" s="1"><v>0</v></c>
      <c r="G43" s="1"><v>0</v></c>
    </row>
  </sheetData>
</worksheet>`;

  const entries = [
    { name: "xl/workbook.xml", modifiedData: utf8.encode(workbookXml) },
    { name: "xl/_rels/workbook.xml.rels", modifiedData: utf8.encode(relsXml) },
    { name: "xl/styles.xml", modifiedData: utf8.encode(stylesXml) },
    { name: "xl/sharedStrings.xml", modifiedData: utf8.encode(sharedXml) },
    { name: "xl/worksheets/sheet1.xml", modifiedData: utf8.encode(sheet1Xml) },
    { name: "xl/worksheets/sheet2.xml", modifiedData: utf8.encode(sheet2Xml) },
    ...(options?.withVba !== false
      ? [{ name: "xl/vbaProject.bin", modifiedData: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xde, 0xad, 0xbe, 0xef]) }]
      : [])
  ];
  return writeZipArchive(entries, (raw) => new Uint8Array(deflateRawSync(raw)));
}

describe("@portloom/doc Multi-Format Renderer & Browser-Safe OpenXML Workbook Engine", () => {
  it("renders PDF, DOCX, and multi-sheet XLSX via @portloom/doc and parses XLSX tables back via JsonLogic parseXlsx", async () => {
    const oa = parseOpenApiContract(
      "api",
      parseYaml(`
openapi: "3.1.0"
info: { title: Doc Test, version: "1.0.0" }
components:
  schemas:
    DocRef:
      type: object
      required: [blobId, filename, mimeType, sizeBytes, sha256]
      properties:
        blobId: { type: string }
        filename: { type: string }
        mimeType: { type: string }
        sizeBytes: { type: integer }
        sha256: { type: string }
    Invoice:
      type: object
      required: [id, status]
      properties:
        id: { type: string }
        status: { type: string }
        lines: { type: array, items: { type: object } }
        xlsxDoc: { $ref: "#/components/schemas/DocRef" }
        pdfDoc: { $ref: "#/components/schemas/DocRef" }
        docxDoc: { $ref: "#/components/schemas/DocRef" }
paths:
  /api/invoices:
    post:
      operationId: createInvoice
      requestBody:
        required: true
        content:
          application/json:
            schema: { type: object }
      responses:
        "201":
          description: ok
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Invoice" }
`)
    );

    const skel = compileBackendModule(
      parseYaml(`
usmVersion: "1.0"
kind: BackendModule
module: doc-render-test
contracts:
  api: { openapi: ./api.yaml }
domain:
  aggregates:
    Invoice:
      schema: { $fromSchema: "api#/components/schemas/Invoice" }
      commands:
        CreateInvoice: { $fromOperation: api.createInvoice }
      stateMachine:
        stateField: status
        initial: open
        createCommand:
          command: CreateInvoice
          generateDocuments:
            xlsxDoc: InvoiceXlsx
            pdfDoc: InvoicePdf
            docxDoc: InvoiceDocx
        states:
          open: {}
inbound:
  openapiBindings:
    api.createInvoice: { aggregate: Invoice, kind: create }
outbound:
  persistence:
    Invoice: { table: invoices, idStrategy: assigned, jsonbColumns: [lines, xlsxDoc, pdfDoc, docxDoc] }
  documentTemplates:
    InvoiceXlsx:
      mimeType: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
      filenamePattern: "invoice-{{id}}.xlsx"
      format: xlsx
      theme: { font: Arial, size: 10, color: "0F172A", locale: de-CH, currency: CHF, total: Total }
      doc:
        title: "Abrechnung {id}"
        body:
          - "# Personen"
          - table: lines
            columns:
              Pseudonym: clientRef
              Berechtigung: eligibility
              Stunden: hours
            sum: Stunden
    InvoicePdf:
      mimeType: application/pdf
      filenamePattern: "invoice-{{id}}.pdf"
      format: pdf
      doc:
        title: "Abrechnung {id}"
        body:
          - "# Abrechnung {id}"
          - table: lines
            columns:
              Pseudonym: clientRef
              Stunden: hours
            sum: Stunden
    InvoiceDocx:
      mimeType: application/vnd.openxmlformats-officedocument.wordprocessingml.document
      filenamePattern: "invoice-{{id}}.docx"
      format: docx
      doc:
        title: "Abrechnung {id}"
        body:
          - "# Abrechnung {id}"
          - fields: { Nummer: id }
`),
      { api: oa },
      {},
      "hash-doc-test"
    );

    const blobStore = new InMemoryBlobClaimCheckAdapter({
      signingSecret: "portloom-doc-test-signing-secret"
    });
    const docAdapter = new BackendDocumentEffectAdapter(skel, blobStore);

    const payload = {
      id: "INV-2025-01",
      lines: [
        { clientRef: "ZH-001", eligibility: "IV", hours: 12.5 },
        { clientRef: "ZH-002", eligibility: "AHV", hours: 7.5 }
      ]
    };
    const meta = {
      moduleId: "doc-render-test",
      modelId: "Invoice",
      aggregateId: "INV-2025-01",
      version: 1,
      principalSubject: "tester",
      timestamp: "2026-05-01T10:00:00Z"
    };

    const xlsxRef = (await docAdapter.emit("docgen.InvoiceXlsx", payload, meta)) as { blobId: string };
    const pdfRef = (await docAdapter.emit("docgen.InvoicePdf", payload, meta)) as { blobId: string };
    const docxRef = (await docAdapter.emit("docgen.InvoiceDocx", payload, meta)) as { blobId: string };

    const pdfBytes = (await blobStore.readVerifiedBytes(pdfRef.blobId)).bytes;
    assert.equal(Buffer.from(pdfBytes.subarray(0, 5)).toString("utf8"), "%PDF-");

    const docxBytes = (await blobStore.readVerifiedBytes(docxRef.blobId)).bytes;
    assert.equal(docxBytes[0], 0x50); // PK ZIP header
    assert.equal(docxBytes[1], 0x4b);

    // Roundtrip: parse the @portloom/doc-generated Excel workbook using USM's browser-safe JsonLogic { parseXlsx: [...] }!
    const xlsxBytes = (await blobStore.readVerifiedBytes(xlsxRef.blobId)).bytes;
    const xlsxBase64 = encodeBytesToBase64(xlsxBytes);
    const parsed = evalJsonLogic({ parseXlsx: [xlsxBase64] }, {}) as {
      ok: boolean;
      sheetOrder: string[];
      sheets: Record<string, { headers: string[]; rows: Array<{ values: Record<string, string> }> }>;
    };
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.sheetOrder, ["Personen"]);
    assert.deepEqual(parsed.sheets["Personen"]!.headers, ["Pseudonym", "Berechtigung", "Stunden"]);
    assert.equal(parsed.sheets["Personen"]!.rows[0]!.values["Pseudonym"], "ZH-001");
    assert.equal(parsed.sheets["Personen"]!.rows[0]!.values["Stunden"], "12.5");
    assert.equal(parsed.sheets["Personen"]!.rows[1]!.values["Pseudonym"], "ZH-002");
    // Total row computed by @portloom/doc SUM formula!
    assert.equal(parsed.sheets["Personen"]!.rows[2]!.values["Stunden"], "20");
  });

  it("patches .xlsm unlocked input cells in-place while preserving VBA, protecting formulas/locked cells, neutralizing formula injection, and enforcing security limits", () => {
    const xlsmTemplate = buildSyntheticXlsmTemplate({ withVba: true });

    // 1. Writing unlocked input cells + forced D5 draft marker succeeds and preserves vbaProject.bin
    const patched = patchOpenXmlWorkbook(
      xlsmTemplate,
      {
        sheets: {
          "VN & UVN": { A4: 4036, D5: "=CMD|' /C calc'!A0" },
          A: { J40: 2, F43: 120, G43: 40 }
        },
        forceCells: { "VN & UVN": ["D5"] },
        unlockedOnly: true,
        forbidFormulaOverwrite: true,
        fullCalcOnLoad: true,
        formulaSafeStrings: true
      },
      (raw) => new Uint8Array(deflateRawSync(raw))
    );

    const inspected = inspectOpenXmlWorkbook(patched.bytes);
    assert.equal(inspected["ok"], true);
    assert.equal(inspected["hasVbaProject"], true);
    assert.equal(inspected["version"], "25.0");
    const sheets = inspected["sheets"] as Record<string, Record<string, unknown>>;
    assert.equal(sheets["VN & UVN"]!["A4"], 4036);
    assert.equal(sheets["VN & UVN"]!["Q4"], 2025);
    // Formula injection string prefixed with leading apostrophe!
    assert.equal(sheets["VN & UVN"]!["D5"], "'=CMD|' /C calc'!A0");
    assert.equal(sheets["A"]!["F43"], 120);
    assert.equal(sheets["A"]!["J40"], 2);

    // 2. Attempting to overwrite formula cell F40 or locked cell Q4 fails fast!
    assert.throws(
      () =>
        patchOpenXmlWorkbook(xlsmTemplate, {
          sheets: { A: { F40: 999 } },
          unlockedOnly: true,
          forbidFormulaOverwrite: true
        }),
      WorkbookTemplatePatchError
    );
    assert.throws(
      () =>
        patchOpenXmlWorkbook(xlsmTemplate, {
          sheets: { "VN & UVN": { Q4: 2026 } },
          unlockedOnly: true
        }),
      WorkbookTemplatePatchError
    );

    // 3. Inbound parseOpenXmlWorkbookTables refuses VBA macros, XXE DTDs, and sparse coordinate bombs!
    const vbaRejected = parseOpenXmlWorkbookTables(xlsmTemplate, { forbidVba: true });
    assert.equal(vbaRejected["ok"], false);
    assert.match(String(vbaRejected["error"]), /vbaProject\.bin/i);

    const dtdRejected = parseOpenXmlWorkbookTables(
      buildSyntheticXlsmTemplate({ withVba: false, withDtd: true })
    );
    assert.equal(dtdRejected["ok"], false);
    assert.match(String(dtdRejected["error"]), /DOCTYPE|entity/i);

    const sparseRejected = parseOpenXmlWorkbookTables(
      buildSyntheticXlsmTemplate({ withVba: false, sparseBomb: true })
    );
    assert.equal(sparseRejected["ok"], false);
    assert.match(String(sparseRejected["error"]), /coordinate|exceeds/i);
  });
});
