import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  SkeletonCompileError,
  compileFromFile,
  compileFromMemory,
  verifyRuleLibraryFile,
  type JsonObj
} from "../src/index.js";

const EXAMPLES_DIR = resolve(import.meta.dirname, "../../..", "docs/usm-architecture/examples");

function loadExampleYaml(fileName: string): JsonObj {
  return parseYaml(readFileSync(resolve(EXAMPLES_DIR, fileName), "utf8")) as JsonObj;
}

describe("USM 5-Pass SkeletonCompiler & Static Proofs", () => {
  it("runs all embedded self-tests of governance-core.rules.yaml", () => {
    const lib = verifyRuleLibraryFile(resolve(EXAMPLES_DIR, "governance-core.rules.yaml"));
    assert.equal(lib.library, "governance-core");
    assert.equal(lib.version, "1.0.0");
    assert.ok(lib.rules["hasRole"]);
    assert.ok(lib.rules["highValueJustification"]);
  });

  it("compiles order.backend.yaml and order-cockpit.frontend.yaml with full $useRule inlining", () => {
    const beSkeleton = compileFromFile(resolve(EXAMPLES_DIR, "order.backend.yaml"));
    assert.equal(beSkeleton.kind, "BackendModule");
    assert.equal(beSkeleton.moduleId, "order-service");
    assert.equal(beSkeleton.adapterPlans.httpRoutes?.length, 4);

    // Verify internalRiskFlag is in Domain Model & SQL StoragePlan, but NOT in OpenAPI response whitelist or Outbox whitelist!
    assert.ok(beSkeleton.models["Order"]?.fields["internalRiskFlag"]);
    assert.ok(
      beSkeleton.adapterPlans.persistence?.["Order"]?.columnByDomainField["internalRiskFlag"]
    );
    const readWhitelist = beSkeleton.bindings["ordersApi.getOrder"]!.responseDelta.targetWhitelist;
    assert.equal(readWhitelist.includes("internalRiskFlag"), false);

    const rejectTransition = beSkeleton.machines["Order"]!.states["SUBMITTED"]!.transitions["REJECT"]!;
    assert.equal(rejectTransition.advertisedOperationId, "rejectOrder");
    assert.equal(
      rejectTransition.effects[0]!.delta.targetWhitelist.includes("internalRiskFlag"),
      false
    );
    // Verify $useRule was completely inlined into a pure JSONLogic AST without $useRule
    assert.equal(JSON.stringify(rejectTransition.invariants[0]!.assertAst).includes("$useRule"), false);

    const feSkeleton = compileFromFile(resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"));
    assert.equal(feSkeleton.kind, "FrontendModule");
    assert.equal(feSkeleton.moduleId, "order-cockpit");
    assert.ok(feSkeleton.machines["__ui__"]?.states["creating.stepBasics"]);
    assert.ok(feSkeleton.machines["__ui__"]?.states["viewing.confirmingReject"]);
    // Relative ^.^.browsing in confirmingReject.CONFIRM_REJECT.onSuccess resolved to canonical 'browsing'
    const confirmTrans =
      feSkeleton.machines["__ui__"]!.states["viewing.confirmingReject"]!.transitions["CONFIRM_REJECT"]!;
    assert.equal(confirmTrans.effects[0]!.onSuccessTargetState, "browsing");
  });

  it("Proof 1: rejects a RuleLibrary when any embedded test vector fails", () => {
    const brokenLib = loadExampleYaml("governance-core.rules.yaml");
    const rules = brokenLib["rules"] as JsonObj;
    const hv = rules["highValueJustification"] as JsonObj;
    (hv["tests"] as JsonObj[])[0]!["expect"] = false; // flip expected outcome

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: loadExampleYaml("order.backend.yaml"),
          contracts: { ordersApi: loadExampleYaml("orders.openapi.yaml") },
          ruleLibraries: { gov: brokenLib }
        }),
      (err: unknown) =>
        err instanceof SkeletonCompileError && err.code === "RULE_SELF_TEST_FAILED"
    );
  });

  it("Proof 2: rejects $useRule parameter type mismatch at compile time", () => {
    const beDoc = loadExampleYaml("order.backend.yaml");
    const invariants = ((beDoc["rules"] as JsonObj)["invariants"] as JsonObj);
    // Bind string 'entity.currency' to numeric 'amount' parameter!
    ((invariants["detailedReasonForHighValue"] as JsonObj)["assert"] as JsonObj)["with"] = {
      amount: { var: "entity.currency" },
      threshold: 1000,
      justification: { var: "command.reason" },
      minChars: 20
    };

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: beDoc,
          contracts: { ordersApi: loadExampleYaml("orders.openapi.yaml") },
          ruleLibraries: { gov: loadExampleYaml("governance-core.rules.yaml") }
        }),
      (err: unknown) =>
        err instanceof SkeletonCompileError && err.code === "RULE_PARAM_TYPE_MISMATCH"
    );
  });

  it("Proof 3: rejects non-monotonic constraint weakening in Frontend delta.narrow", () => {
    const feDoc = loadExampleYaml("order-cockpit.frontend.yaml");
    // OpenAPI RejectOrderRequest requires reason.minLength = 5; try weakening to 2!
    ((feDoc["models"] as JsonObj)["RejectCommand"] as JsonObj)["delta"] = {
      narrow: {
        reason: { type: "string", minLength: 2 }
      }
    };

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: feDoc,
          contracts: {
            ordersApi: loadExampleYaml("orders.openapi.yaml"),
            customersApi: loadExampleYaml("customers.openapi.yaml")
          },
          ruleLibraries: { gov: loadExampleYaml("governance-core.rules.yaml") }
        }),
      (err: unknown) =>
        err instanceof SkeletonCompileError && err.code === "NON_MONOTONIC_CONSTRAINT"
    );
  });

  it("Proof 4 & 5: detects unknown var paths (contract drift) and cyclic derivations", () => {
    const feDoc = loadExampleYaml("order-cockpit.frontend.yaml");
    const derivations = (feDoc["rules"] as JsonObj)["derivations"] as JsonObj;
    derivations["OrderView.itemCount"] = { var: "OrderView.nonExistentField" };

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: feDoc,
          contracts: {
            ordersApi: loadExampleYaml("orders.openapi.yaml"),
            customersApi: loadExampleYaml("customers.openapi.yaml")
          },
          ruleLibraries: { gov: loadExampleYaml("governance-core.rules.yaml") }
        }),
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
    );

    // Now test cyclic derivations: fieldA -> fieldB -> fieldA
    const feCycle = loadExampleYaml("order-cockpit.frontend.yaml");
    (((feCycle["models"] as JsonObj)["OrderView"] as JsonObj)["delta"] as JsonObj)["extend"] = {
      itemCount: { type: "integer", readOnly: true },
      secondCount: { type: "integer", readOnly: true }
    };
    ((feCycle["rules"] as JsonObj)["derivations"] as JsonObj) = {
      "OrderView.itemCount": { "+": [{ var: "OrderView.secondCount" }, 1] },
      "OrderView.secondCount": { "+": [{ var: "OrderView.itemCount" }, 1] }
    };

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: feCycle,
          contracts: {
            ordersApi: loadExampleYaml("orders.openapi.yaml"),
            customersApi: loadExampleYaml("customers.openapi.yaml")
          },
          ruleLibraries: { gov: loadExampleYaml("governance-core.rules.yaml") }
        }),
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "DERIVATION_CYCLE"
    );
  });

  it("Proof 6: prevents local UI extend fields from leaking over OpenAPI without portDelta.exclude", () => {
    const feDoc = loadExampleYaml("order-cockpit.frontend.yaml");
    const creatingStates = (((feDoc["stateMachine"] as JsonObj)["states"] as JsonObj)["creating"] as JsonObj)[
      "states"
    ] as JsonObj;
    const submitTrans = ((creatingStates["stepReview"] as JsonObj)["on"] as JsonObj)[
      "SUBMIT_ORDER"
    ] as JsonObj;
    delete submitTrans["portDelta"]; // Remove exclude: [confirmExpressFee]!

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: feDoc,
          contracts: {
            ordersApi: loadExampleYaml("orders.openapi.yaml"),
            customersApi: loadExampleYaml("customers.openapi.yaml")
          },
          ruleLibraries: { gov: loadExampleYaml("governance-core.rules.yaml") }
        }),
      (err: unknown) =>
        err instanceof SkeletonCompileError && err.code === "PORT_CONTRACT_MISMATCH"
    );
  });

  it("Proof 7: detects trapped overlay dialogs without exit transitions", () => {
    const feDoc = loadExampleYaml("order-cockpit.frontend.yaml");
    const viewingStates = (((feDoc["stateMachine"] as JsonObj)["states"] as JsonObj)["viewing"] as JsonObj);
    const confirmingReject = ((viewingStates["states"] as JsonObj)["confirmingReject"] as JsonObj)[
      "on"
    ] as JsonObj;
    // Trap user inside confirmingReject by overriding inherited CLOSE_DETAIL as well!
    confirmingReject["CLOSE_DETAIL"] = { target: "confirmingReject" };
    (confirmingReject["CANCEL"] as JsonObj)["target"] = "confirmingReject";
    ((confirmingReject["CONFIRM_REJECT"] as JsonObj)["onSuccess"] as JsonObj)["target"] =
      "confirmingReject";

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: feDoc,
          contracts: {
            ordersApi: loadExampleYaml("orders.openapi.yaml"),
            customersApi: loadExampleYaml("customers.openapi.yaml")
          },
          ruleLibraries: { gov: loadExampleYaml("governance-core.rules.yaml") }
        }),
      (err: unknown) =>
        err instanceof SkeletonCompileError && err.code === "TRAPPED_OVERLAY_DIALOG"
    );
  });
});
