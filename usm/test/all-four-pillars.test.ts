import assert from "node:assert/strict";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  BackendExternalOpenApiAdapter,
  CompositeBackendEffectAdapter,
  DeterministicContextAdapter,
  GenericOpenApiFetchAdapter,
  GenericOpenApiHttpAdapter,
  GenericPostgresJsonbStoreAdapter,
  GenericSqliteJsonStoreAdapter,
  LocalRs256JwtIssuer,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  OidcJwksVerifier,
  PostgresOutboxRelayWorker,
  PostgresTransactionalOutboxAdapter,
  PostgresUnitOfWorkAdapter,
  ReactiveSnapshotStore,
  SkeletonMachine,
  SqliteUnitOfWorkAdapter,
  SurfaceProjector,
  TransactionalOutboxEffectAdapter,
  UrlRouterSyncAdapter,
  UsmMcpAgentAdapter,
  compileFromFile,
  compileFromMemory,
  generatePostgresDdl,
  generateSchemaDdl,
  runVerificationSuiteFromFile,
  type JsonObj,
  type OutboxEntry,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
  type VerificationActorSpec
} from "../src/index.js";

const EXAMPLES_DIR = resolve(import.meta.dirname, "../../..", "docs/usm-architecture/examples");

describe("All 4 USM Expansion Pillars (MCP Agent + RS256 OIDC & ExternalPorts + Postgres JSONB + Declarative E2E)", () => {
  it("Pillar 1 + 2A + 4: executes declarative orders.e2e.usm.yaml via MCP JSON-RPC 2.0 against RS256-JWKS-enforced Backend", async () => {
    const issuer = new LocalRs256JwtIssuer("key-2026-main", "https://auth.portloom.local");
    const jwksServer = await issuer.startJwksServer();

    const beSkeleton = compileFromFile(resolve(EXAMPLES_DIR, "order.backend.yaml"));
    const db = new DatabaseSync(":memory:");
    for (const ddl of generateSchemaDdl(beSkeleton)) db.exec(ddl);

    const beContext = new NodeBackendContextAdapter();
    const beMachine = new SkeletonMachine(beSkeleton, {
      store: new GenericSqliteJsonStoreAdapter(db, beSkeleton),
      uow: new SqliteUnitOfWorkAdapter(db),
      effects: new TransactionalOutboxEffectAdapter(db),
      context: beContext,
      extensions: new MapExtensionAdapter()
    });

    const oidcVerifier = new OidcJwksVerifier({
      jwksUrl: jwksServer.jwksUrl,
      expectedIssuer: "https://auth.portloom.local",
      expectedAudience: "orders-api",
      requireTenantClaim: true
    });

    const httpServer = new GenericOpenApiHttpAdapter(beMachine, beContext, { oidcVerifier });
    const started = await httpServer.listen(0, "127.0.0.1");

    try {
      // Security Gate Checks:
      // a) Spoofing x-usm-roles without Bearer JWT is rejected with 401 AUTH_TOKEN_REQUIRED
      const spoofRes = await fetch(`${started.baseUrl}/api/orders`, {
        headers: { "x-usm-subject": "hacker", "x-usm-roles": "ORDER_APPROVER" }
      });
      assert.equal(spoofRes.status, 401);
      const spoofProblem = (await spoofRes.json()) as { code: string };
      assert.equal(spoofProblem.code, "AUTH_TOKEN_REQUIRED");

      // b) alg: "none" unsigned token is rejected with 401 INVALID_JWT_SIGNATURE
      const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      const nonePayload = Buffer.from(JSON.stringify({ sub: "hacker", roles: ["ORDER_APPROVER"] })).toString("base64url");
      const noneRes = await fetch(`${started.baseUrl}/api/orders`, {
        headers: { Authorization: `Bearer ${noneHeader}.${nonePayload}.` }
      });
      assert.equal(noneRes.status, 401);

      // c) Expired RS256 JWT is rejected with 401 JWT_EXPIRED
      const expiredJwt = issuer.signJwt({
        sub: "clara",
        roles: ["ORDER_CREATOR"],
        tenantId: "tenant-post",
        aud: "orders-api",
        expOffsetSeconds: -120
      });
      const expRes = await fetch(`${started.baseUrl}/api/orders`, {
        headers: { Authorization: `Bearer ${expiredJwt}` }
      });
      assert.equal(expRes.status, 401);
      assert.equal(((await expRes.json()) as { code: string }).code, "JWT_EXPIRED");

      // d) Valid RS256 JWT missing tenantId is rejected with 403 TENANT_CLAIM_REQUIRED
      const noTenantJwt = issuer.signJwt({
        sub: "clara",
        roles: ["ORDER_CREATOR"],
        aud: "orders-api"
      });
      const noTenantRes = await fetch(`${started.baseUrl}/api/orders`, {
        headers: { Authorization: `Bearer ${noTenantJwt}` }
      });
      assert.equal(noTenantRes.status, 403);
      assert.equal(((await noTenantRes.json()) as { code: string }).code, "TENANT_CLAIM_REQUIRED");

      // Boot Frontend Machine + Headless MCP JSON-RPC 2.0 Agent Adapter
      const feSkeleton = compileFromFile(resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"));
      const uiStore = new ReactiveSnapshotStore();
      const uiContext = new DeterministicContextAdapter();

      let activeActor: VerificationActorSpec = {
        subject: "clara@post.ch",
        roles: ["ORDER_CREATOR"],
        tenantId: "tenant-post"
      };

      const mintHeader = (actor: VerificationActorSpec): Record<string, string> => ({
        Authorization: `Bearer ${issuer.signJwt({
          sub: actor.subject,
          roles: actor.roles,
          tenantId: actor.tenantId,
          aud: "orders-api"
        })}`
      });

      const fetchAdapter = new GenericOpenApiFetchAdapter(feSkeleton, uiStore, {
        baseUrls: { ordersApi: started.baseUrl, customersApi: started.baseUrl },
        getHeaders: () => mintHeader(activeActor)
      });

      const feMachine = new SkeletonMachine(feSkeleton, {
        store: uiStore,
        uow: uiStore,
        effects: fetchAdapter,
        context: uiContext,
        extensions: new MapExtensionAdapter()
      });
      const router = new UrlRouterSyncAdapter(feMachine, uiStore);
      const projector = new SurfaceProjector(feSkeleton, uiStore, uiContext);

      const mcpAdapter = new UsmMcpAgentAdapter({
        skeleton: feSkeleton,
        machine: feMachine,
        store: uiStore,
        router,
        projector,
        effects: fetchAdapter
      });

      // Verify MCP protocol handshake & tool discovery
      const initRpc = await mcpAdapter.handleJsonRpc({
        jsonrpc: "2.0",
        id: "init-1",
        method: "initialize"
      });
      assert.equal((initRpc?.result as JsonObj)["protocolVersion"], "2024-11-05");

      const listRpc = await mcpAdapter.handleJsonRpc({
        jsonrpc: "2.0",
        id: "tools-1",
        method: "tools/list"
      });
      const toolNames = ((listRpc?.result as JsonObj)["tools"] as { name: string }[]).map(
        (t) => t.name
      );
      assert.deepEqual(toolNames, [
        "usm_inspect_surface",
        "usm_navigate",
        "usm_patch_fields",
        "usm_trigger_intent",
        "usm_list_lookup_options",
        "usm_upload_document"
      ]);

      // Run the entire declarative VerificationSuite YAML (API + MCP Agent UI journeys!)
      const report = await runVerificationSuiteFromFile(
        resolve(EXAMPLES_DIR, "orders.e2e.usm.yaml"),
        {
          baseUrls: { ordersApi: started.baseUrl, customersApi: started.baseUrl },
          authHeaderForActor: mintHeader,
          mcpAdapter,
          setActiveFrontendActor: (actor) => {
            activeActor = actor;
          }
        }
      );

      assert.equal(report.suite, "orders-fullstack-witness");
      assert.equal(report.scenarios.length, 1);
      assert.equal(report.scenarios[0]!.stepsExecuted, 15);
      router.dispose();
    } finally {
      await httpServer.close();
      await jwksServer.close();
      db.close();
    }
  });

  it("Pillar 2B: executes synchronous Backend externalPorts (with Idempotency-Key & responseDelta) and enforces multi-tenant isolation", async () => {
    const receivedIdempotencyKeys: string[] = [];
    const upstreamRiskServer = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/risk/evaluate") {
        if (typeof req.headers["idempotency-key"] === "string") {
          receivedIdempotencyKeys.push(req.headers["idempotency-key"]);
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { orderValue: number };
        const score = body.orderValue >= 5000 ? 95 : 15;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ externalScore: score, reviewTicket: "RISK-2026-88" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => upstreamRiskServer.listen(0, "127.0.0.1", () => r()));
    const riskPort = (upstreamRiskServer.address() as { port: number }).port;
    const riskBaseUrl = `http://127.0.0.1:${riskPort}`;

    try {
      const skeleton = compileFromMemory({
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "tenant-orders",
          contracts: {
            dealsApi: { openapi: "deals" },
            riskApi: { openapi: "risk" }
          },
          domain: {
            aggregates: {
              Deal: {
                schema: {
                  type: "object",
                  required: ["amount"],
                  properties: {
                    id: { type: "string", readOnly: true },
                    status: { type: "string", readOnly: true },
                    amount: { type: "number" },
                    riskScore: { type: "integer", readOnly: true },
                    requiresManualHold: { type: "boolean", readOnly: true }
                  }
                },
                commands: {
                  OpenDeal: { $fromOperation: "dealsApi.openDeal" }
                },
                stateMachine: {
                  stateField: "status",
                  initial: "OPEN",
                  createCommand: {
                    command: "OpenDeal",
                    invokeOutbound: ["fraudScoring"],
                    computed: {
                      requiresManualHold: { ">=": [{ var: "entity.riskScore" }, 80] }
                    },
                    emitEvent: "DealOpened"
                  },
                  states: { OPEN: { final: true } }
                }
              }
            }
          },
          inbound: {
            openapiBindings: {
              "dealsApi.openDeal": { aggregate: "Deal", kind: "create" },
              "dealsApi.getDeal": { aggregate: "Deal", kind: "read" },
              "dealsApi.searchDeals": { aggregate: "Deal", kind: "search" }
            }
          },
          outbound: {
            persistence: {
              Deal: {
                table: "deals",
                tenantField: "tenantId"
              }
            },
            outboxEvents: {
              DealOpened: { topic: "deals.v1" }
            },
            externalPorts: {
              fraudScoring: {
                operation: "riskApi.evaluateRisk",
                requestDelta: { rename: { amount: "orderValue" } },
                responseDelta: { rename: { externalScore: "riskScore" } }
              }
            }
          }
        },
        contracts: {
          dealsApi: {
            openapi: "3.1.0",
            paths: {
              "/deals": {
                get: {
                  operationId: "searchDeals",
                  responses: { "200": { description: "ok" } }
                },
                post: {
                  operationId: "openDeal",
                  requestBody: {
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
                  responses: { "201": { description: "ok" } }
                }
              },
              "/deals/{id}": {
                get: {
                  operationId: "getDeal",
                  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                  responses: { "200": { description: "ok" } }
                }
              }
            }
          },
          riskApi: {
            openapi: "3.1.0",
            paths: {
              "/risk/evaluate": {
                post: {
                  operationId: "evaluateRisk",
                  requestBody: {
                    content: {
                      "application/json": {
                        schema: {
                          type: "object",
                          required: ["orderValue"],
                          properties: { orderValue: { type: "number" } }
                        }
                      }
                    }
                  },
                  responses: { "200": { description: "ok" } }
                }
              }
            }
          }
        }
      });

      const db = new DatabaseSync(":memory:");
      for (const ddl of generateSchemaDdl(skeleton)) db.exec(ddl);

      const ctx = new DeterministicContextAdapter({
        principal: { subject: "u1", roles: [], tenantId: "tenant-alpha", claims: {} }
      });
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const extHttp = new BackendExternalOpenApiAdapter(skeleton, {
        baseUrls: { riskApi: riskBaseUrl }
      });
      const machine = new SkeletonMachine(skeleton, {
        store: new GenericSqliteJsonStoreAdapter(db, skeleton),
        uow: new SqliteUnitOfWorkAdapter(db),
        effects: new CompositeBackendEffectAdapter(outbox, extHttp),
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      // Tenant Alpha creates a 9,000 CHF deal -> external risk service returns 95 -> computed requiresManualHold = true!
      const created = await machine.dispatch({
        bindingId: "dealsApi.openDeal",
        payload: { amount: 9000 }
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      assert.equal(created.data["riskScore"], 95);
      assert.equal(created.data["requiresManualHold"], true);
      assert.equal(receivedIdempotencyKeys.length, 1);
      assert.match(receivedIdempotencyKeys[0]!, /:v1:evaluateRisk$/);

      // Switch to Tenant Beta -> cannot read or search Tenant Alpha's deal!
      ctx.setPrincipal({ subject: "u2", roles: [], tenantId: "tenant-beta", claims: {} });
      const crossRead = await machine.read({
        bindingId: "dealsApi.getDeal",
        targetId: created.id
      });
      assert.equal(crossRead.ok, false);
      if (!crossRead.ok) assert.equal(crossRead.code, "NOT_FOUND");

      const betaSearch = await machine.search({ bindingId: "dealsApi.searchDeals" });
      assert.equal(betaSearch.ok, true);
      if (betaSearch.ok) assert.equal(betaSearch.page.totalCount, 0);

      db.close();
    } finally {
      upstreamRiskServer.closeAllConnections();
      await new Promise<void>((r) => upstreamRiskServer.close(() => r()));
    }
  });

  it("Pillar 3: verifies Postgres JSONB DDL, information_schema boot check, $n::jsonb diff-only UPDATE, JSONB containment search, and SKIP LOCKED outbox relay", async () => {
    const beSkeleton = compileFromFile(resolve(EXAMPLES_DIR, "order.backend.yaml"));
    const ddls = generatePostgresDdl(beSkeleton, "public");
    assert.ok(ddls[0]!.includes(`"items" JSONB`));
    assert.ok(ddls[0]!.includes(`"internal_risk_flag" BOOLEAN`));
    assert.ok(ddls[2]!.includes(`WHERE "published_at" IS NULL`));

    // Stateful Postgres protocol harness verifying transaction pinning, $n parameters, ::jsonb casts, and SKIP LOCKED
    const recordedClientQueries: { clientId: number; sql: string; values: readonly unknown[] }[] = [];
    const ordersRows = new Map<string, Record<string, unknown>>();
    const outboxRows: Record<string, unknown>[] = [];
    let itemsUdtName = "jsonb";
    let nextClientSeq = 1;

    const createClient = (): PgClientLike => {
      const clientId = nextClientSeq++;
      return {
        release() {},
        async query<TRow = Record<string, unknown>>(
          sql: string,
          values: readonly unknown[] = []
        ): Promise<PgQueryResult<TRow>> {
          recordedClientQueries.push({ clientId, sql, values });

          if (sql.includes("information_schema.columns")) {
            const cols = beSkeleton.adapterPlans.persistence!["Order"]!.columns.map((c) => ({
              column_name: c.columnName,
              data_type: c.sqlKind === "JSON" ? itemsUdtName : "text",
              udt_name: c.sqlKind === "JSON" ? itemsUdtName : "varchar"
            }));
            cols.push({ column_name: "version", data_type: "integer", udt_name: "int4" });
            return { rows: cols as unknown as TRow[], rowCount: cols.length };
          }

          if (sql.startsWith(`INSERT INTO "public"."orders"`)) {
            const id = String(values[0]);
            ordersRows.set(id, {
              id,
              order_number: values[1],
              status: values[2],
              customer_id: values[3],
              delivery_type: values[4],
              currency: values[5],
              total_amount: values[6],
              rejection_reason: values[7],
              items: JSON.parse(String(values[8])),
              internal_risk_flag: values[9],
              rejected_by: values[10],
              version: values[11]
            });
            return { rows: [], rowCount: 1 };
          }

          if (sql.startsWith(`INSERT INTO "public"."usm_outbox"`)) {
            outboxRows.push({
              id: values[0],
              event_name: values[1],
              module_id: values[2],
              aggregate_model: values[3],
              aggregate_id: values[4],
              aggregate_version: values[5],
              principal_subject: values[6],
              payload: JSON.parse(String(values[7])),
              created_at: values[8],
              published_at: null
            });
            return { rows: [], rowCount: 1 };
          }

          if (sql.startsWith(`SELECT * FROM "public"."orders" WHERE "id" = $1`)) {
            const hit = ordersRows.get(String(values[0]));
            return { rows: hit ? ([hit] as unknown as TRow[]) : [], rowCount: hit ? 1 : 0 };
          }

          if (sql.startsWith(`UPDATE "public"."orders" SET`)) {
            const id = String(values[values.length - 2]);
            const expectedVer = Number(values[values.length - 1]);
            const existing = ordersRows.get(id);
            if (!existing || existing["version"] !== expectedVer) {
              return { rows: [], rowCount: 0 };
            }
            existing["status"] = values[0];
            existing["rejection_reason"] = values[1];
            existing["rejected_by"] = values[2];
            existing["version"] = expectedVer + 1;
            return { rows: [], rowCount: 1 };
          }

          if (sql.includes("COUNT(*)::int")) {
            return { rows: [{ cnt: ordersRows.size }] as unknown as TRow[], rowCount: 1 };
          }

          if (sql.startsWith(`SELECT * FROM "public"."orders"`)) {
            return { rows: [...ordersRows.values()] as unknown as TRow[], rowCount: ordersRows.size };
          }

          if (sql.includes("FOR UPDATE SKIP LOCKED")) {
            const pending = outboxRows.filter((r) => r["published_at"] === null);
            return { rows: pending as unknown as TRow[], rowCount: pending.length };
          }

          if (sql.includes(`SET "published_at" = NOW()`)) {
            const ids = values[0] as readonly string[];
            for (const row of outboxRows) {
              if (ids.includes(String(row["id"]))) row["published_at"] = new Date().toISOString();
            }
            return { rows: [], rowCount: ids.length };
          }

          return { rows: [], rowCount: 0 };
        }
      };
    };

    const mockPool: PgPoolLike = {
      async connect() {
        return createClient();
      },
      async query<TRow = Record<string, unknown>>(text: string, values?: readonly unknown[]) {
        return createClient().query<TRow>(text, values);
      }
    };

    const pgUow = new PostgresUnitOfWorkAdapter(mockPool);
    const pgStore = new GenericPostgresJsonbStoreAdapter(pgUow, beSkeleton);
    const pgOutbox = new PostgresTransactionalOutboxAdapter(pgUow);

    // 1. Verify boot check fails if items column is TEXT instead of JSONB!
    itemsUdtName = "varchar";
    await assert.rejects(() => pgStore.verifyDatabaseSchema(), /must be JSONB/);

    itemsUdtName = "jsonb";
    await pgStore.verifyDatabaseSchema();

    const ctx = new DeterministicContextAdapter({
      principal: {
        subject: "pg-approver",
        roles: ["ORDER_CREATOR", "ORDER_APPROVER"],
        claims: {}
      }
    });
    const pgMachine = new SkeletonMachine(beSkeleton, {
      store: pgStore,
      uow: pgUow,
      effects: pgOutbox,
      context: ctx,
      extensions: new MapExtensionAdapter()
    });

    // 2. Create order -> verify Store INSERT ($9::jsonb) and Outbox INSERT ($8::jsonb) share the EXACT same pinned transaction clientId!
    recordedClientQueries.length = 0;
    const createRes = await pgMachine.dispatch({
      bindingId: "ordersApi.createOrder",
      payload: {
        customerId: "44444444-4444-7444-8444-444444444444",
        deliveryType: "STANDARD",
        currency: "CHF",
        items: [{ sku: "PG-NODE", quantity: 1, unitPrice: 3200 }]
      }
    });
    assert.equal(createRes.ok, true);
    if (!createRes.ok) return;

    const txQueries = recordedClientQueries.filter((q) =>
      ["BEGIN", "COMMIT"].includes(q.sql) || q.sql.startsWith("INSERT")
    );
    assert.equal(txQueries.length, 5); // BEGIN, INSERT orders, INSERT usm_audit_log, INSERT usm_outbox, COMMIT
    const distinctClientIds = new Set(txQueries.map((q) => q.clientId));
    assert.equal(distinctClientIds.size, 1, "Store, AuditLog, and Outbox must share one pinned transaction client");
    assert.ok(txQueries[1]!.sql.includes("::jsonb"));
    assert.ok(txQueries[2]!.sql.includes(`"usm_audit_log"`));
    assert.ok(txQueries[3]!.sql.includes("$8::jsonb"));

    // 3. Dotted JSONB array search filter generates native Postgres `@> $1::jsonb` containment query!
    await pgMachine.search({
      bindingId: "ordersApi.searchOrders",
      criteria: {
        filters: [{ field: "items.sku", op: "eq", value: "PG-NODE" }]
      }
    });
    const jsonbSearchQuery = pgStore.executedSqlLog.find((q) => q.sql.includes(`"items" @> $1::jsonb`));
    assert.ok(jsonbSearchQuery);
    assert.equal(jsonbSearchQuery.values[0], `[{"sku":"PG-NODE"}]`);

    // 4. Reject order -> verify diff-only Postgres UPDATE ($1..$6) & drain Outbox via SKIP LOCKED relay worker!
    const rejectRes = await pgMachine.dispatch({
      bindingId: "ordersApi.rejectOrder",
      targetId: createRes.id,
      payload: {
        reason: "Migration auf dedizierten Postgres-Cluster verschoben",
        _version: 1
      }
    });
    assert.equal(rejectRes.ok, true);

    const pgUpdate = pgStore.executedSqlLog.find((q) => q.sql.startsWith(`UPDATE "public"."orders"`))!;
    assert.ok(pgUpdate.sql.includes(`"status" = $1`));
    assert.equal(pgUpdate.sql.includes(`"items"`), false);

    const relayedEvents: OutboxEntry[] = [];
    const relay = new PostgresOutboxRelayWorker(mockPool, async (entry) => {
      relayedEvents.push(entry);
    });
    const drainedCount = await relay.drainBatch(10);
    assert.equal(drainedCount, 2);
    assert.deepEqual(
      relayedEvents.map((e) => e.eventName),
      ["OrderSubmitted", "OrderRejected"]
    );
    // Second drain sees 0 unpublished events
    assert.equal(await relay.drainBatch(10), 0);
  });
});
