import assert from "node:assert/strict";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  DeterministicContextAdapter,
  GenericSqliteJsonStoreAdapter,
  MapExtensionAdapter,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  UsmEventAndTimerOrchestrator,
  compileFromMemory,
  generateSchemaDdl,
  runUsmCli,
  type PrincipalContext
} from "../src/index.js";

const EXAMPLES_DIR = resolve(import.meta.dirname, "../../..", "docs/usm-architecture/examples");

describe("Enterprise Blocks: SLA Timers, Multi-Module Sagas, RBAC Field Masking, Audit Timeline & USM CLI", () => {
  it("orchestrates 24h SLA timer escalation & cancellation, cross-module Billing compensation Saga, RBAC field masking, and sanitized audit history", async () => {
    // Module A: Order Lifecycle with 24h SLA timer, PII readPolicies, and audit history endpoint
    const orderSkeleton = compileFromMemory({
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "order-sla-module",
        contracts: { ordersApi: { openapi: "orders" } },
        domain: {
          aggregates: {
            Order: {
              schema: {
                type: "object",
                required: ["amount", "customerTaxId"],
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  amount: { type: "number" },
                  customerTaxId: { type: "string" },
                  internalNotes: { type: "string" },
                  secretCostMargin: { type: "number" }
                }
              },
              commands: {
                CreateOrder: { $fromOperation: "ordersApi.createOrder" }
              },
              stateMachine: {
                stateField: "status",
                initial: "SUBMITTED",
                createCommand: {
                  command: "CreateOrder",
                  computed: { secretCostMargin: 0.42 },
                  emitEvent: "OrderSubmitted"
                },
                states: {
                  SUBMITTED: {
                    timers: [
                      { id: "approvalSla", after: "PT24H", intent: "ESCALATE" }
                    ],
                    on: {
                      REJECT: {
                        target: "REJECTED",
                        emitEvent: "OrderRejected"
                      },
                      ESCALATE: {
                        target: "ESCALATED",
                        emitEvent: "OrderEscalated"
                      }
                    }
                  },
                  ESCALATED: { final: false },
                  REJECTED: { final: true }
                }
              }
            }
          }
        },
        rules: {
          readPolicies: {
            "Order.customerTaxId": {
              visibleWhen: { in: ["AUDITOR", { var: "principal.roles" }] },
              mask: "***-**-REDACTED"
            },
            "Order.internalNotes": {
              visibleWhen: { in: ["AUDITOR", { var: "principal.roles" }] }
              // No mask -> completely omitted for non-auditors!
            }
          }
        },
        inbound: {
          openapiBindings: {
            "ordersApi.createOrder": {
              aggregate: "Order",
              kind: "create",
              responseDelta: { exclude: ["secretCostMargin"] }
            },
            "ordersApi.getOrder": {
              aggregate: "Order",
              kind: "read",
              responseDelta: { exclude: ["secretCostMargin"] }
            },
            "ordersApi.rejectOrder": {
              aggregate: "Order",
              kind: "transition",
              transitionIntent: "REJECT",
              responseDelta: { exclude: ["secretCostMargin"] }
            },
            "ordersApi.getOrderHistory": {
              aggregate: "Order",
              kind: "history",
              responseDelta: { exclude: ["secretCostMargin"] }
            }
          }
        },
        outbound: {
          persistence: {
            Order: { table: "sla_orders", auditTrail: true }
          },
          outboxEvents: {
            OrderSubmitted: { topic: "orders.v1", delta: { exclude: ["secretCostMargin"] } },
            OrderRejected: { topic: "orders.v1", delta: { exclude: ["secretCostMargin"] } },
            OrderEscalated: { topic: "orders.v1", delta: { exclude: ["secretCostMargin"] } }
          }
        }
      },
      contracts: {
        ordersApi: {
          openapi: "3.1.0",
          paths: {
            "/orders": {
              post: {
                operationId: "createOrder",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["amount", "customerTaxId"],
                        properties: {
                          amount: { type: "number" },
                          customerTaxId: { type: "string" },
                          internalNotes: { type: "string" }
                        }
                      }
                    }
                  }
                },
                responses: { "201": { description: "ok" } }
              }
            },
            "/orders/{id}": {
              get: {
                operationId: "getOrder",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "ok" } }
              }
            },
            "/orders/{id}/reject": {
              post: {
                operationId: "rejectOrder",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "ok" } }
              }
            },
            "/orders/{id}/history": {
              get: {
                operationId: "getOrderHistory",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "ok" } }
              }
            }
          }
        }
      }
    });

    // Module B: Billing Hold Saga reacting asynchronously to OrderSubmitted & OrderRejected
    const billingSkeleton = compileFromMemory({
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "billing-saga-module",
        contracts: { billingApi: { openapi: "billing" } },
        domain: {
          aggregates: {
            BillingHold: {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  status: { type: "string", readOnly: true },
                  reservedAmount: { type: "number" }
                }
              },
              commands: {
                ReserveHold: {
                  schema: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      reservedAmount: { type: "number" }
                    }
                  }
                }
              },
              stateMachine: {
                stateField: "status",
                initial: "HELD",
                createCommand: { command: "ReserveHold" },
                states: {
                  HELD: {
                    on: {
                      COMPENSATE_RELEASE: { target: "RELEASED" }
                    }
                  },
                  RELEASED: { final: true }
                }
              }
            }
          }
        },
        inbound: {
          openapiBindings: {
            "billingApi.getHold": { aggregate: "BillingHold", kind: "read" }
          },
          eventBindings: {
            OrderSubmitted: {
              aggregate: "BillingHold",
              kind: "create",
              requestDelta: {
                rename: {
                  "entity.id": "id",
                  "entity.amount": "reservedAmount"
                }
              }
            },
            OrderRejected: {
              aggregate: "BillingHold",
              kind: "transition",
              transitionIntent: "COMPENSATE_RELEASE",
              targetIdFrom: "entity.id"
            }
          }
        },
        outbound: {
          persistence: {
            BillingHold: {
              table: "billing_holds",
              idStrategy: "assigned"
            }
          }
        }
      },
      contracts: {
        billingApi: {
          openapi: "3.1.0",
          paths: {
            "/holds/{id}": {
              get: {
                operationId: "getHold",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "ok" } }
              }
            }
          }
        }
      }
    });

    const db = new DatabaseSync(":memory:");
    for (const ddl of generateSchemaDdl(orderSkeleton)) db.exec(ddl);
    for (const ddl of generateSchemaDdl(billingSkeleton)) db.exec(ddl);

    const uow = new SqliteUnitOfWorkAdapter(db);
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const lifecycleEffects = new SqliteBackendLifecycleEffectAdapter(db, outbox);

    const orderCtx = new DeterministicContextAdapter({
      now: "2026-12-21T08:00:00.000Z",
      principal: { subject: "clara", roles: ["ORDER_CREATOR"], claims: {} }
    });
    const billingCtx = new DeterministicContextAdapter({
      now: "2026-12-21T08:00:00.000Z",
      principal: { subject: "system", roles: [], claims: {} }
    });

    const orderMachine = new SkeletonMachine(orderSkeleton, {
      store: new GenericSqliteJsonStoreAdapter(db, orderSkeleton),
      uow,
      effects: lifecycleEffects,
      context: orderCtx,
      extensions: new MapExtensionAdapter()
    });
    const billingMachine = new SkeletonMachine(billingSkeleton, {
      store: new GenericSqliteJsonStoreAdapter(db, billingSkeleton),
      uow,
      effects: lifecycleEffects,
      context: billingCtx,
      extensions: new MapExtensionAdapter()
    });

    const runWithCtx = async <T>(
      ctx: DeterministicContextAdapter,
      p: PrincipalContext,
      fn: () => Promise<T>
    ): Promise<T> => {
      const prev = ctx.principal();
      ctx.setPrincipal(p);
      try {
        return await fn();
      } finally {
        ctx.setPrincipal(prev);
      }
    };

    const orchestrator = new UsmEventAndTimerOrchestrator(db)
      .registerModule({
        machine: orderMachine,
        runAsSystemPrincipal: (p, fn) => runWithCtx(orderCtx, p, fn)
      })
      .registerModule({
        machine: billingMachine,
        runAsSystemPrincipal: (p, fn) => runWithCtx(billingCtx, p, fn)
      });

    // --- Scenario A: Order #1 is rejected after 2h -> SLA timer cancelled + BillingHold compensated to RELEASED ---
    const ord1 = await orderMachine.dispatch({
      bindingId: "ordersApi.createOrder",
      payload: {
        amount: 4800,
        customerTaxId: "CHE-123.456.789",
        internalNotes: "VIP-Rahmenvertrag"
      }
    });
    assert.equal(ord1.ok, true);
    if (!ord1.ok) return;

    // Non-auditor sees masked customerTaxId and omitted internalNotes immediately:
    assert.equal(ord1.data["customerTaxId"], "***-**-REDACTED");
    assert.equal(Object.hasOwn(ord1.data, "internalNotes"), false);
    assert.equal(Object.hasOwn(ord1.data, "secretCostMargin"), false);

    // SLA timer armed for +24h (2026-12-22T08:00:00.000Z)
    assert.equal(lifecycleEffects.listTimers().length, 1);
    assert.equal(lifecycleEffects.listTimers()[0]!.dueAt, "2026-12-22T08:00:00.000Z");

    // Relay OrderSubmitted -> creates BillingHold in HELD state!
    await orchestrator.relayOutboxEvents("2026-12-21T08:00:05.000Z");
    const holdHeld = await billingMachine.read({
      bindingId: "billingApi.getHold",
      targetId: ord1.id
    });
    assert.equal(holdHeld.ok, true);
    if (holdHeld.ok) {
      assert.equal(holdHeld.data["status"], "HELD");
      assert.equal(holdHeld.data["reservedAmount"], 4800);
    }

    // 2 hours later: Reject Order #1 -> atomically cancels SLA timer and emits OrderRejected
    orderCtx.setNow("2026-12-21T10:00:00.000Z");
    const rej1 = await orderMachine.dispatch({
      bindingId: "ordersApi.rejectOrder",
      targetId: ord1.id
    });
    assert.equal(rej1.ok, true);
    assert.notEqual(lifecycleEffects.listTimers()[0]!.cancelledAt, null);

    // Relay OrderRejected -> automatically compensates BillingHold to RELEASED!
    await orchestrator.relayOutboxEvents("2026-12-21T10:00:02.000Z");
    const holdReleased = await billingMachine.read({
      bindingId: "billingApi.getHold",
      targetId: ord1.id
    });
    assert.equal(holdReleased.ok, true);
    if (holdReleased.ok) assert.equal(holdReleased.data["status"], "RELEASED");

    // Verify sanitized Audit Timeline for Non-Auditor vs Auditor:
    const histForCreator = await orderMachine.history({
      bindingId: "ordersApi.getOrderHistory",
      targetId: ord1.id
    });
    assert.equal(histForCreator.ok, true);
    if (histForCreator.ok) {
      assert.equal(histForCreator.entries.length, 2);
      assert.equal(histForCreator.entries[0]!.diff["customerTaxId"], "***-**-REDACTED");
      assert.equal(Object.hasOwn(histForCreator.entries[0]!.diff, "internalNotes"), false);
      assert.equal(Object.hasOwn(histForCreator.entries[0]!.diff, "secretCostMargin"), false);
    }

    orderCtx.setPrincipal({ subject: "eve-auditor", roles: ["AUDITOR"], claims: {} });
    const histForAuditor = await orderMachine.history({
      bindingId: "ordersApi.getOrderHistory",
      targetId: ord1.id
    });
    assert.equal(histForAuditor.ok, true);
    if (histForAuditor.ok) {
      assert.equal(histForAuditor.entries[0]!.diff["customerTaxId"], "CHE-123.456.789");
      assert.equal(histForAuditor.entries[0]!.diff["internalNotes"], "VIP-Rahmenvertrag");
      // secretCostMargin is STILL excluded by responseDelta whitelist even for auditors!
      assert.equal(Object.hasOwn(histForAuditor.entries[0]!.diff, "secretCostMargin"), false);
    }

    // --- Scenario B: Order #2 sits unanswered for 24h -> SLA timer fires ESCALATE automatically! ---
    orderCtx.setPrincipal({ subject: "clara", roles: ["ORDER_CREATOR"], claims: {} });
    orderCtx.setNow("2026-12-21T09:00:00.000Z");
    const ord2 = await orderMachine.dispatch({
      bindingId: "ordersApi.createOrder",
      payload: { amount: 1200, customerTaxId: "CHE-999.888.777" }
    });
    assert.equal(ord2.ok, true);
    if (!ord2.ok) return;

    // +12h: not yet due -> 0 timers fired
    assert.equal(await orchestrator.processDueTimers("2026-12-21T21:00:00.000Z"), 0);

    // +24h 1s: SLA breached -> timer fires ESCALATE automatically!
    orderCtx.setNow("2026-12-22T09:00:01.000Z");
    assert.equal(await orchestrator.processDueTimers("2026-12-22T09:00:01.000Z"), 1);

    const ord2AfterSla = await orderMachine.read({
      bindingId: "ordersApi.getOrder",
      targetId: ord2.id
    });
    assert.equal(ord2AfterSla.ok, true);
    if (ord2AfterSla.ok) assert.equal(ord2AfterSla.data["status"], "ESCALATED");

    const ord2History = await orderMachine.history({
      bindingId: "ordersApi.getOrderHistory",
      targetId: ord2.id
    });
    assert.equal(ord2History.ok, true);
    if (ord2History.ok) {
      assert.equal(ord2History.entries[1]!.intent, "ESCALATE");
      assert.equal(ord2History.entries[1]!.principalSubject, "system:timer:approvalSla");
    }

    db.close();
  });

  it("executes USM CLI commands: check, diagram (Mermaid generation), and verify", async () => {
    const outLines: string[] = [];
    const errLines: string[] = [];
    const io = {
      stdout: (m: string) => outLines.push(m),
      stderr: (m: string) => errLines.push(m)
    };

    // 1. usm check on all 4 reference YAMLs
    const checkCode = await runUsmCli(
      [
        "check",
        resolve(EXAMPLES_DIR, "governance-core.rules.yaml"),
        resolve(EXAMPLES_DIR, "customer.backend.yaml"),
        resolve(EXAMPLES_DIR, "order.backend.yaml"),
        resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml")
      ],
      io
    );
    assert.equal(checkCode, 0, errLines.join("\n"));
    assert.equal(outLines.length, 4);

    // 2. usm diagram on order-cockpit.frontend.yaml
    outLines.length = 0;
    const diagCode = await runUsmCli(
      ["diagram", resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml")],
      io
    );
    assert.equal(diagCode, 0);
    assert.match(outLines[0]!, /flowchart LR/);
    assert.match(outLines[0]!, /stateDiagram-v2/);
    assert.match(outLines[0]!, /creating_stepBasics --> creating_stepReview : NEXT/);

    // 3. usm verify on orders.e2e.usm.yaml
    outLines.length = 0;
    const verifyCode = await runUsmCli(
      [
        "verify",
        resolve(EXAMPLES_DIR, "orders.e2e.usm.yaml"),
        "--backend",
        resolve(EXAMPLES_DIR, "customer.backend.yaml"),
        "--backend",
        resolve(EXAMPLES_DIR, "order.backend.yaml"),
        "--frontend",
        resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml")
      ],
      io
    );
    assert.equal(verifyCode, 0, errLines.join("\n"));
    assert.match(outLines[0]!, /PASS \[VerificationSuite\] orders-fullstack-witness/);
  });
});
