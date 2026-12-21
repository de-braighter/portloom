import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  DeterministicContextAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  RecordingEffectAdapter,
  SkeletonMachine,
  compileFromFile,
  compileFromMemory
} from "../src/index.js";

const EXAMPLES_DIR = resolve(import.meta.dirname, "../../..", "docs/usm-architecture/examples");

describe("Zero-I/O SkeletonMachine Headless Verification", () => {
  it("executes complete Order lifecycle, HATEOAS-light _actions, leakage protection, and optimistic locking in RAM", async () => {
    const skeleton = compileFromFile(resolve(EXAMPLES_DIR, "order.backend.yaml"));
    const store = new InMemoryStateStoreAdapter();
    const uow = new ImmediateUnitOfWorkAdapter();
    const effects = new RecordingEffectAdapter();
    const context = new DeterministicContextAdapter({
      principal: { subject: "alice", roles: ["ORDER_CREATOR"], claims: {} }
    });
    const extensions = new MapExtensionAdapter();

    const machine = new SkeletonMachine(skeleton, { store, uow, effects, context, extensions });

    // 1. Create a high-value order (12,000 CHF >= 10,000 risk threshold & >= 1,000 justification threshold)
    const created = await machine.dispatch({
      bindingId: "ordersApi.createOrder",
      payload: {
        customerId: "11111111-1111-7111-8111-111111111111",
        deliveryType: "EXPRESS",
        currency: "CHF",
        items: [
          { sku: "SRV-blade", quantity: 2, unitPrice: 5000 },
          { sku: "SRV-rack", quantity: 1, unitPrice: 2000 }
        ],
        // Attempt Mass-Assignment injection of internal/readonly fields!
        internalRiskFlag: false,
        status: "APPROVED"
      }
    });

    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.status, "CREATED");
    assert.equal(created.version, 1);
    assert.equal(created.state, "SUBMITTED");
    assert.equal(created.data["totalAmount"], 12000);
    // Mass-assignment blocked & internalRiskFlag never leaked to API response:
    assert.equal(created.data["status"], "SUBMITTED");
    assert.equal(Object.hasOwn(created.data, "internalRiskFlag"), false);
    // Creator lacks ORDER_APPROVER -> HATEOAS-light _actions is empty!
    assert.deepEqual(created.data["_actions"], []);
    assert.equal(created.data["_version"], 1);

    // Internal domain state in store DOES hold internalRiskFlag = true, while outbox excluded it:
    const rawStored = await store.load("Order", created.id);
    assert.equal(rawStored?.data["internalRiskFlag"], true);
    assert.equal(effects.recorded.length, 1);
    assert.equal(effects.recorded[0]!.portId, "outbox.OrderSubmitted");
    assert.equal(
      Object.hasOwn((effects.recorded[0]!.payload["entity"] as Record<string, unknown>), "internalRiskFlag"),
      false
    );

    // 2. Creator tries to call rejectOrder directly -> FORBIDDEN (403)
    const forbiddenReject = await machine.dispatch({
      bindingId: "ordersApi.rejectOrder",
      targetId: created.id,
      payload: { reason: "Eigenmaechtiges Storno durch Ersteller", _version: 1 }
    });
    assert.equal(forbiddenReject.ok, false);
    if (!forbiddenReject.ok) assert.equal(forbiddenReject.code, "FORBIDDEN");

    // 3. Switch principal to ORDER_APPROVER -> read() immediately advertises _actions: ["rejectOrder"]
    context.setPrincipal({ subject: "bob-approver", roles: ["ORDER_APPROVER"], claims: {} });
    const readAsApprover = await machine.read({
      bindingId: "ordersApi.getOrder",
      targetId: created.id
    });
    assert.equal(readAsApprover.ok, true);
    if (readAsApprover.ok) {
      assert.deepEqual(readAsApprover.data["_actions"], ["rejectOrder"]);
    }

    // 4. Reject with too-short reason (< 20 chars for >= 1000 CHF) -> INVARIANT_VIOLATION on field 'reason'
    const shortReject = await machine.dispatch({
      bindingId: "ordersApi.rejectOrder",
      targetId: created.id,
      payload: { reason: "Zu teuer", _version: 1 }
    });
    assert.equal(shortReject.ok, false);
    if (!shortReject.ok) {
      assert.equal(shortReject.code, "INVARIANT_VIOLATION");
      assert.equal(shortReject.violations?.[0]?.field, "reason");
      assert.equal(
        shortReject.violations?.[0]?.errorKey,
        "governance.justification.tooShortForHighValue"
      );
    }

    // 5. Reject with valid reason -> transitions to final state REJECTED, version 2, _actions becomes []
    const validReject = await machine.dispatch({
      bindingId: "ordersApi.rejectOrder",
      targetId: created.id,
      payload: {
        reason: "Budgetfreigabe fuer Q4 wurde vom Lenkungsausschuss abgelehnt",
        _version: 1
      }
    });
    assert.equal(validReject.ok, true);
    if (!validReject.ok) return;
    assert.equal(validReject.state, "REJECTED");
    assert.equal(validReject.version, 2);
    assert.equal(
      validReject.data["rejectionReason"],
      "Budgetfreigabe fuer Q4 wurde vom Lenkungsausschuss abgelehnt"
    );
    assert.deepEqual(validReject.data["_actions"], []);
    assert.deepEqual(Object.keys(validReject.diff).sort(), [
      "rejectedBy",
      "rejectionReason",
      "status"
    ]);

    // 6. Stale version or transition from final state -> conflict
    const staleAttempt = await machine.dispatch({
      bindingId: "ordersApi.rejectOrder",
      targetId: created.id,
      payload: {
        reason: "Zweiter Versuch mit veralteter Version 1",
        _version: 1
      }
    });
    assert.equal(staleAttempt.ok, false);
    if (!staleAttempt.ok) assert.equal(staleAttempt.code, "STATE_CONFLICT");
  });

  it("synthesizes Delta = 0 single-state ACTIVE CRUD when stateMachine is omitted and verifies Boot Extension Handshake", async () => {
    const crudSkeleton = compileFromMemory({
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "tag-catalog",
        contracts: { tagsApi: { openapi: "tags" } },
        domain: {
          aggregates: {
            Tag: {
              schema: {
                type: "object",
                required: ["label"],
                properties: {
                  id: { type: "string", readOnly: true },
                  label: { type: "string", minLength: 2 },
                  customCode: { type: "string" }
                }
              }
              // stateMachine omitted -> Delta = 0!
            }
          }
        },
        inbound: {
          openapiBindings: {
            "tagsApi.createTag": {
              aggregate: "Tag",
              kind: "create",
              requestDelta: { customMapper: "UpperCaseTagMapper" }
            },
            "tagsApi.getTag": { aggregate: "Tag", kind: "read" }
          }
        },
        outbound: {
          persistence: { Tag: { table: "tags" } }
        }
      },
      contracts: {
        tagsApi: {
          openapi: "3.1.0",
          paths: {
            "/tags": {
              post: {
                operationId: "createTag",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["label"],
                        properties: { label: { type: "string" } }
                      }
                    }
                  }
                },
                responses: { "201": { description: "ok" } }
              }
            },
            "/tags/{id}": {
              get: {
                operationId: "getTag",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "ok" } }
              }
            }
          }
        }
      }
    });

    // Boot without registering 'UpperCaseTagMapper' -> Fail-fast boot error!
    assert.throws(
      () =>
        new SkeletonMachine(crudSkeleton, {
          store: new InMemoryStateStoreAdapter(),
          uow: new ImmediateUnitOfWorkAdapter(),
          effects: new RecordingEffectAdapter(),
          context: new DeterministicContextAdapter(),
          extensions: new MapExtensionAdapter()
        }),
      /missing extension 'UpperCaseTagMapper'/
    );

    const ext = new MapExtensionAdapter().registerMapper("UpperCaseTagMapper", (inObj) => ({
      label: String(inObj["label"] ?? "").toUpperCase()
    }));
    const machine = new SkeletonMachine(crudSkeleton, {
      store: new InMemoryStateStoreAdapter(),
      uow: new ImmediateUnitOfWorkAdapter(),
      effects: new RecordingEffectAdapter(),
      context: new DeterministicContextAdapter(),
      extensions: ext
    });

    const res = await machine.dispatch({
      bindingId: "tagsApi.createTag",
      payload: { label: "priority" }
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.state, "ACTIVE");
      assert.equal(res.data["label"], "PRIORITY");
    }
  });
});
