import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  BackendExternalOpenApiAdapter,
  GenericOpenApiHttpAdapter,
  GenericPostgresJsonbStoreAdapter,
  GenericSqliteJsonStoreAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  PostgresUnitOfWorkAdapter,
  SkeletonCompileError,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteIdempotencyStore,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  UpstreamExternalPortError,
  UsmEventAndTimerOrchestrator,
  UsmSseLivePushHub,
  bootBrowserFrontendApp,
  compileFromMemory,
  generatePostgresDdl,
  generateSchemaDdl,
  type JsonObj,
  type LiveEventSourceLike,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult
} from "../src/index.js";

const ORDER_WITH_LINES_OPENAPI: JsonObj = {
  openapi: "3.1.0",
  info: { title: "Orders With 1:N Lines API", version: "1.0.0" },
  paths: {
    "/orders": {
      get: {
        operationId: "searchOrders",
        responses: {
          "200": {
            description: "OK",
            content: { "application/json": { schema: { type: "object" } } }
          }
        }
      },
      post: {
        operationId: "createOrder",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateOrderRequest" }
            }
          }
        },
        responses: {
          "201": {
            description: "Created",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/OrderResource" } }
            }
          }
        }
      }
    },
    "/orders/{id}": {
      get: {
        operationId: "getOrder",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/OrderResource" } }
            }
          }
        }
      },
      patch: {
        operationId: "replaceOrderLines",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ReplaceLinesRequest" }
            }
          }
        },
        responses: {
          "200": {
            description: "Updated",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/OrderResource" } }
            }
          }
        }
      }
    }
  },
  components: {
    schemas: {
      OrderLine: {
        type: "object",
        required: ["sku", "quantity", "unitPrice", "giftWrap"],
        properties: {
          sku: { type: "string" },
          quantity: { type: "integer", minimum: 1 },
          unitPrice: { type: "number", minimum: 0 },
          giftWrap: { type: "boolean" }
        }
      },
      ShippingAddress: {
        type: "object",
        required: ["postalCode", "floor"],
        properties: {
          postalCode: { type: "string" },
          floor: { type: "integer" }
        }
      },
      OrderResource: {
        type: "object",
        required: ["id", "customerId", "status", "shippingAddress", "items"],
        properties: {
          id: { type: "string" },
          customerId: { type: "string" },
          status: { type: "string", enum: ["DRAFT", "ESCALATED", "APPROVED"] },
          note: { type: "string" },
          shippingAddress: { $ref: "#/components/schemas/ShippingAddress" },
          items: {
            type: "array",
            items: { $ref: "#/components/schemas/OrderLine" }
          },
          _actions: { type: "array", items: { type: "string" } },
          _version: { type: "integer" }
        }
      },
      CreateOrderRequest: {
        type: "object",
        required: ["customerId", "shippingAddress", "items"],
        properties: {
          customerId: { type: "string", minLength: 1 },
          note: { type: "string" },
          shippingAddress: { $ref: "#/components/schemas/ShippingAddress" },
          items: {
            type: "array",
            items: { $ref: "#/components/schemas/OrderLine" }
          }
        }
      },
      ReplaceLinesRequest: {
        type: "object",
        required: ["items"],
        properties: {
          note: { type: "string" },
          items: {
            type: "array",
            items: { $ref: "#/components/schemas/OrderLine" }
          }
        }
      }
    }
  }
};

function createOrderBackendManifest(): JsonObj {
  return {
    usmVersion: "1.0",
    kind: "BackendModule",
    module: "bulletproof-orders",
    contracts: {
      ordersApi: {
        openapi: "./orders.openapi.yaml",
        affordanceField: "_actions",
        versionField: "_version"
      }
    },
    domain: {
      aggregates: {
        Order: {
          schema: {
            $fromSchema: "ordersApi#/components/schemas/OrderResource",
            delta: { exclude: ["_actions", "_version"] }
          },
          commands: {
            CreateOrder: { $fromOperation: "ordersApi.createOrder" },
            ReplaceLines: { $fromOperation: "ordersApi.replaceOrderLines" }
          },
          stateMachine: {
            stateField: "status",
            initial: "DRAFT",
            createCommand: {
              command: "CreateOrder",
              emitEvent: "OrderCreated"
            },
            states: {
              DRAFT: {
                timers: [
                  {
                    id: "draftSlaEscalation",
                    after: "PT10M",
                    intent: "AUTO_ESCALATE"
                  }
                ],
                on: {
                  REPLACE_LINES: {
                    command: "ReplaceLines",
                    target: "DRAFT"
                  },
                  AUTO_ESCALATE: {
                    target: "ESCALATED",
                    invariants: ["noteRequiredForEscalation"]
                  }
                }
              },
              ESCALATED: { final: true },
              APPROVED: { final: true }
            }
          }
        }
      }
    },
    rules: {
      invariants: {
        noteRequiredForEscalation: {
          field: "note",
          errorKey: "order.escalation.noteRequired",
          assert: { "!==": [{ var: "entity.note" }, "BLOCK_TIMER"] }
        }
      }
    },
    inbound: {
      openapiBindings: {
        "ordersApi.createOrder": { aggregate: "Order", kind: "create" },
        "ordersApi.getOrder": { aggregate: "Order", kind: "read" },
        "ordersApi.searchOrders": { aggregate: "Order", kind: "search" },
        "ordersApi.replaceOrderLines": {
          aggregate: "Order",
          kind: "transition",
          transitionIntent: "REPLACE_LINES"
        }
      }
    },
    outbound: {
      persistence: {
        Order: {
          table: "orders",
          camelToSnake: true,
          optimisticLockColumn: "version",
          auditColumns: true,
          flatten: {
            "shippingAddress.postalCode": "shipping_postal_code",
            "shippingAddress.floor": "shipping_floor"
          },
          childTables: {
            items: {
              table: "order_lines",
              foreignKey: "order_id",
              delta: {
                rename: {
                  unitPrice: "unit_price",
                  giftWrap: "gift_wrap"
                }
              }
            }
          }
        }
      },
      outboxEvents: {
        OrderCreated: {
          topic: "orders.created.v1",
          includeDiff: true
        }
      }
    }
  };
}

