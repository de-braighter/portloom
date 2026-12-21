import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  BackendExternalOpenApiAdapter,
  DecisionEvaluationError,
  DeterministicContextAdapter,
  GenericSqliteJsonStoreAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  SkeletonCompileError,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  compileAndVerifyRuleLibrary,
  compileFromMemory,
  evaluateDecisionTable,
  generateMermaidDiagrams,
  generateSchemaDdl,
  parseFeelCellCondition,
  runUsmCli,
  type CompileErrorCode,
  type JsonObj
} from "../src/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const EXAMPLES_DIR = resolve(REPO_ROOT, "docs/usm-architecture/examples");

function expectCompileError(fn: () => unknown, code: CompileErrorCode): SkeletonCompileError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof SkeletonCompileError,
    `Expected SkeletonCompileError(${code}), got ${String(caught)}`
  );
  assert.equal(caught.code, code);
  return caught;
}

describe("Built-In DMN Business Rule Engine — Decision Tables, FEEL-lite, Static Proofs, Explain Trace & Multi-Branch Transitions", () => {
  describe("1. RuleLibrary Decision Tables (FIRST, UNIQUE, COLLECT, SUM) & Browser-Safety", () => {
    it("verifies zero node:* runtime imports in decision-engine.js and decision-table-compiler.js", () => {
      for (const rel of ["kernel/decision-engine.js", "linker/decision-table-compiler.js"]) {
        const js = readFileSync(resolve(import.meta.dirname, "../src", rel), "utf8");
        assert.equal(/(?:from|import)\s*\(?["']node:/.test(js), false);
      }
    });

    it("compiles and runs all embedded self-tests of governance-core.rules.yaml (FIRST + SUM + COLLECT) via compiler & CLI", async () => {
      const govPath = resolve(EXAMPLES_DIR, "governance-core.rules.yaml");
      const govDoc = parseYaml(readFileSync(govPath, "utf8")) as JsonObj;
      const lib = compileAndVerifyRuleLibrary(govDoc, "governance-core");

      assert.equal(Object.keys(lib.rules).length, 2);
      assert.deepEqual(Object.keys(lib.decisionTables).sort(), [
        "complianceAuditFlags",
        "orderApprovalRouting",
        "orderRiskScorecard"
      ]);

      const logs: string[] = [];
      const code = await runUsmCli(["check", govPath], {
        stdout: (m) => logs.push(m),
        stderr: (m) => logs.push(m)
      });
      assert.equal(code, 0);
      assert.ok(logs[0]?.includes("3 decision tables verified"));
    });

    it("enforces UNIQUE hit policy at runtime (single match succeeds, overlapping dual match returns 422 INVARIANT_VIOLATION)", async () => {
      const skel = compileFromMemory({
        contracts: {
          api: {
            openapi: "3.1.0",
            info: { title: "Pricing", version: "1.0.0" },
            paths: {
              "/quotes": {
                post: {
                  operationId: "createQuote",
                  requestBody: {
                    required: true,
                    content: {
                      "application/json": {
                        schema: {
                          type: "object",
                          required: ["vip", "volume"],
                          properties: { vip: { type: "boolean" }, volume: { type: "number" } }
                        }
                      }
                    }
                  },
                  responses: { "201": { description: "Created" } }
                }
              }
            }
          }
        },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "unique-pricing",
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Quote: {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string", readOnly: true },
                    status: { type: "string", readOnly: true },
                    vip: { type: "boolean" },
                    volume: { type: "number" },
                    discountPct: { type: "number" }
                  }
                },
                commands: { Create: { $fromOperation: "api.createQuote" } },
                stateMachine: {
                  initial: "QUOTED",
                  createCommand: { command: "Create" },
                  states: { QUOTED: { final: true } }
                }
              }
            }
          },
          rules: {
            decisionTables: {
              uniqueDiscount: {
                hitPolicy: "UNIQUE",
                defaultResult: 0,
                inputs: {
                  vip: { var: "entity.vip" },
                  volume: { var: "entity.volume" }
                },
                rows: [
                  { id: "VIP_TIER", when: { vip: true, volume: "< 5000" }, then: 10 },
                  // Intentionally overlaps with row 3 when vip=true AND volume >= 5000!
                  { id: "VIP_WHALE", when: { vip: true, volume: ">= 5000" }, then: 20 },
                  { id: "VOLUME_OVERLAP", when: { volume: ">= 10000" }, then: 15 }
                ]
              }
            },
            derivations: {
              "Quote.discountPct": { $useDecision: "uniqueDiscount" }
            }
          },
          inbound: {
            openapiBindings: { "api.createQuote": { aggregate: "Quote", kind: "create" } }
          },
          outbound: { persistence: { Quote: { table: "quotes" } } }
        }
      });

      const machine = new SkeletonMachine(skel, {
        store: new InMemoryStateStoreAdapter(),
        uow: new ImmediateUnitOfWorkAdapter(),
        effects: { emit: async () => ({}) },
        context: new DeterministicContextAdapter(),
        extensions: new MapExtensionAdapter()
      });

      // Disjoint match -> 10%
      const ok1 = await machine.dispatch({
        bindingId: "api.createQuote",
        payload: { vip: true, volume: 1200 }
      });
      assert.equal(ok1.ok && ok1.data["discountPct"], 10);

      // Default fallback (0 matches) -> 0%
      const okDefault = await machine.dispatch({
        bindingId: "api.createQuote",
        payload: { vip: false, volume: 300 }
      });
      assert.equal(okDefault.ok && okDefault.data["discountPct"], 0);

      // Ambiguous dual hit (vip=true AND volume=12000 matches VIP_WHALE & VOLUME_OVERLAP!) -> 422 INVARIANT_VIOLATION
      const conflict = await machine.dispatch({
        bindingId: "api.createQuote",
        payload: { vip: true, volume: 12000 }
      });
      assert.equal(conflict.ok, false);
      if (!conflict.ok) {
        assert.equal(conflict.code, "INVARIANT_VIOLATION");
        assert.equal(conflict.violations?.[0]?.errorKey, "decision.uniqueDiscount.ambiguousHit");
      }
    });

    it("chains SUM & COLLECT Decision Tables topologically inside derivations (totalAmount -> riskScore -> highRisk)", async () => {
      const govDoc = parseYaml(
        readFileSync(resolve(EXAMPLES_DIR, "governance-core.rules.yaml"), "utf8")
      ) as JsonObj;

      const skel = compileFromMemory({
        ruleLibraries: { gov: govDoc },
        contracts: {
          api: {
            openapi: "3.1.0",
            info: { title: "Risk Demo", version: "1.0.0" },
            paths: {
              "/deals": {
                post: {
                  operationId: "createDeal",
                  requestBody: {
                    required: true,
                    content: {
                      "application/json": {
                        schema: {
                          type: "object",
                          required: ["items", "deliveryType", "currency", "creditScore"],
                          properties: {
                            deliveryType: { type: "string" },
                            currency: { type: "string" },
                            creditScore: { type: "integer" },
                            items: {
                              type: "array",
                              items: {
                                type: "object",
                                properties: { qty: { type: "integer" }, price: { type: "number" } }
                              }
                            }
                          }
                        }
                      }
                    }
                  },
                  responses: { "201": { description: "Created" } }
                }
              }
            }
          }
        },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "deal-scoring",
          ruleLibraries: { gov: { source: "gov" } },
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Deal: {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string", readOnly: true },
                    status: { type: "string", readOnly: true },
                    deliveryType: { type: "string" },
                    currency: { type: "string" },
                    creditScore: { type: "integer" },
                    items: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: { qty: { type: "integer" }, price: { type: "number" } }
                      }
                    },
                    totalAmount: { type: "number", readOnly: true },
                    riskScore: { type: "number", readOnly: true },
                    auditFlags: { type: "array", readOnly: true, items: { type: "string" } },
                    requiresCfoSignoff: { type: "boolean", readOnly: true }
                  }
                },
                commands: { Create: { $fromOperation: "api.createDeal" } },
                stateMachine: {
                  initial: "OPEN",
                  createCommand: { command: "Create" },
                  states: { OPEN: { final: true } }
                }
              }
            }
          },
          rules: {
            // Intentionally declared in reverse order to prove topological sorting through $useDecision!
            derivations: {
              "Deal.requiresCfoSignoff": { ">=": [{ var: "Deal.riskScore" }, 60] },
              "Deal.riskScore": {
                $useDecision: "gov.orderRiskScorecard",
                with: {
                  orderAmount: { var: "entity.totalAmount" },
                  deliveryType: { var: "entity.deliveryType" },
                  currency: { var: "entity.currency" },
                  creditScore: { var: "entity.creditScore" }
                }
              },
              "Deal.auditFlags": {
                $useDecision: "gov.complianceAuditFlags",
                with: {
                  orderAmount: { var: "entity.totalAmount" },
                  currency: { var: "entity.currency" },
                  deliveryType: { var: "entity.deliveryType" }
                }
              },
              "Deal.totalAmount": { sumMap: [{ var: "entity.items" }, "*", "qty", "price"] }
            }
          },
          inbound: {
            openapiBindings: { "api.createDeal": { aggregate: "Deal", kind: "create" } }
          },
          outbound: { persistence: { Deal: { table: "deals" } } }
        }
      });

      const machine = new SkeletonMachine(skel, {
        store: new InMemoryStateStoreAdapter(),
        uow: new ImmediateUnitOfWorkAdapter(),
        effects: { emit: async () => ({}) },
        context: new DeterministicContextAdapter(),
        extensions: new MapExtensionAdapter()
      });

      const res = await machine.dispatch({
        bindingId: "api.createDeal",
        payload: {
          deliveryType: "EXPRESS",
          currency: "USD",
          creditScore: 590,
          items: [{ qty: 4, price: 5000 }] // totalAmount = 20'000
        }
      });
      assert.equal(res.ok, true);
      if (!res.ok) return;
      assert.equal(res.data["totalAmount"], 20000);
      assert.equal(res.data["riskScore"], 100); // 35 + 20 + 15 + 30
      assert.equal(res.data["requiresCfoSignoff"], true);
      assert.deepEqual(res.data["auditFlags"], [
        "AML_THRESHOLD_EXCEEDED",
        "FX_TREASURY_REPORTING",
        "SLA_PRIORITY_DISPATCH"
      ]);
    });
  });

  describe("2. Static Compiler Proofs for Decision Tables & Branch Exhaustiveness", () => {
    it("rejects incomplete FIRST/UNIQUE tables without catch-all '*' or defaultResult via INCOMPLETE_DECISION_TABLE", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: {
                aggregates: {
                  A: { schema: { type: "object", properties: { tier: { type: "string" }, out: { type: "string" } } } }
                }
              },
              rules: {
                decisionTables: {
                  incompleteTable: {
                    hitPolicy: "FIRST",
                    inputs: { tier: { var: "entity.tier" } },
                    rows: [{ id: "R1", when: { tier: "VIP" }, then: "GOLD" }]
                  }
                }
              }
            }
          }),
        "INCOMPLETE_DECISION_TABLE"
      );
    });

    it("rejects shadowed rows after catch-all in FIRST and duplicate conditions in UNIQUE via UNREACHABLE_DECISION_ROW", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: {
                aggregates: { A: { schema: { type: "object", properties: { x: { type: "number" } } } } }
              },
              rules: {
                decisionTables: {
                  shadowed: {
                    hitPolicy: "FIRST",
                    inputs: { x: { var: "entity.x" } },
                    rows: [
                      { id: "CATCH_ALL_TOO_EARLY", when: { x: "*" }, then: "A" },
                      { id: "DEAD_ROW", when: { x: "> 100" }, then: "B" }
                    ]
                  }
                }
              }
            }
          }),
        "UNREACHABLE_DECISION_ROW"
      );

      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: {
                aggregates: { A: { schema: { type: "object", properties: { x: { type: "number" } } } } }
              },
              rules: {
                decisionTables: {
                  dupUnique: {
                    hitPolicy: "UNIQUE",
                    defaultResult: "NONE",
                    inputs: { x: { var: "entity.x" } },
                    rows: [
                      { id: "R1", when: { x: "[10..50)" }, then: "A" },
                      { id: "R2", when: { x: "[10..50)" }, then: "B" }
                    ]
                  }
                }
              }
            }
          }),
        "UNREACHABLE_DECISION_ROW"
      );
    });

    it("rejects inverted FEEL intervals, type mismatches, duplicate row IDs, and failed expectMatchedRules self-tests", () => {
      // Inverted range [500..100]
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: {
                aggregates: { A: { schema: { type: "object", properties: { x: { type: "number" } } } } }
              },
              rules: {
                decisionTables: {
                  badRange: {
                    hitPolicy: "FIRST",
                    defaultResult: "OK",
                    inputs: { x: { var: "entity.x" } },
                    rows: [{ id: "R1", when: { x: "[500..100]" }, then: "NO" }]
                  }
                }
              }
            }
          }),
        "INVALID_DECISION_CELL"
      );

      // Numeric interval on string column -> OPERATOR_TYPE_MISMATCH
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: {
                aggregates: { A: { schema: { type: "object", properties: { code: { type: "string" } } } } }
              },
              rules: {
                decisionTables: {
                  badColType: {
                    hitPolicy: "FIRST",
                    defaultResult: "OK",
                    inputs: { code: { var: "entity.code" } },
                    rows: [{ id: "R1", when: { code: ">= 100" }, then: "NO" }]
                  }
                }
              }
            }
          }),
        "OPERATOR_TYPE_MISMATCH"
      );

      // Failing expectMatchedRules in RuleLibrary
      expectCompileError(
        () =>
          compileAndVerifyRuleLibrary({
            usmVersion: "1.0",
            kind: "RuleLibrary",
            library: "bad-trace-test",
            version: "1.0.0",
            decisionTables: {
              t1: {
                hitPolicy: "FIRST",
                inputs: { x: { type: "number" } },
                rows: [
                  { id: "R1", when: { x: "> 0" }, then: "POS" },
                  { id: "R2", when: { x: "*" }, then: "NON_POS" }
                ],
                tests: [
                  {
                    name: "wrong rule id expectation",
                    given: { x: 5 },
                    expect: "POS",
                    expectMatchedRules: ["R2"]
                  }
                ]
              }
            }
          }),
        "RULE_SELF_TEST_FAILED"
      );
    });

    it("proves 100% branch exhaustiveness between decide.table outcomes and decide.branches via DECISION_BRANCH_MISMATCH", () => {
      const govDoc = parseYaml(
        readFileSync(resolve(EXAMPLES_DIR, "governance-core.rules.yaml"), "utf8")
      ) as JsonObj;

      // gov.orderApprovalRouting can return AUTO_APPROVE, MANUAL_REVIEW, AUTO_REJECT.
      // Omitting MANUAL_REVIEW from branches MUST fail at compile time!
      expectCompileError(
        () =>
          compileFromMemory({
            ruleLibraries: { gov: govDoc },
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "missing-branch",
              ruleLibraries: { gov: { source: "gov" } },
              domain: {
                aggregates: {
                  Order: {
                    schema: {
                      type: "object",
                      properties: {
                        blocked: { type: "boolean" },
                        score: { type: "integer" },
                        amount: { type: "number" }
                      }
                    },
                    stateMachine: {
                      initial: "SUBMITTED",
                      states: {
                        SUBMITTED: {
                          on: {
                            EVALUATE: {
                              decide: {
                                $useDecision: "gov.orderApprovalRouting",
                                with: {
                                  customerBlocked: { var: "entity.blocked" },
                                  creditScore: { var: "entity.score" },
                                  orderAmount: { var: "entity.amount" }
                                },
                                branches: {
                                  AUTO_APPROVE: { target: "APPROVED" },
                                  AUTO_REJECT: { target: "REJECTED" }
                                  // MISSING MANUAL_REVIEW!
                                }
                              }
                            }
                          }
                        },
                        APPROVED: { final: true },
                        REJECTED: { final: true }
                      }
                    }
                  }
                }
              }
            }
          }),
        "DECISION_BRANCH_MISMATCH"
      );
    });
  });

  describe("3. End-to-End Multi-Branch Workflow: invokeOutbound -> DMN decide -> SLA Timer -> SQLite Audit Trace & Mermaid", () => {
    it("routes 3 orders across AUTO_APPROVE, MANUAL_REVIEW (arming 24h SLA timer), and AUTO_REJECT with full SQLite rule-ID audit trace", async () => {
      const govDoc = parseYaml(
        readFileSync(resolve(EXAMPLES_DIR, "governance-core.rules.yaml"), "utf8")
      ) as JsonObj;

      const contract: JsonObj = {
        openapi: "3.1.0",
        info: { title: "Automated Underwriting", version: "1.0.0" },
        paths: {
          "/orders": {
            post: {
              operationId: "submitOrder",
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["customerId", "orderAmount"],
                      properties: {
                        customerId: { type: "string" },
                        orderAmount: { type: "number" }
                      }
                    }
                  }
                }
              },
              responses: { "201": { description: "Submitted" } }
            }
          },
          "/orders/{id}/evaluate": {
            post: {
              operationId: "evaluateOrder",
              parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "Evaluated" } }
            }
          },
          "/orders/{id}/history": {
            get: {
              operationId: "getOrderHistory",
              parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "Audit timeline" } }
            }
          },
          "/credit-bureau/check": {
            post: {
              operationId: "checkCredit",
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { customerId: { type: "string" } } }
                  }
                }
              },
              responses: {
                "200": {
                  description: "Credit Bureau Response",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: {
                          customerBlocked: { type: "boolean" },
                          creditScore: { type: "integer" }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      };

      const skel = compileFromMemory({
        ruleLibraries: { gov: govDoc },
        contracts: { api: contract },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "underwriting-service",
          ruleLibraries: { gov: { source: "gov" } },
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Order: {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string", readOnly: true },
                    status: { type: "string", readOnly: true },
                    customerId: { type: "string" },
                    orderAmount: { type: "number" },
                    customerBlocked: { type: "boolean" },
                    creditScore: { type: "integer" },
                    decisionOutcome: { type: "string", readOnly: true },
                    appliedRules: { type: "array", readOnly: true, items: { type: "string" } }
                  }
                },
                commands: {
                  Submit: { $fromOperation: "api.submitOrder" }
                },
                stateMachine: {
                  stateField: "status",
                  initial: "SUBMITTED",
                  createCommand: { command: "Submit" },
                  states: {
                    SUBMITTED: {
                      on: {
                        EVALUATE: {
                          invokeOutbound: ["creditBureau"],
                          decide: {
                            $useDecision: "gov.orderApprovalRouting",
                            with: {
                              customerBlocked: { var: "entity.customerBlocked" },
                              creditScore: { var: "entity.creditScore" },
                              orderAmount: { var: "entity.orderAmount" }
                            },
                            traceField: "appliedRules",
                            outcomeField: "decisionOutcome",
                            branches: {
                              AUTO_APPROVE: {
                                target: "APPROVED",
                                emitEvent: "OrderApproved"
                              },
                              MANUAL_REVIEW: {
                                target: "UNDER_REVIEW",
                                emitEvent: "ReviewRequested"
                              },
                              AUTO_REJECT: {
                                target: "REJECTED",
                                emitEvent: "OrderRejected"
                              }
                            }
                          }
                        }
                      }
                    },
                    UNDER_REVIEW: {
                      timers: [{ id: "reviewSla24h", after: "PT24H", intent: "EXPIRE" }],
                      on: {
                        EXPIRE: { target: "EXPIRED" }
                      }
                    },
                    APPROVED: { final: true },
                    REJECTED: { final: true },
                    EXPIRED: { final: true }
                  }
                }
              }
            }
          },
          inbound: {
            openapiBindings: {
              "api.submitOrder": { aggregate: "Order", kind: "create" },
              "api.evaluateOrder": { aggregate: "Order", kind: "transition", transitionIntent: "EVALUATE" },
              "api.getOrderHistory": { aggregate: "Order", kind: "history" }
            }
          },
          outbound: {
            persistence: { Order: { table: "orders" } },
            externalPorts: { creditBureau: { operation: "api.checkCredit" } },
            outboxEvents: {
              OrderApproved: { topic: "order.approved" },
              ReviewRequested: { topic: "order.review.requested" },
              OrderRejected: { topic: "order.rejected" }
            }
          }
        }
      });

      // Verify Mermaid Statechart renders all 3 decision branches clearly!
      const diagrams = generateMermaidDiagrams(skel);
      const orderChart = diagrams.stateDiagrams["Order"] ?? "";
      assert.ok(orderChart.includes("SUBMITTED --> APPROVED : EVALUATE (decide:AUTO_APPROVE"));
      assert.ok(orderChart.includes("SUBMITTED --> UNDER_REVIEW : EVALUATE (decide:MANUAL_REVIEW"));
      assert.ok(orderChart.includes("SUBMITTED --> REJECTED : EVALUATE (decide:AUTO_REJECT"));

      const db = new DatabaseSync(":memory:");
      try {
        for (const ddl of generateSchemaDdl(skel)) db.exec(ddl);

        const bureauProfiles: Record<string, { customerBlocked: boolean; creditScore: number }> = {
          "cust-prime": { customerBlocked: false, creditScore: 790 },
          "cust-whale": { customerBlocked: false, creditScore: 820 },
          "cust-sanctioned": { customerBlocked: true, creditScore: 710 }
        };

        const extAdapter = new BackendExternalOpenApiAdapter(skel, {
          baseUrls: { api: "http://credit-bureau.internal" },
          fetchImpl: async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as JsonObj;
            const profile = bureauProfiles[String(req["customerId"])] ?? {
              customerBlocked: false,
              creditScore: 600
            };
            return new Response(JSON.stringify(profile), { status: 200 });
          }
        });

        const outbox = new TransactionalOutboxEffectAdapter(db);
        const effects = new SqliteBackendLifecycleEffectAdapter(db, outbox, extAdapter);
        const machine = new SkeletonMachine(skel, {
          store: new GenericSqliteJsonStoreAdapter(db, skel),
          uow: new SqliteUnitOfWorkAdapter(db),
          effects,
          context: new DeterministicContextAdapter(),
          extensions: new MapExtensionAdapter()
        });

        // Case 1: Prime customer, 3'200 CHF -> AUTO_APPROVE (R3_FAST_TRACK_AUTO_APPROVE), 0 SLA timers!
        const c1 = await machine.dispatch({
          bindingId: "api.submitOrder",
          payload: { customerId: "cust-prime", orderAmount: 3200 }
        });
        assert.equal(c1.ok, true);
        if (!c1.ok) return;
        const eval1 = await machine.dispatch({ bindingId: "api.evaluateOrder", targetId: c1.id });
        assert.equal(eval1.ok, true);
        if (!eval1.ok) return;
        assert.equal(eval1.state, "APPROVED");
        assert.equal(eval1.data["decisionOutcome"], "AUTO_APPROVE");
        assert.deepEqual(eval1.data["appliedRules"], ["R3_FAST_TRACK_AUTO_APPROVE"]);
        assert.deepEqual(eval1.decisionTrace?.matchedRuleIds, ["R3_FAST_TRACK_AUTO_APPROVE"]);
        assert.equal(effects.listTimers().length, 0);

        // Case 2: Prime customer, 45'000 CHF -> MANUAL_REVIEW -> UNDER_REVIEW + arms 24h SLA timer!
        const c2 = await machine.dispatch({
          bindingId: "api.submitOrder",
          payload: { customerId: "cust-whale", orderAmount: 45000 }
        });
        assert.equal(c2.ok, true);
        if (!c2.ok) return;
        const eval2 = await machine.dispatch({ bindingId: "api.evaluateOrder", targetId: c2.id });
        assert.equal(eval2.ok && eval2.state, "UNDER_REVIEW");
        assert.equal(effects.listTimers().length, 1);
        assert.equal(effects.listTimers()[0]?.aggregateId, c2.id);
        assert.equal(effects.listTimers()[0]?.timerId, "reviewSla24h");

        // Case 3: Blocked customer -> AUTO_REJECT (R1_BLOCKED_CUSTOMER) + verify persisted SQLite Audit Trace!
        const c3 = await machine.dispatch({
          bindingId: "api.submitOrder",
          payload: { customerId: "cust-sanctioned", orderAmount: 900 }
        });
        assert.equal(c3.ok, true);
        if (!c3.ok) return;
        const eval3 = await machine.dispatch({ bindingId: "api.evaluateOrder", targetId: c3.id });
        assert.equal(eval3.ok && eval3.state, "REJECTED");

        const hist3 = await machine.history({ bindingId: "api.getOrderHistory", targetId: c3.id });
        assert.equal(hist3.ok, true);
        if (!hist3.ok) return;
        assert.equal(hist3.entries.length, 2);
        assert.equal(hist3.entries[1]?.intent, "EVALUATE");
        assert.equal(hist3.entries[1]?.state, "REJECTED");
        assert.deepEqual(hist3.entries[1]?.decisionTrace, {
          tableId: "gov.orderApprovalRouting",
          hitPolicy: "FIRST",
          outcome: "AUTO_REJECT",
          matchedRuleIds: ["R1_BLOCKED_CUSTOMER"]
        });

        // Verify all 3 branch-specific outbox events were recorded atomically!
        const topics = outbox.readPendingOutbox().map((o) => o.eventName);
        assert.deepEqual(topics, ["OrderApproved", "ReviewRequested", "OrderRejected"]);
      } finally {
        db.close();
      }
    });

    it("covers all FEEL-lite scalar/negation/AST cell forms, FIRST defaultResult, and noMatchingRule errors", () => {
      // Exact numeric cell, != boolean, != number, raw JSONLogic AST cell, and all cell error branches
      assert.deepEqual(parseFeelCellCondition({ var: "n" }, "integer", 7, "loc").ast, {
        "===": [{ var: "n" }, 7]
      });
      assert.deepEqual(parseFeelCellCondition({ var: "b" }, "boolean", "!= false", "loc").ast, {
        "!==": [{ var: "b" }, false]
      });
      assert.deepEqual(parseFeelCellCondition({ var: "n" }, "number", "!= 0", "loc").ast, {
        "!==": [{ var: "n" }, 0]
      });
      assert.deepEqual(
        parseFeelCellCondition({ var: "x" }, "number", { ">": [{ var: "x" }, 1] }, "loc").ast,
        { ">": [{ var: "x" }, 1] }
      );

      expectCompileError(
        () => parseFeelCellCondition({ var: "s" }, "string", true, "loc"),
        "OPERATOR_TYPE_MISMATCH"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "s" }, "string", 42, "loc"),
        "OPERATOR_TYPE_MISMATCH"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "i" }, "integer", 3.14, "loc"),
        "INVALID_DECISION_CELL"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "s" }, "string", [], "loc"),
        "INVALID_DECISION_CELL"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "n" }, "number", ["wrong-str"], "loc"),
        "OPERATOR_TYPE_MISMATCH"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "b" }, "boolean", "!= maybe", "loc"),
        "INVALID_DECISION_CELL"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "n" }, "number", "!= notNum", "loc"),
        "INVALID_DECISION_CELL"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "n" }, "number", ">= notNum", "loc"),
        "INVALID_DECISION_CELL"
      );
      expectCompileError(
        () => parseFeelCellCondition({ var: "n" }, "number", "plain-str", "loc"),
        "OPERATOR_TYPE_MISMATCH"
      );

      // FIRST defaultResult + runtime noMatchingRule guard on synthetic table without defaultResult
      const traceDefault = evaluateDecisionTable(
        {
          id: "t-def",
          hitPolicy: "FIRST",
          rows: [{ id: "R1", conditionAst: false, resultAst: "HIT" }],
          hasDefaultResult: true,
          defaultResultAst: "FALLBACK"
        },
        {}
      );
      assert.equal(traceDefault.outcome, "FALLBACK");
      assert.deepEqual(traceDefault.matchedRuleIds, []);

      assert.throws(
        () =>
          evaluateDecisionTable(
            {
              id: "t-no-def",
              hitPolicy: "FIRST",
              rows: [{ id: "R1", conditionAst: false, resultAst: "HIT" }]
            },
            {}
          ),
        DecisionEvaluationError
      );
      assert.throws(
        () =>
          evaluateDecisionTable(
            {
              id: "t-u-no-def",
              hitPolicy: "UNIQUE",
              rows: [{ id: "R1", conditionAst: false, resultAst: "HIT" }]
            },
            {}
          ),
        DecisionEvaluationError
      );
    });

    it("covers decide.table (local module table), decide.expr, branch.computed, and remaining decide error codes", async () => {
      // Duplicate row ID, missing then, non-numeric SUM row, unsupported hitPolicy, empty inputs, empty rows
      for (const badTable of [
        { hitPolicy: "BAD_POLICY", inputs: { x: "entity.x" }, rows: [{ then: 1 }] },
        { hitPolicy: "FIRST", inputs: {}, rows: [{ then: 1 }] },
        { hitPolicy: "FIRST", inputs: { x: "entity.x" }, rows: [] },
        {
          hitPolicy: "FIRST",
          defaultResult: "OK",
          inputs: { x: "entity.x" },
          rows: [
            { id: "DUP", when: { x: 1 }, then: "A" },
            { id: "DUP", when: { x: 2 }, then: "B" }
          ]
        },
        {
          hitPolicy: "FIRST",
          defaultResult: "OK",
          inputs: { x: "entity.x" },
          rows: [{ id: "NO_THEN", when: { x: 1 } }]
        }
      ]) {
        expectCompileError(
          () =>
            compileFromMemory({
              moduleDoc: {
                usmVersion: "1.0",
                kind: "BackendModule",
                module: "m",
                domain: { aggregates: { A: { schema: { type: "object", properties: { x: { type: "number" } } } } } },
                rules: { decisionTables: { t: badTable } }
              }
            }),
          Array.isArray(badTable["rows"]) && (badTable["rows"] as unknown[]).length === 0
            ? "INCOMPLETE_DECISION_TABLE"
            : "INVALID_DECISION_CELL"
        );
      }

      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: { aggregates: { A: { schema: { type: "object", properties: { x: { type: "number" } } } } } },
              rules: {
                decisionTables: {
                  badSum: {
                    hitPolicy: "SUM",
                    inputs: { x: "entity.x" },
                    rows: [{ id: "R1", when: { x: 1 }, then: "NOT_A_NUMBER" }]
                  }
                }
              }
            }
          }),
        "OPERATOR_TYPE_MISMATCH"
      );

      // Local decide.table + decide.expr + branch.computed execution
      const skel = compileFromMemory({
        contracts: {
          api: {
            openapi: "3.1.0",
            info: { title: "Local Decide", version: "1.0.0" },
            paths: {
              "/items": {
                post: {
                  operationId: "createItem",
                  requestBody: {
                    required: true,
                    content: {
                      "application/json": {
                        schema: { type: "object", properties: { score: { type: "number" } } }
                      }
                    }
                  },
                  responses: { "201": { description: "Created" } }
                }
              },
              "/items/{id}/route": {
                post: {
                  operationId: "routeItem",
                  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                  responses: { "200": { description: "OK" } }
                }
              }
            }
          }
        },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "local-decide",
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Item: {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    status: { type: "string" },
                    score: { type: "number" },
                    badge: { type: "string" }
                  }
                },
                commands: { Create: { $fromOperation: "api.createItem" } },
                stateMachine: {
                  initial: "NEW",
                  createCommand: {
                    command: "Create",
                    decide: {
                      table: "localTierTable",
                      branches: {
                        FAST: { target: "APPROVED", computed: { badge: "GOLD_FAST" } },
                        SLOW: { target: "NEW", computed: { badge: "PENDING_CHECK" } }
                      }
                    }
                  },
                  states: {
                    NEW: {
                      on: {
                        ROUTE_EXPR: {
                          decide: {
                            expr: { if: [{ ">=": [{ var: "entity.score" }, 50] }, "PASS", "UNMAPPED"] },
                            branches: {
                              PASS: { target: "APPROVED", computed: { badge: "EXPR_PASSED" } }
                            }
                          }
                        }
                      }
                    },
                    APPROVED: { final: true }
                  }
                }
              }
            }
          },
          rules: {
            decisionTables: {
              localTierTable: {
                hitPolicy: "FIRST",
                defaultResult: "SLOW",
                inputs: { score: { expr: { var: "entity.score" }, type: "number" } },
                rows: [{ id: "R_FAST", when: { score: ">= 90" }, then: "FAST" }]
              }
            }
          },
          inbound: {
            openapiBindings: {
              "api.createItem": { aggregate: "Item", kind: "create" },
              "api.routeItem": { aggregate: "Item", kind: "transition", transitionIntent: "ROUTE_EXPR" }
            }
          },
          outbound: { persistence: { Item: { table: "items" } } }
        }
      });

      const machine = new SkeletonMachine(skel, {
        store: new InMemoryStateStoreAdapter(),
        uow: new ImmediateUnitOfWorkAdapter(),
        effects: { emit: async () => ({}) },
        context: new DeterministicContextAdapter(),
        extensions: new MapExtensionAdapter()
      });

      const fast = await machine.dispatch({ bindingId: "api.createItem", payload: { score: 95 } });
      assert.equal(fast.ok && fast.state, "APPROVED");
      assert.equal(fast.ok && fast.data["badge"], "GOLD_FAST");

      const slow = await machine.dispatch({ bindingId: "api.createItem", payload: { score: 20 } });
      assert.equal(slow.ok && slow.state, "NEW");
      if (!slow.ok) return;

      // Dynamic expr returning "UNMAPPED" without a matching branch -> STATE_CONFLICT
      const unmapped = await machine.dispatch({ bindingId: "api.routeItem", targetId: slow.id });
      assert.equal(!unmapped.ok && unmapped.code, "STATE_CONFLICT");
    });
  });
});
