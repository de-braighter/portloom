import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { compareDecimals, formatDecimal } from "../src/core/decimal.js";
import { parseIsoDurationMs, formatIsoDuration } from "../src/spec/duration.js";
import { parseSpecFile, parseSpecText } from "../src/spec/parser.js";
import { sanitizeDocument } from "../src/spec/sanitize.js";
import { validateDocument } from "../src/validator/validator.js";

const ORDERS_SPEC_PATH = resolve("../portloom-example-orders/src/main/resources/orders.openapi.yaml");

describe("spec parser, validator, decimal & duration", () => {
  it("parses and validates unchanged orders.openapi.yaml with zero issues", () => {
    const doc = parseSpecFile(ORDERS_SPEC_PATH);
    assert.equal(doc.extension.version, "1.0");
    assert.deepEqual(doc.extension.sliceOrder, ["customer", "scoring", "order"]);
    assert.ok(doc.upstreamDocuments.has("customerService"));
    const report = validateDocument(doc);
    assert.equal(report.isValid(), true, report.format());
  });

  it("strips all x-portloom metadata during sanitization", () => {
    const doc = parseSpecFile(ORDERS_SPEC_PATH);
    const sanitized = sanitizeDocument(doc);
    const serialized = JSON.stringify(sanitized);
    assert.equal(serialized.includes("x-portloom"), false);
  });

  it("detects INV5 retry without idempotency key and INV6 public schema leak", () => {
    const badYaml = `
openapi: 3.1.0
info: { title: Bad, version: 1.0.0 }
x-portloom:
  version: "1.0"
  upstreams:
    pay:
      resilience: { timeout: PT1S, retry: { maxAttempts: 3 } }
  slices:
    payment:
      model: { fromSchema: PayDto }
      binding:
        http:
          upstream: pay
          ops:
            charge: { method: POST, path: /charge }
components:
  schemas:
    PayDto:
      type: object
      properties:
        badRef: { $ref: "#/x-portloom/types/Internal" }
`;
    const doc = parseSpecText(badYaml);
    const report = validateDocument(doc);
    const codes = new Set(report.issues.map((i) => i.code));
    assert.equal(codes.has("INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY"), true);
    assert.equal(codes.has("INV6_PUBLIC_SCHEMA_LEAK"), true);
  });

  it("compares and formats decimals exactly without floating-point drift", () => {
    assert.equal(compareDecimals("1490.00", "500.00"), 1);
    assert.equal(compareDecimals("0.10", "0.1"), 0);
    assert.equal(compareDecimals("120.00", "500.00"), -1);
    assert.equal(compareDecimals("99999999999999999.01", "99999999999999999.02"), -1);
    assert.equal(formatDecimal("1490", 2), "1490.00");
    assert.equal(formatDecimal(820.5, 2), "820.50");
  });

  it("parses and formats ISO-8601 durations", () => {
    assert.equal(parseIsoDurationMs("PT1.2S"), 1200);
    assert.equal(parseIsoDurationMs("PT24H"), 86_400_000);
    assert.equal(parseIsoDurationMs("P2D"), 172_800_000);
    assert.equal(formatIsoDuration(86_400_000), "PT24H");
    assert.equal(formatIsoDuration(1500), "PT1.5S");
  });
});