describe("Bulletproof Mini-OS Production Hardening Suite", () => {
  describe("1. 1:N childTables Relational DDL & CRUD (SQLite & Postgres)", () => {
    it("persists, updates, searches, and deletes 1:N childTables and flattened integer columns in SQLite", async () => {
      const skeleton = compileFromMemory({
        moduleDoc: createOrderBackendManifest(),
        contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
      });

      const ddl = generateSchemaDdl(skeleton);
      const ordersDdl = ddl.find((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "orders"'))!;
      const linesDdl = ddl.find((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "order_lines"'))!;

      assert.ok(ordersDdl, "orders DDL generated");
      assert.ok(linesDdl, "order_lines child table DDL generated");
      // Fully flattened shippingAddress and child-table items must NOT create duplicate JSON columns on parent!
      assert.equal(ordersDdl.includes('"items"'), false);
      assert.equal(ordersDdl.includes('"shipping_address"'), false);
      assert.equal(ordersDdl.includes('"shipping_floor" INTEGER'), true);
      assert.equal(linesDdl.includes('PRIMARY KEY ("order_id", "_row_idx")'), true);
      assert.equal(linesDdl.includes('"unit_price" REAL'), true);
      assert.equal(linesDdl.includes('"quantity" INTEGER'), true);

      const db = new DatabaseSync(":memory:");
      for (const stmt of ddl) db.exec(stmt);

      const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const lifecycleEffects = new SqliteBackendLifecycleEffectAdapter(db, outbox);
      const ctx = new NodeBackendContextAdapter({
        subject: "alice",
        roles: ["USER"],
        claims: {}
      });
      const machine = new SkeletonMachine(skeleton, {
        store,
        uow,
        effects: lifecycleEffects,
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      const created = await machine.dispatch({
        bindingId: "ordersApi.createOrder",
        payload: {
          customerId: "cust-42",
          note: "Initial order",
          shippingAddress: { postalCode: "8005", floor: 4 },
          items: [
            { sku: "MOD-A", quantity: 2, unitPrice: 99.5, giftWrap: true },
            { sku: "MOD-B", quantity: 5, unitPrice: 12.25, giftWrap: false }
          ]
        }
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      // Verify actual relational rows inside SQLite child table
      const rawChildRows = db
        .prepare(`SELECT * FROM "order_lines" WHERE "order_id" = ? ORDER BY "_row_idx" ASC`)
        .all(created.id) as Record<string, unknown>[];
      assert.equal(rawChildRows.length, 2);
      assert.equal(rawChildRows[0]!["sku"], "MOD-A");
      assert.equal(rawChildRows[0]!["unit_price"], 99.5);
      assert.equal(rawChildRows[0]!["gift_wrap"], 1);
      assert.equal(rawChildRows[1]!["sku"], "MOD-B");
      assert.equal(rawChildRows[1]!["gift_wrap"], 0);

      // Read & Search must reconstruct typed 1:N items + booleans + flattened shippingAddress
      const readRes = await machine.read({
        bindingId: "ordersApi.getOrder",
        targetId: created.id
      });
      assert.equal(readRes.ok, true);
      if (!readRes.ok) return;
      assert.deepEqual(readRes.data["shippingAddress"], { postalCode: "8005", floor: 4 });
      assert.deepEqual(readRes.data["items"], [
        { sku: "MOD-A", quantity: 2, unitPrice: 99.5, giftWrap: true },
        { sku: "MOD-B", quantity: 5, unitPrice: 12.25, giftWrap: false }
      ]);

      const searchRes = await machine.search({
        bindingId: "ordersApi.searchOrders",
        criteria: { pageNumber: 0, pageSize: 10, filters: [] }
      });
      assert.equal(searchRes.ok, true);
      if (!searchRes.ok) return;
      assert.equal(searchRes.page.data.length, 1);
      assert.equal((searchRes.page.data[0]!["items"] as unknown[]).length, 2);

      // Transition replacing child rows atomically
      const replaced = await machine.dispatch({
        bindingId: "ordersApi.replaceOrderLines",
        targetId: created.id,
        expectedVersion: 1,
        payload: {
          note: "Updated lines",
          items: [
            { sku: "MOD-C", quantity: 1, unitPrice: 300, giftWrap: false },
            { sku: "MOD-D", quantity: 3, unitPrice: 45, giftWrap: true },
            { sku: "MOD-E", quantity: 10, unitPrice: 5, giftWrap: false }
          ]
        }
      });
      assert.equal(replaced.ok, true);

      const updatedChildRows = db
        .prepare(`SELECT * FROM "order_lines" WHERE "order_id" = ? ORDER BY "_row_idx" ASC`)
        .all(created.id) as Record<string, unknown>[];
      assert.equal(updatedChildRows.length, 3);
      assert.equal(updatedChildRows[2]!["sku"], "MOD-E");

      // Optimistic delete removes both child rows and parent row
      await store.delete("Order", created.id, 2);
      const remainingChildRows = db
        .prepare(`SELECT * FROM "order_lines" WHERE "order_id" = ?`)
        .all(created.id);
      assert.equal(remainingChildRows.length, 0);
      assert.equal(await store.load("Order", created.id), null);
      db.close();
    });

    it("generates Postgres 1:N childTables DDL and executes parameterized child-row CRUD in GenericPostgresJsonbStoreAdapter", async () => {
      const skeleton = compileFromMemory({
        moduleDoc: createOrderBackendManifest(),
        contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
      });

      const pgDdl = generatePostgresDdl(skeleton);
      const childDdl = pgDdl.find((s) =>
        s.includes('CREATE TABLE IF NOT EXISTS "public"."order_lines"')
      )!;
      assert.ok(childDdl);
      assert.equal(childDdl.includes('REFERENCES "public"."orders"("id") ON DELETE CASCADE'), true);

      // Stateful mock PgPool verifying child table SQL roundtrips
      const parentRows = new Map<string, Record<string, unknown>>();
      const childRowsByFk = new Map<string, Record<string, unknown>[]>();
      const executedQueries: string[] = [];

      const client: PgClientLike = {
        async query<TRow = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = []
        ): Promise<PgQueryResult<TRow>> {
          const run = async (): Promise<PgQueryResult<Record<string, unknown>>> => {
            executedQueries.push(sql.trim());
            if (sql.startsWith("BEGIN") || sql.startsWith("COMMIT") || sql.startsWith("ROLLBACK")) {
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes('INSERT INTO "public"."orders"') || sql.includes('INSERT INTO "orders"')) {
              const colMatch = /\(([^)]+)\)\s*VALUES/i.exec(sql);
              const colNames = (colMatch?.[1] ?? "")
                .split(",")
                .map((c) => c.trim().replace(/^"|"$/g, ""));
              const rowObj: Record<string, unknown> = { version: 1 };
              colNames.forEach((col, idx) => {
                if (idx < params.length) rowObj[col] = params[idx];
              });
              const id = String(rowObj["id"]);
              parentRows.set(id, rowObj);
              return { rows: [], rowCount: 1 };
            }
            if (sql.includes('DELETE FROM "public"."order_lines"') || sql.includes('DELETE FROM "order_lines"')) {
              const fk = String(params[0]);
              childRowsByFk.delete(fk);
              return { rows: [], rowCount: 1 };
            }
            if (sql.includes('INSERT INTO "public"."order_lines"') || sql.includes('INSERT INTO "order_lines"')) {
              const fk = String(params[0]);
              const list = childRowsByFk.get(fk) ?? [];
              list.push({
                order_id: fk,
                _row_idx: Number(params[1]),
                sku: params[2],
                quantity: Number(params[3]),
                unit_price: Number(params[4]),
                gift_wrap: Number(params[5])
              });
              childRowsByFk.set(fk, list);
              return { rows: [], rowCount: 1 };
            }
            if (
              sql.startsWith("SELECT") &&
              (sql.includes('FROM "public"."orders" WHERE "id" = $1') ||
                sql.includes('FROM "orders" WHERE "id" = $1'))
            ) {
              const row = parentRows.get(String(params[0]));
              return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
            }
            if (
              sql.startsWith("SELECT") &&
              (sql.includes('FROM "public"."order_lines" WHERE "order_id" = $1') ||
                sql.includes('FROM "order_lines" WHERE "order_id" = $1'))
            ) {
              const rows = childRowsByFk.get(String(params[0])) ?? [];
              return { rows, rowCount: rows.length };
            }
            if (sql.includes('DELETE FROM "public"."orders"') || sql.includes('DELETE FROM "orders"')) {
              const id = String(params[0]);
              const existed = parentRows.delete(id);
              return { rows: [], rowCount: existed ? 1 : 0 };
            }
            return { rows: [], rowCount: 0 };
          };
          return (await run()) as unknown as PgQueryResult<TRow>;
        },
        release() {}
      };
      const pool: PgPoolLike = {
        query: (sql, params) => client.query(sql, params),
        connect: async () => client
      };

      const pgUow = new PostgresUnitOfWorkAdapter(pool);
      const pgStore = new GenericPostgresJsonbStoreAdapter(pgUow, skeleton);

      await pgUow.executeAtomically(async () => {
        const payload: JsonObj = {
          id: "ord-pg-1",
          customerId: "cust-pg",
          status: "DRAFT",
          note: "PG test",
          shippingAddress: { postalCode: "3000", floor: 2 },
          items: [{ sku: "PG-1", quantity: 3, unitPrice: 15.5, giftWrap: true }]
        };
        const ver = await pgStore.save("Order", "ord-pg-1", null, payload, payload);
        assert.equal(ver, 1);
      });

      const loaded = await pgStore.load("Order", "ord-pg-1");
      assert.ok(loaded);
      assert.deepEqual(loaded.data["items"], [
        { sku: "PG-1", quantity: 3, unitPrice: 15.5, giftWrap: true }
      ]);

      await pgStore.delete("Order", "ord-pg-1", 1);
      assert.equal(childRowsByFk.has("ord-pg-1"), false);
      assert.equal(parentRows.has("ord-pg-1"), false);
    });
  });

  describe("2. Pass-1 Strict Structural YAML Key Validator (UNKNOWN_MANIFEST_PROPERTY)", () => {
    it("catches typos in BackendModule, FrontendModule, and RuleLibrary with Levenshtein 'did you mean' hints", () => {
      // 2a. Backend state node typo: froznFields -> frozenFields
      const badStateManifest = createOrderBackendManifest();
      ((badStateManifest["domain"] as JsonObj)["aggregates"] as JsonObj)["Order"] = {
        ...(((badStateManifest["domain"] as JsonObj)["aggregates"] as JsonObj)["Order"] as JsonObj),
        stateMachine: {
          stateField: "status",
          initial: "DRAFT",
          states: {
            DRAFT: {
              froznFields: ["customerId"],
              final: true
            }
          }
        }
      };

      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: badStateManifest,
            contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "UNKNOWN_MANIFEST_PROPERTY" &&
          err.message.includes("froznFields") &&
          err.message.includes("did you mean 'frozenFields'?")
      );

      // 2b. Backend transition typo: invaraints -> invariants
      const badTransitionManifest = createOrderBackendManifest();
      const draftState = (
        (
          (((badTransitionManifest["domain"] as JsonObj)["aggregates"] as JsonObj)[
            "Order"
          ] as JsonObj)["stateMachine"] as JsonObj
        )["states"] as JsonObj
      )["DRAFT"] as JsonObj;
      (draftState["on"] as JsonObj)["AUTO_ESCALATE"] = {
        target: "ESCALATED",
        invaraints: ["noteRequiredForEscalation"]
      };

      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: badTransitionManifest,
            contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "UNKNOWN_MANIFEST_PROPERTY" &&
          err.message.includes("did you mean 'invariants'?")
      );

      // 2c. Frontend fieldPolicy typo: visibelWhen -> visibleWhen
      const badFrontend: JsonObj = {
        usmVersion: "1.0",
        kind: "FrontendModule",
        module: "bad-fe",
        models: {
          Draft: {
            ephemeral: true,
            properties: {
              name: { type: "string" }
            }
          }
        },
        rules: {
          fieldPolicies: {
            "Draft.name": {
              visibelWhen: true
            }
          }
        },
        stateMachine: {
          initial: "home",
          states: { home: {} }
        },
        surfaces: {
          root: { id: "root", archetype: "form", model: "Draft" }
        }
      };

      assert.throws(
        () => compileFromMemory({ moduleDoc: badFrontend }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "UNKNOWN_MANIFEST_PROPERTY" &&
          err.message.includes("did you mean 'visibleWhen'?")
      );

      // 2d. RuleLibrary decisionTable typo: hitPolcy -> hitPolicy
      const badLib: JsonObj = {
        usmVersion: "1.0",
        kind: "RuleLibrary",
        library: "corp.rules",
        version: "1.0.0",
        decisionTables: {
          tierTable: {
            hitPolcy: "FIRST",
            inputs: [],
            returns: "string",
            rows: []
          }
        }
      };

      const manifestImportingBadLib = {
        ...createOrderBackendManifest(),
        ruleLibraries: { corp: { source: "./corp.rules.yaml" } }
      };
      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: manifestImportingBadLib,
            contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI },
            ruleLibraries: { corp: badLib }
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "UNKNOWN_MANIFEST_PROPERTY" &&
          err.message.includes("did you mean 'hitPolicy'?")
      );

      // 2e. childTables pointing to a scalar field instead of an array field -> INVALID_SCHEMA_REF
      const badChildTarget = createOrderBackendManifest();
      (((badChildTarget["outbound"] as JsonObj)["persistence"] as JsonObj)["Order"] as JsonObj)[
        "childTables"
      ] = {
        customerId: {
          table: "bad_lines",
          foreignKey: "order_id"
        }
      };
      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: badChildTarget,
            contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
      );
    });
  });

  describe("3. HTTP Ingress Hardening (413 Limits, 400 Invalid JSON, Idempotency-Key & Graceful Drain)", () => {
    it("enforces maxBodyBytes (413), clean 400 on bad JSON, SqliteIdempotencyStore replay/422 mismatch, and graceful drainAndClose", async () => {
      const skeleton = compileFromMemory({
        moduleDoc: createOrderBackendManifest(),
        contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
      });

      const db = new DatabaseSync(":memory:");
      for (const stmt of generateSchemaDdl(skeleton)) db.exec(stmt);

      const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const effects = new SqliteBackendLifecycleEffectAdapter(db, outbox);
      const ctx = new NodeBackendContextAdapter();

      let artificialDelayMs = 0;
      const origSave = store.save.bind(store);
      store.save = async (...args) => {
        if (artificialDelayMs > 0) {
          await new Promise((r) => setTimeout(r, artificialDelayMs));
        }
        return origSave(...args);
      };

      const machine = new SkeletonMachine(skeleton, {
        store,
        uow,
        effects,
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      const httpServer = new GenericOpenApiHttpAdapter(machine, ctx, {
        maxBodyBytes: 512,
        idempotencyStore: new SqliteIdempotencyStore(db)
      });
      const { baseUrl } = await httpServer.listen(0);

      try {
        // 3a. 413 PAYLOAD_TOO_LARGE + security headers
        const hugeRes = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customerId: "c1",
            note: "X".repeat(1200),
            shippingAddress: { postalCode: "8000", floor: 1 },
            items: []
          })
        });
        assert.equal(hugeRes.status, 413);
        assert.equal(hugeRes.headers.get("x-content-type-options"), "nosniff");
        assert.equal(hugeRes.headers.get("cache-control"), "no-store");
        const hugeProblem = (await hugeRes.json()) as JsonObj;
        assert.equal(hugeProblem["code"], "PAYLOAD_TOO_LARGE");

        // 3b. 400 INVALID_JSON_PAYLOAD on syntax error & non-object JSON
        const brokenJsonRes = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"customerId": "c1", broken'
        });
        assert.equal(brokenJsonRes.status, 400);
        assert.equal(((await brokenJsonRes.json()) as JsonObj)["code"], "INVALID_JSON_PAYLOAD");

        const arrayJsonRes = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "[1, 2, 3]"
        });
        assert.equal(arrayJsonRes.status, 400);
        assert.equal(((await arrayJsonRes.json()) as JsonObj)["code"], "INVALID_JSON_PAYLOAD");

        // 3c. Inbound Idempotency-Key deduplication & 422 payload mismatch
        const validOrderPayload = {
          customerId: "cust-idem",
          note: "First attempt",
          shippingAddress: { postalCode: "8001", floor: 2 },
          items: [{ sku: "S1", quantity: 1, unitPrice: 10, giftWrap: false }]
        };

        const firstPost = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-key-001",
            "x-usm-subject": "clara"
          },
          body: JSON.stringify(validOrderPayload)
        });
        assert.equal(firstPost.status, 201);
        assert.equal(firstPost.headers.get("x-idempotent-replay"), null);
        const firstBody = (await firstPost.json()) as JsonObj;

        // Exact retry with same Idempotency-Key -> replays cached 201 without creating a duplicate!
        const replayPost = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-key-001",
            "x-usm-subject": "clara"
          },
          body: JSON.stringify(validOrderPayload)
        });
        assert.equal(replayPost.status, 201);
        assert.equal(replayPost.headers.get("x-idempotent-replay"), "true");
        assert.equal(replayPost.headers.get("etag"), '"1"');
        const replayBody = (await replayPost.json()) as JsonObj;
        assert.equal(replayBody["id"], firstBody["id"]);

        const listAfterReplay = await fetch(`${baseUrl}/orders`);
        const page = (await listAfterReplay.json()) as { readonly totalCount: number };
        assert.equal(page.totalCount, 1);

        // Divergent payload with same Idempotency-Key -> 422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH
        const mismatchPost = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-key-001",
            "x-usm-subject": "clara"
          },
          body: JSON.stringify({ ...validOrderPayload, customerId: "DIFFERENT_CUSTOMER" })
        });
        assert.equal(mismatchPost.status, 422);
        assert.equal(
          ((await mismatchPost.json()) as JsonObj)["code"],
          "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"
        );

        // 3d. Graceful Drain: completes in-flight mutation while rejecting new traffic with 503
        artificialDelayMs = 90;
        const inFlightMutation = fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customerId: "cust-drain",
            shippingAddress: { postalCode: "9000", floor: 1 },
            items: [{ sku: "D1", quantity: 1, unitPrice: 20, giftWrap: false }]
          })
        });

        // Give the request 25ms to enter machine.dispatch
        await new Promise((r) => setTimeout(r, 25));

        const drainPromise = httpServer.drainAndClose(2_000);

        // While draining: /healthz is 200 (draining: true), /readyz is 503, and new route calls get 503 SERVICE_DRAINING
        const healthDuringDrain = await fetch(`${baseUrl}/healthz`);
        assert.equal(healthDuringDrain.status, 200);
        assert.equal(((await healthDuringDrain.json()) as JsonObj)["draining"], true);

        const readyDuringDrain = await fetch(`${baseUrl}/readyz`);
        assert.equal(readyDuringDrain.status, 503);

        const rejectedDuringDrain = await fetch(`${baseUrl}/orders`);
        assert.equal(rejectedDuringDrain.status, 503);
        assert.equal(((await rejectedDuringDrain.json()) as JsonObj)["code"], "SERVICE_DRAINING");

        const finishedInFlight = await inFlightMutation;
        assert.equal(finishedInFlight.status, 201);

        await drainPromise;
      } finally {
        await httpServer.close();
        db.close();
      }
    });
  });

  describe("4. Outbound Timeouts/Retries & Saga/Timer Dead-Letter Queue (DLQ)", () => {
    it("retries transient 503/429 upstream errors with exponential backoff, aborts on timeout, and fails fast on 400", async () => {
      const extOpenApi: JsonObj = {
        openapi: "3.1.0",
        info: { title: "Billing API", version: "1.0.0" },
        paths: {
          "/invoices": {
            post: {
              operationId: "issueInvoice",
              requestBody: {
                required: true,
                content: { "application/json": { schema: { type: "object" } } }
              },
              responses: {
                "200": {
                  description: "OK",
                  content: { "application/json": { schema: { type: "object" } } }
                }
              }
            }
          }
        }
      };

      const manifest: JsonObj = {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "billing-caller",
        contracts: { billingApi: { openapi: "./billing.yaml" } },
        domain: {
          aggregates: {
            Job: {
              schema: {
                properties: {
                  id: { type: "string" },
                  status: { type: "string" }
                }
              },
              stateMachine: {
                stateField: "status",
                initial: "DONE",
                states: { DONE: { final: true } }
              }
            }
          }
        },
        outbound: {
          externalPorts: {
            issueInvoicePort: {
              operation: "billingApi.issueInvoice"
            }
          }
        }
      };

      const skeleton = compileFromMemory({
        moduleDoc: manifest,
        contracts: { billingApi: extOpenApi }
      });

      // 4a. Transient 503 -> 429 -> 200 recovery preserving identical Idempotency-Key
      const seenIdempotencyKeys: string[] = [];
      let callCount = 0;
      const retryAdapter = new BackendExternalOpenApiAdapter(skeleton, {
        baseUrls: { billingApi: "https://billing.internal" },
        maxRetries: 2,
        retryBaseDelayMs: 5,
        timeoutMs: 1_000,
        fetchImpl: async (_input, init) => {
          callCount += 1;
          const hdrs = init?.headers as Record<string, string>;
          seenIdempotencyKeys.push(hdrs["Idempotency-Key"]!);
          if (callCount === 1) return new Response("Service Unavailable", { status: 503 });
          if (callCount === 2) return new Response("Rate Limited", { status: 429 });
          return new Response(JSON.stringify({ invoiceId: "INV-900" }), { status: 200 });
        }
      });

      const meta = {
        moduleId: "billing-caller",
        modelId: "Job",
        aggregateId: "job-1",
        version: 1,
        principalSubject: "alice",
        timestamp: "2026-12-21T12:00:00.000Z"
      };

      const okResp = (await retryAdapter.emit(
        "billingApi.issueInvoice",
        { amount: 100 },
        meta
      )) as JsonObj;
      assert.equal(callCount, 3);
      assert.equal(okResp["invoiceId"], "INV-900");
      assert.equal(new Set(seenIdempotencyKeys).size, 1);

      // 4b. Non-retryable 400 fails immediately after 1 attempt
      let badReqCalls = 0;
      const fastFailAdapter = new BackendExternalOpenApiAdapter(skeleton, {
        baseUrls: { billingApi: "https://billing.internal" },
        maxRetries: 3,
        retryBaseDelayMs: 5,
        fetchImpl: async () => {
          badReqCalls += 1;
          return new Response("Bad Request", { status: 400 });
        }
      });

      await assert.rejects(
        () => fastFailAdapter.emit("billingApi.issueInvoice", { amount: -1 }, meta),
        (err: unknown) =>
          err instanceof UpstreamExternalPortError &&
          err.attempts === 1 &&
          err.statusCode === 400
      );
      assert.equal(badReqCalls, 1);

      // 4c. AbortSignal.timeout aborts hung upstream and throws UpstreamExternalPortError after retries
      let timeoutCalls = 0;
      const timeoutAdapter = new BackendExternalOpenApiAdapter(skeleton, {
        baseUrls: { billingApi: "https://billing.internal" },
        timeoutMs: 25,
        maxRetries: 1,
        retryBaseDelayMs: 5,
        fetchImpl: async (_url, init) => {
          timeoutCalls += 1;
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason ?? new Error("Aborted"));
            });
          });
        }
      });

      await assert.rejects(
        () => timeoutAdapter.emit("billingApi.issueInvoice", { amount: 50 }, meta),
        (err: unknown) =>
          err instanceof UpstreamExternalPortError &&
          err.attempts === 2 &&
          err.message.includes("network/timeout failure after 2 attempt(s)")
      );
      assert.equal(timeoutCalls, 2);
    });

    it("quarantines poison timers and Saga outbox events into usm_dead_letters after maxAttempts and replays them once fixed", async () => {
      const orderSkeleton = compileFromMemory({
        moduleDoc: createOrderBackendManifest(),
        contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
      });

      // Downstream Saga consumer that rejects customerId === 'POISON_CUSTOMER' until allowPoisonFlag is cleared
      const auditConsumerManifest: JsonObj = {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "saga-consumer",
        domain: {
          aggregates: {
            LedgerEntry: {
              schema: {
                properties: {
                  id: { type: "string" },
                  customerId: { type: "string" },
                  status: { type: "string" }
                }
              },
              commands: {
                RecordEntry: {
                  schema: {
                    properties: { customerId: { type: "string" } }
                  }
                }
              },
              stateMachine: {
                stateField: "status",
                initial: "BOOKED",
                createCommand: {
                  command: "RecordEntry",
                  invariants: ["validCustomer"]
                },
                states: { BOOKED: { final: true } }
              }
            }
          }
        },
        rules: {
          invariants: {
            validCustomer: {
              errorKey: "ledger.poisonCustomer",
              assert: { "!==": [{ var: "entity.customerId" }, "POISON_CUSTOMER"] }
            }
          }
        },
        inbound: {
          eventBindings: {
            OrderCreated: {
              aggregate: "LedgerEntry",
              kind: "create",
              requestDelta: { include: ["customerId"] }
            }
          }
        },
        outbound: {
          persistence: {
            LedgerEntry: {
              table: "ledger_entries",
              camelToSnake: true,
              optimisticLockColumn: "version"
            }
          }
        }
      };

      const consumerSkeleton = compileFromMemory({ moduleDoc: auditConsumerManifest });

      const db = new DatabaseSync(":memory:");
      for (const stmt of generateSchemaDdl(orderSkeleton)) db.exec(stmt);
      for (const stmt of generateSchemaDdl(consumerSkeleton)) db.exec(stmt);

      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const lifecycle = new SqliteBackendLifecycleEffectAdapter(db, outbox);
      const orderCtx = new NodeBackendContextAdapter({
        subject: "alice",
        roles: ["USER"],
        claims: {}
      });
      const consumerCtx = new NodeBackendContextAdapter();

      const orderStore = new GenericSqliteJsonStoreAdapter(db, orderSkeleton);
      const orderMachine = new SkeletonMachine(orderSkeleton, {
        store: orderStore,
        uow,
        effects: lifecycle,
        context: orderCtx,
        extensions: new MapExtensionAdapter()
      });

      const consumerStore = new GenericSqliteJsonStoreAdapter(db, consumerSkeleton);
      let failConsumerSave = false;
      const origConsumerSave = consumerStore.save.bind(consumerStore);
      consumerStore.save = async (...args) => {
        if (failConsumerSave) {
          throw new Error("Simulated transient storage outage");
        }
        return origConsumerSave(...args);
      };

      const consumerMachine = new SkeletonMachine(consumerSkeleton, {
        store: consumerStore,
        uow,
        effects: outbox,
        context: consumerCtx,
        extensions: new MapExtensionAdapter()
      });

      const orchestrator = new UsmEventAndTimerOrchestrator(db, { maxAttempts: 3 });
      orchestrator
        .registerModule({
          machine: orderMachine,
          runAsSystemPrincipal: (p, fn) => orderCtx.runWithPrincipal(p, fn)
        })
        .registerModule({
          machine: consumerMachine,
          runAsSystemPrincipal: (p, fn) => consumerCtx.runWithPrincipal(p, fn)
        });

      // Create an order with note === "BLOCK_TIMER" (blocks timer escalation) while failConsumerSave = true (blocks Saga relay)
      failConsumerSave = true;
      const created = await orderMachine.dispatch({
        bindingId: "ordersApi.createOrder",
        payload: {
          customerId: "VALID_CUST",
          note: "BLOCK_TIMER",
          shippingAddress: { postalCode: "8000", floor: 1 },
          items: [{ sku: "X1", quantity: 1, unitPrice: 10, giftWrap: false }]
        }
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      const futureIso = new Date(Date.now() + 30 * 60_000).toISOString();

      // Attempts 1 and 2: fail & increment attempt_count, not yet in DLQ
      assert.equal(await orchestrator.processDueTimers(futureIso), 0);
      assert.equal(await orchestrator.relayOutboxEvents(futureIso), 0);
      assert.equal(orchestrator.listDeadLetters().length, 0);

      assert.equal(await orchestrator.processDueTimers(futureIso), 0);
      assert.equal(await orchestrator.relayOutboxEvents(futureIso), 0);
      assert.equal(orchestrator.listDeadLetters().length, 0);

      // Attempt 3: hits maxAttempts (3) -> quarantined into usm_dead_letters!
      assert.equal(await orchestrator.processDueTimers(futureIso), 0);
      assert.equal(await orchestrator.relayOutboxEvents(futureIso), 0);

      const deadLetters = orchestrator.listDeadLetters();
      assert.equal(deadLetters.length, 2);
      const timerDlq = deadLetters.find((d) => d.sourceKind === "timer")!;
      const outboxDlq = deadLetters.find((d) => d.sourceKind === "outbox")!;
      assert.equal(timerDlq.attempts, 3);
      assert.equal(timerDlq.errorCode, "INVARIANT_VIOLATION");
      assert.equal(outboxDlq.attempts, 3);
      assert.equal(outboxDlq.errorCode, "ADAPTER_EXCEPTION");

      // Subsequent worker polls skip quarantined items (no infinite loop!)
      assert.equal(await orchestrator.processDueTimers(futureIso), 0);
      assert.equal(await orchestrator.relayOutboxEvents(futureIso), 0);
      assert.equal(orchestrator.listDeadLetters().length, 2);

      // Fix both root causes: restore consumer storage AND update order note so timer invariant passes
      failConsumerSave = false;
      const unblocked = await orderMachine.dispatch({
        bindingId: "ordersApi.replaceOrderLines",
        targetId: created.id,
        expectedVersion: 1,
        payload: {
          note: "Cleared for escalation",
          items: [{ sku: "X1", quantity: 1, unitPrice: 10, giftWrap: false }]
        }
      });
      assert.equal(unblocked.ok, true);

      // Replay both dead letters -> both succeed and leave active DLQ!
      const replaySagaRes = await orchestrator.replayDeadLetter(outboxDlq.id);
      assert.equal(replaySagaRes.ok, true);

      const replayTimerRes = await orchestrator.replayDeadLetter(timerDlq.id);
      assert.equal(replayTimerRes.ok, true);
      if (replayTimerRes.ok) {
        assert.equal(replayTimerRes.data["status"], "ESCALATED");
      }

      assert.equal(orchestrator.listDeadLetters().length, 0);
      assert.equal(orchestrator.listDeadLetters({ includeReplayed: true }).length, 2);
      db.close();
    });
  });

  describe("5. Real-Time Backend -> Browser SSE Live-Push (GET /__usm/events)", () => {
    it("streams real-time HTTP and SLA-timer state mutations over text/event-stream and triggers browser live reload", async () => {
      const skeleton = compileFromMemory({
        moduleDoc: createOrderBackendManifest(),
        contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
      });

      const db = new DatabaseSync(":memory:");
      for (const stmt of generateSchemaDdl(skeleton)) db.exec(stmt);

      const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const lifecycle = new SqliteBackendLifecycleEffectAdapter(db, outbox);
      const ctx = new NodeBackendContextAdapter();
      const sseHub = new UsmSseLivePushHub();

      const machine = new SkeletonMachine(skeleton, {
        store,
        uow,
        effects: lifecycle,
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      const orchestrator = new UsmEventAndTimerOrchestrator(db, { sseHub });
      orchestrator.registerModule({
        machine,
        runAsSystemPrincipal: (p, fn) => ctx.runWithPrincipal(p, fn)
      });

      const httpServer = new GenericOpenApiHttpAdapter(machine, ctx, { sseHub });
      const { baseUrl } = await httpServer.listen(0);

      const abortController = new AbortController();
      const receivedEvents: JsonObj[] = [];

      try {
        // Connect real streaming HTTP SSE client to /__usm/events
        const sseRes = await fetch(`${baseUrl}/__usm/events`, {
          signal: abortController.signal
        });
        assert.equal(sseRes.status, 200);
        assert.equal(
          sseRes.headers.get("content-type"),
          "text/event-stream; charset=utf-8"
        );
        assert.equal(sseHub.connectedClientCount(), 1);

        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const streamPump = (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const frames = buffer.split("\n\n");
              buffer = frames.pop() ?? "";
              for (const frame of frames) {
                const dataLine = frame
                  .split("\n")
                  .find((line) => line.startsWith("data: "));
                if (dataLine) {
                  receivedEvents.push(JSON.parse(dataLine.slice("data: ".length)) as JsonObj);
                }
              }
            }
          } catch {
            // aborted on cleanup
          }
        })();

        // 1. Trigger HTTP create mutation
        const createRes = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customerId: "cust-sse",
            note: "Ready for timer",
            shippingAddress: { postalCode: "8000", floor: 1 },
            items: [{ sku: "SSE-1", quantity: 1, unitPrice: 50, giftWrap: false }]
          })
        });
        assert.equal(createRes.status, 201);
        const createdOrder = (await createRes.json()) as JsonObj;

        // 2. Trigger background SLA timer mutation -> must ALSO push SSE event to browser!
        const futureIso = new Date(Date.now() + 30 * 60_000).toISOString();
        const fired = await orchestrator.processDueTimers(futureIso);
        assert.equal(fired, 1);

        // Wait briefly for stream chunks to flush
        for (let i = 0; i < 20 && receivedEvents.length < 2; i++) {
          await new Promise((r) => setTimeout(r, 15));
        }

        assert.equal(receivedEvents.length, 2);
        assert.equal(receivedEvents[0]!["source"], "http");
        assert.equal(receivedEvents[0]!["aggregateId"], createdOrder["id"]);
        assert.equal(receivedEvents[0]!["state"], "DRAFT");
        assert.equal(receivedEvents[1]!["source"], "timer");
        assert.equal(receivedEvents[1]!["aggregateId"], createdOrder["id"]);
        assert.equal(receivedEvents[1]!["state"], "ESCALATED");

        abortController.abort();
        await streamPump;

        // 3. Verify bootBrowserFrontendApp wires EventSource mutation listener to reloadCurrentRoute
        const feSkeleton = compileFromMemory({
          moduleDoc: {
            usmVersion: "1.0",
            kind: "FrontendModule",
            module: "sse-fe",
            contracts: { ordersApi: { openapi: "./orders.yaml" } },
            models: {
              OrderPage: {
                ephemeral: true,
                properties: {
                  totalElements: { type: "integer" }
                }
              }
            },
            stateMachine: {
              initial: "list",
              states: {
                list: {
                  entry: [
                    {
                      invoke: "ordersApi.searchOrders",
                      outputTo: "OrderPage"
                    }
                  ]
                }
              }
            },
            routes: [{ path: "/orders", state: "list" }],
            surfaces: {
              root: { id: "root", archetype: "detail", model: "OrderPage" }
            }
          },
          contracts: { ordersApi: ORDER_WITH_LINES_OPENAPI }
        });

        let searchFetches = 0;
        const listeners = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();
        let sourceClosed = false;
        const fakeEventSource: LiveEventSourceLike = {
          addEventListener(type, fn) {
            const arr = listeners.get(type) ?? [];
            arr.push(fn);
            listeners.set(type, arr);
          },
          close() {
            sourceClosed = true;
          }
        };

        const minimalMountEl = {
          innerHTML: "",
          appendChild() {},
          replaceChildren() {},
          addEventListener() {},
          removeEventListener() {},
          querySelector() {
            return null;
          },
          querySelectorAll() {
            return [];
          }
        } as unknown as HTMLElement;

        // Stub minimal document for WebDomDesignSystemAdapter in headless Node
        const prevDoc = (globalThis as Record<string, unknown>)["document"];
        (globalThis as Record<string, unknown>)["document"] = {
          createElement: () => ({
            className: "",
            style: {},
            dataset: {},
            setAttribute() {},
            appendChild() {},
            replaceChildren() {},
            addEventListener() {}
          }),
          createTextNode: (t: string) => ({ textContent: t })
        };

        try {
          const booted = await bootBrowserFrontendApp({
            mountElement: minimalMountEl,
            baseUrl: "http://usm.local",
            eventSourceFactory: () => fakeEventSource,
            fetchImpl: async (input) => {
              const u = String(input);
              if (u.endsWith("/__usm/skeleton.json")) {
                return new Response(JSON.stringify(feSkeleton), { status: 200 });
              }
              searchFetches += 1;
              return new Response(JSON.stringify({ totalElements: searchFetches }), {
                status: 200
              });
            }
          });

          assert.equal(searchFetches, 1);

          // Simulate incoming SSE mutation push -> triggers automatic route reload!
          for (const fn of listeners.get("mutation") ?? []) {
            fn({ data: JSON.stringify(receivedEvents[1]) });
          }
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(searchFetches, 2);

          booted.dispose();
          assert.equal(sourceClosed, true);
        } finally {
          if (prevDoc === undefined) {
            delete (globalThis as Record<string, unknown>)["document"];
          } else {
            (globalThis as Record<string, unknown>)["document"] = prevDoc;
          }
        }
      } finally {
        abortController.abort();
        await httpServer.close();
        db.close();
      }
    });
  });
});
