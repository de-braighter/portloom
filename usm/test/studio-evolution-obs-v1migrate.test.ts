import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  BackendExternalOpenApiAdapter,
  CompositeBackendEffectAdapter,
  GenericOpenApiHttpAdapter,
  GenericSqliteJsonStoreAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  SkeletonMachine,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  UsmObservabilityHub,
  compileFromMemory,
  createAngularSignalUsmBridge,
  createReactUsmBridge,
  createServerlessStudioRuntime,
  diffApplicationSkeletons,
  executeDeclarativeMigration,
  generateSchemaDdl,
  migratePortloomV1,
  runUsmCli,
  startUsmWorkbenchServer,
  type AngularSignalRuntimeLike,
  type JsonObj,
  type ReactRuntimeLike,
  type WritableSignalLike
} from "../src/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const EXAMPLES_DIR = resolve(REPO_ROOT, "docs/usm-architecture/examples");

describe("Milestone 2: Serverless Live Studio, Day-2 Schema/State Evolution, W3C Observability & Portloom v1 Converter", () => {
  it("1) runs Browser-Safe Linker & Serverless Studio full-stack in RAM (zero node:* imports, zero TCP sockets) + serves /studio", async () => {
    // Static & emitted ES-module fitness assertion: entire browser runtime tree MUST NOT import node:*
    for (const relPath of [
      "linker/browser-compiler.ts",
      "linker/backend-compiler.ts",
      "linker/frontend-compiler.ts",
      "linker/rule-library.ts",
      "linker/rule-inliner.ts",
      "linker/schema-folder.ts",
      "linker/diagram-generator.ts",
      "studio/in-browser-runtime.ts",
      "adapters/frontend/framework-bridges.ts",
      "adapters/frontend/mcp-agent-adapter.ts"
    ]) {
      const emittedJs = readFileSync(
        resolve(import.meta.dirname, "../src", relPath.replace(/\.ts$/, ".js")),
        "utf8"
      );
      assert.equal(
        /(?:from|import)\s*\(?["']node:/.test(emittedJs),
        false,
        `Browser-safe emitted ES module '${relPath}' must contain zero node:* runtime imports`
      );
    }

    const ordersOpenApi = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "orders.openapi.yaml"), "utf8")) as JsonObj;
    const customersOpenApi = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "customers.openapi.yaml"), "utf8")) as JsonObj;
    const govRules = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "governance-core.rules.yaml"), "utf8")) as JsonObj;
    const customerBackend = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "customer.backend.yaml"), "utf8")) as JsonObj;
    const orderBackend = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "order.backend.yaml"), "utf8")) as JsonObj;
    const cockpitFrontend = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"), "utf8")) as JsonObj;

    const studio = createServerlessStudioRuntime({
      contracts: {
        ordersApi: ordersOpenApi,
        customersApi: customersOpenApi
      },
      ruleLibraries: {
        gov: govRules
      },
      backendModules: [customerBackend, orderBackend],
      frontendModule: cockpitFrontend
    });

    try {
      assert.ok(studio.diagrams.frontend.stateDiagrams["__ui__"]?.includes("stateDiagram-v2"));
      assert.equal(studio.diagrams.backends.length, 2);

      // Seed a customer through loopbackFetch without opening any network port
      const custRes = await studio.loopbackFetch("http://usm.studio.local/api/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Baloise Asset Management" })
      });
      assert.equal(custRes.status, 201);
      const createdCustomer = (await custRes.json()) as JsonObj;
      const customerId = String(createdCustomer["id"]);

      // Drive the entire UI -> Loopback -> Backend roundtrip via MCP Agent tools
      await studio.router.navigate("/orders");
      assert.equal(studio.frontendStore.getSnapshot().state, "browsing");

      await studio.mcpAgent.handleJsonRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "usm_trigger_intent", arguments: { intent: "START_CREATE" } }
      });
      assert.equal(studio.frontendStore.getSnapshot().state, "creating.stepBasics");

      await studio.mcpAgent.handleJsonRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "usm_patch_fields",
          arguments: {
            model: "CreateOrderDraft",
            fields: {
              customerId,
              deliveryType: "STANDARD",
              currency: "CHF",
              items: [{ sku: "STUDIO-NODE-1", quantity: 2, unitPrice: 600 }]
            }
          }
        }
      });

      await studio.mcpAgent.handleJsonRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "usm_trigger_intent", arguments: { intent: "NEXT" } }
      });
      assert.equal(studio.frontendStore.getSnapshot().state, "creating.stepReview");

      await studio.mcpAgent.handleJsonRpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "usm_trigger_intent", arguments: { intent: "SUBMIT_ORDER" } }
      });
      assert.equal(studio.frontendStore.getSnapshot().state, "browsing");

      // Verify order persisted in in-memory backend and emitted outbox event
      const ordersPage = (await (
        await studio.loopbackFetch("http://usm.studio.local/api/orders")
      ).json()) as JsonObj;
      const rows = ordersPage["data"] as readonly JsonObj[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!["totalAmount"], 1200);
      assert.equal(studio.backendEffects.recorded.some((e) => e.portId === "outbox.OrderSubmitted"), true);
    } finally {
      studio.dispose();
    }

    // Verify Workbench HTTP server serves /studio and /__usm/studio-bundle.json
    const wb = await startUsmWorkbenchServer({
      backendFiles: [
        resolve(EXAMPLES_DIR, "customer.backend.yaml"),
        resolve(EXAMPLES_DIR, "order.backend.yaml")
      ],
      frontendFile: resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"),
      port: 0
    });
    try {
      const studioHtmlRes = await fetch(`${wb.baseUrl}/studio`);
      assert.equal(studioHtmlRes.status, 200);
      const html = await studioHtmlRes.text();
      assert.ok(html.includes("createServerlessStudioRuntime"));

      const bundleRes = await fetch(`${wb.baseUrl}/__usm/studio-bundle.json`);
      assert.equal(bundleRes.status, 200);
      const bundle = (await bundleRes.json()) as JsonObj;
      assert.ok(bundle["frontendModule"]);
      assert.equal((bundle["backendModules"] as readonly unknown[]).length, 2);
    } finally {
      await wb.close();
    }
  });

  it("2) classifies Day-2 Schema & State diffs (SQL ALTER DDL) and upcasts live records with JSONLogic state-splitting", async () => {
    const baseContract: JsonObj = {
      openapi: "3.1.0",
      info: { title: "Orders Evolution", version: "1.0.0" },
      paths: {
        "/orders": {
          post: {
            operationId: "createOrder",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["amount"],
                    properties: { amount: { type: "number" }, note: { type: "string" } }
                  }
                }
              }
            },
            responses: { "201": { description: "Created" } }
          }
        }
      }
    };

    const v1Skeleton = compileFromMemory({
      contracts: { api: baseContract },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "orders-evo",
        contracts: { api: { openapi: "api" } },
        domain: {
          aggregates: {
            Order: {
              schema: {
                type: "object",
                required: ["amount"],
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  amount: { type: "number" },
                  note: { type: "string" }
                }
              },
              commands: { Create: { $fromOperation: "api.createOrder" } },
              stateMachine: {
                stateField: "status",
                initial: "UNDER_REVIEW",
                createCommand: { command: "Create" },
                states: {
                  UNDER_REVIEW: { on: { APPROVE: { target: "APPROVED" } } },
                  APPROVED: { final: true }
                }
              }
            }
          }
        },
        inbound: { openapiBindings: { "api.createOrder": { aggregate: "Order", kind: "create" } } },
        outbound: { persistence: { Order: { table: "orders" } } }
      }
    });

    // v2 adds optional 'priority' column with default 'NORMAL', renames 'note' -> 'comment',
    // and splits 'UNDER_REVIEW' into 'TIER1_REVIEW' (< 10'000) and 'EXEC_REVIEW' (>= 10'000)!
    const v2Skeleton = compileFromMemory({
      contracts: { api: baseContract },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "orders-evo",
        contracts: { api: { openapi: "api" } },
        domain: {
          aggregates: {
            Order: {
              schema: {
                type: "object",
                required: ["amount"],
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  amount: { type: "number" },
                  comment: { type: "string" },
                  priority: { type: "string", default: "NORMAL" }
                }
              },
              commands: { Create: { $fromOperation: "api.createOrder" } },
              stateMachine: {
                stateField: "status",
                initial: "TIER1_REVIEW",
                createCommand: { command: "Create" },
                states: {
                  TIER1_REVIEW: {
                    on: {
                      ESCALATE: { target: "EXEC_REVIEW" },
                      APPROVE: { target: "APPROVED" }
                    }
                  },
                  EXEC_REVIEW: { on: { APPROVE: { target: "APPROVED" } } },
                  APPROVED: { final: true }
                }
              }
            }
          }
        },
        inbound: { openapiBindings: { "api.createOrder": { aggregate: "Order", kind: "create" } } },
        outbound: { persistence: { Order: { table: "orders" } } }
      }
    });

    const diff = diffApplicationSkeletons(v1Skeleton, v2Skeleton);
    assert.equal(diff.isBreaking, true);
    assert.deepEqual(diff.requiresStateMigrationFor, ["Order.UNDER_REVIEW"]);
    assert.ok(diff.issues.some((i) => i.code === "COLUMN_ADDED" && i.target === "orders.priority" && i.severity === "ADDITIVE"));
    assert.ok(diff.issues.some((i) => i.code === "COLUMN_REMOVED" && i.target === "orders.note" && i.severity === "BREAKING"));
    assert.ok(diff.issues.some((i) => i.code === "STATE_REMOVED" && i.target === "Order.UNDER_REVIEW"));
    assert.ok(
      diff.postgresAlterDdl.some((sql) =>
        sql.includes(`ALTER TABLE "public"."orders" ADD COLUMN IF NOT EXISTS "priority" TEXT DEFAULT 'NORMAL';`)
      )
    );
    assert.ok(
      diff.sqliteAlterDdl.some((sql) =>
        sql.includes(`ALTER TABLE "orders" ADD COLUMN "priority" TEXT DEFAULT 'NORMAL';`)
      )
    );

    // Seed 2 live v1 records in UNDER_REVIEW (one small 500 CHF, one executive 25'000 CHF)
    const store = new InMemoryStateStoreAdapter();
    const uow = new ImmediateUnitOfWorkAdapter();
    await store.save(
      "Order",
      "ord-small",
      null,
      {
        id: "ord-small",
        status: "UNDER_REVIEW",
        amount: 500,
        note: "Standard hardware"
      },
      {}
    );
    await store.save(
      "Order",
      "ord-exec",
      null,
      {
        id: "ord-exec",
        status: "UNDER_REVIEW",
        amount: 25000,
        note: "Core datacenter switch"
      },
      {}
    );

    const migReport = await executeDeclarativeMigration({
      v2Skeleton,
      store,
      uow,
      timestamp: "2026-12-21T12:00:00.000Z",
      plan: {
        modelId: "Order",
        rawFieldDelta: {
          rename: { note: "comment" }
        },
        computedUpcasts: {
          priority: {
            if: [{ ">=": [{ var: "entity.amount" }, 10000] }, "HIGH", "NORMAL"]
          }
        },
        stateRemap: {
          UNDER_REVIEW: {
            if: [{ ">=": [{ var: "entity.amount" }, 10000] }, "EXEC_REVIEW", "TIER1_REVIEW"]
          }
        }
      }
    });

    assert.equal(migReport.scannedCount, 2);
    assert.equal(migReport.migratedCount, 2);

    const smallV2 = await store.load("Order", "ord-small");
    assert.equal(smallV2?.version, 2);
    assert.equal(smallV2?.data["status"], "TIER1_REVIEW");
    assert.equal(smallV2?.data["comment"], "Standard hardware");
    assert.equal(smallV2?.data["priority"], "NORMAL");
    assert.equal(smallV2?.data["note"], undefined);

    const execV2 = await store.load("Order", "ord-exec");
    assert.equal(execV2?.version, 2);
    assert.equal(execV2?.data["status"], "EXEC_REVIEW");
    assert.equal(execV2?.data["comment"], "Core datacenter switch");
    assert.equal(execV2?.data["priority"], "HIGH");

    const historyExec = await store.loadHistory("Order", "ord-exec");
    assert.equal(historyExec.at(-1)?.intent, "MIGRATE_V2");
    assert.equal(historyExec.at(-1)?.state, "EXEC_REVIEW");
  });

  it("3) propagates W3C traceparent end-to-end (HTTP -> Machine -> Upstream OpenAPI), exports Prometheus RED metrics, and serves /healthz + /readyz", async () => {
    const contractDoc: JsonObj = {
      openapi: "3.1.0",
      info: { title: "Traced Service", version: "1.0.0" },
      paths: {
        "/payments": {
          post: {
            operationId: "createPayment",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["amount"],
                    properties: { amount: { type: "number" } }
                  }
                }
              }
            },
            responses: {
              "201": {
                description: "Created",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        id: { type: "string" },
                        status: { type: "string" },
                        amount: { type: "number" },
                        riskScore: { type: "number" }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        "/scoring/evaluate": {
          post: {
            operationId: "evaluateRisk",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { amount: { type: "number" } }
                  }
                }
              }
            },
            responses: {
              "200": {
                description: "Scored",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: { riskScore: { type: "number" } }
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
      contracts: { api: contractDoc },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "traced-payments",
        contracts: { api: { openapi: "api" } },
        domain: {
          aggregates: {
            Payment: {
              schema: {
                type: "object",
                required: ["amount"],
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  amount: { type: "number" },
                  riskScore: { type: "number" }
                }
              },
              commands: { CreatePayment: { $fromOperation: "api.createPayment" } },
              stateMachine: {
                stateField: "status",
                initial: "AUTHORIZED",
                createCommand: {
                  command: "CreatePayment",
                  invokeOutbound: ["riskPartner"]
                },
                states: {
                  AUTHORIZED: { final: true }
                }
              }
            }
          }
        },
        inbound: {
          openapiBindings: { "api.createPayment": { aggregate: "Payment", kind: "create" } }
        },
        outbound: {
          persistence: { Payment: { table: "payments" } },
          externalPorts: {
            riskPartner: { operation: "api.evaluateRisk" }
          }
        }
      }
    });

    const db = new DatabaseSync(":memory:");
    for (const ddl of generateSchemaDdl(skel)) db.exec(ddl);

    let dbHealthy = true;
    const obsHub = new UsmObservabilityHub();
    obsHub.addReadinessProbe(() => ({
      name: "sqlite-store",
      ready: dbHealthy,
      detail: dbHealthy ? "connected" : "connection lost"
    }));

    let capturedUpstreamTraceparent: string | undefined;
    const extAdapter = new BackendExternalOpenApiAdapter(skel, {
      baseUrls: { api: "http://risk-partner.internal" },
      observability: obsHub,
      fetchImpl: async (_url, init) => {
        const hdrs = init?.headers as Record<string, string>;
        capturedUpstreamTraceparent = hdrs["traceparent"];
        return new Response(JSON.stringify({ riskScore: 12 }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    });

    const ctx = new NodeBackendContextAdapter();
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const machine = new SkeletonMachine(skel, {
      store: new GenericSqliteJsonStoreAdapter(db, skel),
      uow: new SqliteUnitOfWorkAdapter(db),
      effects: new CompositeBackendEffectAdapter(outbox, extAdapter),
      context: ctx,
      extensions: new MapExtensionAdapter()
    });

    const http = new GenericOpenApiHttpAdapter(machine, ctx, { observability: obsHub });
    const started = await http.listen(0, "127.0.0.1");

    try {
      const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const incomingTraceparent = `00-${incomingTraceId}-00f067aa0ba902b7-01`;

      const res = await fetch(`${started.baseUrl}/payments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          traceparent: incomingTraceparent
        },
        body: JSON.stringify({ amount: 450 })
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as JsonObj;
      assert.equal(body["riskScore"], 12);

      // 1. HTTP response carries matching W3C traceId
      const respTp = res.headers.get("traceparent") ?? "";
      assert.ok(respTp.startsWith(`00-${incomingTraceId}-`));

      // 2. Outgoing upstream HTTP call received child span with identical W3C traceId!
      assert.ok(
        capturedUpstreamTraceparent?.startsWith(`00-${incomingTraceId}-`),
        `Expected upstream traceparent to propagate traceId ${incomingTraceId}, got ${capturedUpstreamTraceparent}`
      );

      // 3. Structured Telemetry Span recorded with parentSpanId & outcome CREATED
      assert.equal(obsHub.events.length, 1);
      assert.equal(obsHub.events[0]!.traceId, incomingTraceId);
      assert.equal(obsHub.events[0]!.outcome, "CREATED");
      assert.equal(obsHub.events[0]!.bindingId, "api.createPayment");

      // 4. Health, Readiness (200 -> 503 when unhealthy), and Prometheus /metrics
      const healthRes = await fetch(`${started.baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);

      const readyOk = await fetch(`${started.baseUrl}/readyz`);
      assert.equal(readyOk.status, 200);

      dbHealthy = false;
      const readyFail = await fetch(`${started.baseUrl}/readyz`);
      assert.equal(readyFail.status, 503);

      const metricsRes = await fetch(`${started.baseUrl}/metrics`);
      assert.equal(metricsRes.status, 200);
      const promText = await metricsRes.text();
      assert.ok(promText.includes(`usm_requests_total{module="traced-payments",binding="api.createPayment"} 1`));
      assert.ok(promText.includes(`usm_state_transitions_total{module="traced-payments",to_state="AUTHORIZED"} 1`));
    } finally {
      await http.close();
      db.close();
    }
  });

  it("4) converts the real Portloom v1 Orders OpenAPI + UI DSL into valid USM v1.0 modules and drives React & Angular Signal bridges", async () => {
    const v1OpenApiPath = resolve(
      REPO_ROOT,
      "portloom-example-orders/src/main/resources/orders.openapi.yaml"
    );
    const v1UiPath = resolve(
      REPO_ROOT,
      "ui/examples/orders-ui/contracts/orders.ui.portloom.yaml"
    );

    const openApiV1 = parseYaml(readFileSync(v1OpenApiPath, "utf8")) as JsonObj;
    const uiPortloomV1 = parseYaml(readFileSync(v1UiPath, "utf8")) as JsonObj;

    const migrated = migratePortloomV1({ openApiV1, uiPortloomV1 });

    // Sanitized OpenAPI must contain zero "x-portloom" vendor extension keys anywhere
    const sanitizedJson = JSON.stringify(migrated.sanitizedOpenApi);
    assert.equal(sanitizedJson.includes("x-portloom"), false);

    assert.ok(migrated.backendModules["order-service"]);
    assert.ok(migrated.frontendModules["orders-ui"]);
    assert.ok(migrated.frontendModules["customers-ui"]);

    // Prove EVERY migrated BackendModule and FrontendModule passes all 5 compiler passes & 7 guarantees!
    const orderBeSkeleton = compileFromMemory({
      moduleDoc: migrated.backendModules["order-service"]!,
      contracts: { api: migrated.sanitizedOpenApi }
    });
    assert.equal(orderBeSkeleton.kind, "BackendModule");
    assert.ok(orderBeSkeleton.machines["Order"]?.states["UNDER_REVIEW"]?.timers?.length === 2);

    const ordersFeSkeleton = compileFromMemory({
      moduleDoc: migrated.frontendModules["orders-ui"]!,
      contracts: { api: migrated.sanitizedOpenApi }
    });
    assert.equal(ordersFeSkeleton.kind, "FrontendModule");

    const customersFeSkeleton = compileFromMemory({
      moduleDoc: migrated.frontendModules["customers-ui"]!,
      contracts: { api: migrated.sanitizedOpenApi }
    });
    assert.equal(customersFeSkeleton.kind, "FrontendModule");

    // Also verify CLI `usm migrate-v1` + `usm check` on emitted files
    const tmpOut = mkdtempSync(resolve(tmpdir(), "usm-v1-mig-"));
    try {
      const logs: string[] = [];
      const codeMig = await runUsmCli(
        ["migrate-v1", v1OpenApiPath, "--ui", v1UiPath, "--out-dir", tmpOut],
        { stdout: (m) => logs.push(m), stderr: (m) => logs.push(m) }
      );
      assert.equal(codeMig, 0);

      const codeCheck = await runUsmCli(
        [
          "check",
          resolve(tmpOut, "order-service.backend.yaml"),
          resolve(tmpOut, "orders-ui.frontend.yaml"),
          resolve(tmpOut, "customers-ui.frontend.yaml")
        ],
        { stdout: (m) => logs.push(m), stderr: (m) => logs.push(m) }
      );
      assert.equal(codeCheck, 0, `Expected migrated YAML files to pass 'usm check', logs: ${logs.join("\n")}`);
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }

    // Test Zero-Dependency React 18/19 & Angular 17+/19 Signal Bridges on Serverless Studio Runtime!
    const ordersOpenApi = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "orders.openapi.yaml"), "utf8")) as JsonObj;
    const customersOpenApi = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "customers.openapi.yaml"), "utf8")) as JsonObj;
    const govRules = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "governance-core.rules.yaml"), "utf8")) as JsonObj;
    const customerBackend = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "customer.backend.yaml"), "utf8")) as JsonObj;
    const orderBackend = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "order.backend.yaml"), "utf8")) as JsonObj;
    const cockpitFrontend = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"), "utf8")) as JsonObj;

    const studio = createServerlessStudioRuntime({
      contracts: { ordersApi: ordersOpenApi, customersApi: customersOpenApi },
      ruleLibraries: { gov: govRules },
      backendModules: [customerBackend, orderBackend],
      frontendModule: cockpitFrontend
    });

    try {
      await studio.router.navigate("/orders");

      // Minimal React 18/19 mock verifying useSyncExternalStore subscription + 12-slot VNode tree
      interface MockVNode {
        readonly tag: string;
        readonly props: Record<string, unknown> | null;
        readonly children: readonly unknown[];
      }
      let reactInvalidations = 0;
      let activeUnsub: (() => void) | undefined;
      const mockReact: ReactRuntimeLike<MockVNode> = {
        createElement(type, props, ...children) {
          const tag = typeof type === "function" ? (type.name || "SlotFn") : String(type);
          if (typeof type === "function") {
            return (type as (p: Record<string, unknown>) => MockVNode)({ ...(props ?? {}), children });
          }
          return { tag, props, children };
        },
        useSyncExternalStore(subscribe, getSnapshot) {
          activeUnsub?.();
          activeUnsub = subscribe(() => {
            reactInvalidations += 1;
          });
          return getSnapshot();
        }
      };

      const UsmReactApp = createReactUsmBridge<MockVNode>({
        react: mockReact,
        store: studio.frontendStore,
        projector: studio.projector,
        machine: studio.frontendMachine,
        slots: {
          Workspace: ({ regions }) => ({ tag: "Workspace", props: regions, children: Object.values(regions) }),
          Dialog: ({ node, content, triggers }) => ({ tag: `Dialog:${node.id}`, props: null, children: [content, ...triggers] }),
          Section: ({ content }) => ({ tag: "Section", props: null, children: [content] }),
          Steps: ({ activeStepContent, triggers }) => ({ tag: "Steps", props: null, children: [activeStepContent, ...triggers] }),
          Collection: ({ node }) => ({ tag: "Collection", props: { rows: node.rows?.length ?? 0 }, children: [] }),
          ReadView: ({ triggers }) => ({ tag: "ReadView", props: null, children: triggers }),
          Form: ({ fields, triggers }) => ({ tag: "Form", props: null, children: [...fields, ...triggers] }),
          Field: ({ field }) => ({ tag: `Field:${field.name}`, props: { visible: field.visible }, children: [] }),
          ActionBar: ({ triggers }) => ({ tag: "ActionBar", props: null, children: triggers }),
          ActionTrigger: ({ trigger }) => ({ tag: `Btn:${trigger.intent}`, props: { enabled: trigger.enabled }, children: [] }),
          FeedbackRegion: () => ({ tag: "Feedback", props: null, children: [] })
        }
      });

      const vtree1 = UsmReactApp();
      assert.equal(vtree1.tag, "div");
      assert.equal(vtree1.children.length, 1); // root Workspace, 0 active overlays in 'browsing'

      // Minimal Angular 17+/19 Signal runtime mock
      const mockAngular: AngularSignalRuntimeLike = {
        signal<T>(initial: T): WritableSignalLike<T> {
          let cur = initial;
          const fn = (() => cur) as WritableSignalLike<T>;
          fn.set = (next: T) => {
            cur = next;
          };
          return fn;
        },
        computed<T>(calc: () => T): () => T {
          return () => calc();
        }
      };

      const ngCtrl = createAngularSignalUsmBridge({
        ng: mockAngular,
        store: studio.frontendStore,
        projector: studio.projector,
        machine: studio.frontendMachine
      });

      assert.equal(ngCtrl.snapshot().state, "browsing");
      await ngCtrl.triggerIntent("START_CREATE");

      // Both Angular Signal controller and React external-store subscription reflect 'creating.stepBasics' & active overlay!
      assert.ok(reactInvalidations > 0);
      assert.equal(ngCtrl.snapshot().state, "creating.stepBasics");
      assert.equal(ngCtrl.projectedTree().activeOverlays.length, 1);
      assert.equal(ngCtrl.projectedTree().activeOverlays[0]!.id, "createWizard");

      const vtree2 = UsmReactApp();
      assert.equal(vtree2.children.length, 2); // root Workspace + active createWizard Dialog overlay!

      activeUnsub?.();
      ngCtrl.destroy();
    } finally {
      studio.dispose();
    }
  });
});
