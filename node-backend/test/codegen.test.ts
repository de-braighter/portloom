import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { generateTypeScriptBundle } from "../src/codegen/generator.js";
import { parseSpecFile } from "../src/spec/parser.js";

const ORDERS_SPEC_PATH = resolve("../portloom-example-orders/src/main/resources/orders.openapi.yaml");

describe("TypeScript codegen", () => {
  it("generates strict models, outcome unions, pure hook interfaces, and wiring", () => {
    const doc = parseSpecFile(ORDERS_SPEC_PATH);
    const bundle = generateTypeScriptBundle(doc);
    assert.equal(bundle.size, 5);

    const hooksTs = bundle.get("hooks.ts") ?? "";
    assert.match(hooksTs, /export interface MoneyWireConverter/);
    assert.match(hooksTs, /export interface OrderNotEmptyGuard/);
    assert.match(hooksTs, /export type OrderApprovalOutcome = "APPROVED" \| "MANUAL_REVIEW" \| "REJECTED";/);
    assert.match(hooksTs, /export interface OrderApprovalDecider/);

    const modelsTs = bundle.get("models.ts") ?? "";
    assert.match(modelsTs, /export type OrderStatus = "DRAFT" \| "SUBMITTED" \| "UNDER_REVIEW"/);
    assert.match(modelsTs, /readonly total: Money;/);
    assert.match(modelsTs, /readonly tenantId: string;/);

    const wiringTs = bundle.get("wiring.ts") ?? "";
    assert.match(wiringTs, /export function registerHooks/);
    assert.match(wiringTs, /"money-wire-converter"/);
    assert.match(wiringTs, /"order-not-empty"/);
    assert.match(wiringTs, /"order-approval"/);
  });
});
