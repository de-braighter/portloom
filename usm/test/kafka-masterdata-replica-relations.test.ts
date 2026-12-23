import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  GenericOpenApiHttpAdapter,
  GenericOpenApiKafkaConsumerAdapter,
  GenericPostgresJsonbStoreAdapter,
  GenericSqliteJsonStoreAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryKafkaBroker,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  PostgresUnitOfWorkAdapter,
  SkeletonCompileError,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  compileFromMemory,
  generatePostgresDdl,
  generateSchemaDdl,
  type JsonObj,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult
} from "../src/index.js";

const ENTERPRISE_CONTRACTS: Readonly<Record<string, JsonObj>> = {
  masterDataApi: {
    openapi: "3.1.0",
    info: { title: "Enterprise HR & Org Master Data Kafka Stream", version: "1.0.0" },
    components: {
      schemas: {
        EmployeeMasterMessage: {
          type: "object",
          required: ["id", "teamId", "lastName", "displayName", "active"],
          properties: {
            id: { type: "string" },
            teamId: { type: "string" },
            lastName: { type: "string" },
            displayName: { type: "string" },
            active: { type: "boolean" },
            // Irrelevant HR fields that MUST be stripped by referenceModels.Employee.delta.include!
            salaryBand: { type: "string" },
            costCenter: { type: "string" },
            privatePhone: { type: "string" }
          }
        }
      }
    }
  },
  ordersApi: {
    openapi: "3.1.0",
    info: { title: "Team Workbasket Orders API", version: "1.0.0" },
    paths: {
      "/orders": {
        get: {
          operationId: "searchOrders",
          responses: {
            "200": {
              description: "Paged Orders",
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
        }
      }
    },
    components: {
      schemas: {
        CreateOrderRequest: {
          type: "object",
          required: ["orderNumber", "assignedEmployeeId", "totalAmount"],
          properties: {
            id: { type: "string" },
            orderNumber: { type: "string" },
            assignedEmployeeId: { type: "string" },
            totalAmount: { type: "number" }
          }
        },
        OrderResource: {
          type: "object",
          required: ["id", "orderNumber", "assignedEmployeeId", "totalAmount", "status"],
          properties: {
            id: { type: "string" },
            orderNumber: { type: "string" },
            assignedEmployeeId: { type: "string" },
            assigneeName: { type: "string", readOnly: true },
            assigneeLastName: { type: "string", readOnly: true },
            assigneeTeamId: { type: "string", readOnly: true },
            totalAmount: { type: "number" },
            status: { type: "string", enum: ["OPEN", "DONE"] },
            _actions: { type: "array", items: { type: "string" } },
            _version: { type: "integer" }
          }
        }
      }
    }
  }
};

function buildTeamOrdersManifest(): JsonObj {
  return {
    usmVersion: "1.0",
    kind: "BackendModule",
    module: "team-orders-service",
    contracts: {
      masterDataApi: { openapi: "./masterdata.openapi.yaml" },
      ordersApi: {
        openapi: "./orders.openapi.yaml",
        affordanceField: "_actions",
        versionField: "_version"
      }
    },
    referenceModels: {
      Employee: {
        description: "Slim read-only Kafka replica of HR Employee -> Team assignment",
        $fromSchema: "masterDataApi#/components/schemas/EmployeeMasterMessage",
        delta: {
          include: ["id", "teamId", "lastName", "displayName", "active"]
        },
        kafkaReplica: {
          topic: "tapas.masterdata.employees.v1",
          consumerGroup: "team-orders-ref-cg",
          table: "ref_employees",
          keyFrom: "id",
          camelToSnake: true,
          indexes: ["teamId", "lastName"]
        }
      }
    },
    domain: {
      aggregates: {
        Order: {
          schema: {
            $fromSchema: "ordersApi#/components/schemas/OrderResource",
            delta: { exclude: ["_actions", "_version"] }
          },
          relations: {
            assignee: {
              localField: "assignedEmployeeId",
              targetModel: "Employee",
              hydrateFields: {
                displayName: "assigneeName",
                lastName: "assigneeLastName",
                teamId: "assigneeTeamId"
              }
            }
          },
          commands: {
            CreateOrder: { $fromOperation: "ordersApi.createOrder" }
          },
          stateMachine: {
            stateField: "status",
            initial: "OPEN",
            createCommand: {
              command: "CreateOrder",
              loadContext: {
                emp: {
                  model: "Employee",
                  idFrom: "command.assignedEmployeeId"
                }
              },
              invariants: ["assigneeMustBeActive"]
            },
            states: {
              OPEN: { final: true },
              DONE: { final: true }
            }
          }
        }
      }
    },
    rules: {
      invariants: {
        assigneeMustBeActive: {
          field: "assignedEmployeeId",
          errorKey: "order.assignee.inactive",
          assert: { "===": [{ var: "context.emp.active" }, true] }
        }
      }
    },
    inbound: {
      openapiBindings: {
        "ordersApi.createOrder": { aggregate: "Order", kind: "create" },
        "ordersApi.getOrder": { aggregate: "Order", kind: "read" },
        "ordersApi.searchOrders": { aggregate: "Order", kind: "search" }
      }
    },
    outbound: {
      persistence: {
        Order: {
          table: "orders",
          idStrategy: "assigned",
          camelToSnake: true,
          optimisticLockColumn: "version",
          auditColumns: true
        }
      }
    }
  };
}

describe("Strategy B: Kafka Master-Data Replicas (referenceModels) & SQL LEFT JOIN Relations (20,000+ Scale)", () => {
  it("1) statically validates referenceModels.indexes and relations.* at compile time and emits slim indexed DDL", () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildTeamOrdersManifest(),
      contracts: ENTERPRISE_CONTRACTS
    });

    const sqliteDdl = generateSchemaDdl(skeleton);
    const pgDdl = generatePostgresDdl(skeleton);

    const refTableDdl = sqliteDdl.find((s) =>
      s.startsWith('CREATE TABLE IF NOT EXISTS "ref_employees"')
    )!;
    assert.ok(refTableDdl);
    // Slim Delta projection: salary_band, cost_center, private_phone MUST NOT exist on ref_employees!
    assert.equal(refTableDdl.includes('"salary_band"'), false);
    assert.equal(refTableDdl.includes('"cost_center"'), false);
    assert.equal(refTableDdl.includes('"team_id"'), true);
    assert.equal(refTableDdl.includes('"last_name"'), true);

    // Virtual hydrated fields MUST NOT create duplicate physical columns on "orders"!
    const ordersTableDdl = sqliteDdl.find((s) =>
      s.startsWith('CREATE TABLE IF NOT EXISTS "orders"')
    )!;
    assert.equal(ordersTableDdl.includes('"assignee_name"'), false);
    assert.equal(ordersTableDdl.includes('"assignee_team_id"'), false);

    // Indexes on ref_employees (team_id, last_name) AND FK index on orders (assigned_employee_id) in SQLite & Postgres!
    for (const ddlList of [sqliteDdl, pgDdl]) {
      assert.equal(
        ddlList.some((s) => s.includes('"idx_ref_employees_team_id"')),
        true
      );
      assert.equal(
        ddlList.some((s) => s.includes('"idx_ref_employees_last_name"')),
        true
      );
      assert.equal(
        ddlList.some((s) => s.includes('"idx_orders_assigned_employee_id"')),
        true
      );
    }

    // Compile-time error if hydrateFields references a field excluded from referenceModel
    const badHydrateDoc = buildTeamOrdersManifest();
    (
      (
        (((badHydrateDoc["domain"] as JsonObj)["aggregates"] as JsonObj)["Order"] as JsonObj)[
          "relations"
        ] as JsonObj
      )["assignee"] as JsonObj
    )["hydrateFields"] = {
      salaryBand: "leakedSalary" // excluded by Employee.delta.include!
    };

    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: badHydrateDoc,
          contracts: ENTERPRISE_CONTRACTS
        }),
      (err: unknown) =>
        err instanceof SkeletonCompileError &&
        err.code === "UNKNOWN_VAR_PATH" &&
        err.message.includes("salaryBand")
    );
  });

  it("2) filters, sorts, paginates, and hydrates 'all orders of Team A' across 20,500+ master-data rows with live Kafka team reorg & tombstones", async () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildTeamOrdersManifest(),
      contracts: ENTERPRISE_CONTRACTS
    });

    const db = new DatabaseSync(":memory:");
    for (const stmt of generateSchemaDdl(skeleton)) db.exec(stmt);

    const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
    const uow = new SqliteUnitOfWorkAdapter(db);
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const effects = new SqliteBackendLifecycleEffectAdapter(db, outbox);
    const ctx = new NodeBackendContextAdapter({
      subject: "dispatcher",
      roles: ["DISPATCHER"],
      claims: {}
    });

    const machine = new SkeletonMachine(skeleton, {
      store,
      uow,
      effects,
      context: ctx,
      extensions: new MapExtensionAdapter()
    });

    const broker = new InMemoryKafkaBroker(4);
    const kafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, ctx, {
      dltProducer: broker
    });
    await kafkaConsumer.start(broker);

    const httpServer = new GenericOpenApiHttpAdapter(machine, ctx);
    const { baseUrl } = await httpServer.listen(0);

    try {
      // 1. Bulk-populate 20,500 background employees across 50 teams (verifying 20k+ join index speed!)
      db.exec("BEGIN IMMEDIATE");
      const bulkStmt = db.prepare(
        `INSERT INTO "ref_employees" ("id", "team_id", "last_name", "display_name", "active", "version")
         VALUES (?, ?, ?, ?, 1, 1)`
      );
      for (let i = 1; i <= 20_500; i++) {
        const teamNo = (i % 48) + 2; // TEAM-2 .. TEAM-49
        bulkStmt.run(
          `EMP-BG-${i}`,
          `TEAM-${teamNo}`,
          `Staffer${String(i).padStart(5, "0")}`,
          `Employee ${i}`
        );
      }
      db.exec("COMMIT");

      // 2. Stream our featured TEAM-A, TEAM-B, and INACTIVE employees via live Kafka OpenAPI Messages!
      await broker.sendBatch([
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-ZUE",
          value: JSON.stringify({
            id: "EMP-ZUE",
            teamId: "TEAM-A",
            lastName: "Zuercher",
            displayName: "Zoe Zuercher",
            active: true,
            salaryBand: "CONFIDENTIAL-B9",
            costCenter: "CC-900"
          }),
          headers: {}
        },
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-BRU",
          value: JSON.stringify({
            id: "EMP-BRU",
            teamId: "TEAM-A",
            lastName: "Brunner",
            displayName: "Anna Brunner",
            active: true,
            salaryBand: "CONFIDENTIAL-B8"
          }),
          headers: {}
        },
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-AMM",
          value: JSON.stringify({
            id: "EMP-AMM",
            teamId: "TEAM-A",
            lastName: "Ammann",
            displayName: "Lukas Ammann",
            active: true
          }),
          headers: {}
        },
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-KEL",
          value: JSON.stringify({
            id: "EMP-KEL",
            teamId: "TEAM-A",
            lastName: "Keller",
            displayName: "Marco Keller",
            active: true
          }),
          headers: {}
        },
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-TEAM-B",
          value: JSON.stringify({
            id: "EMP-TEAM-B",
            teamId: "TEAM-B",
            lastName: "Baumann",
            displayName: "Beat Baumann",
            active: true
          }),
          headers: {}
        },
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-INACTIVE",
          value: JSON.stringify({
            id: "EMP-INACTIVE",
            teamId: "TEAM-A",
            lastName: "Retired",
            displayName: "Rolf Retired",
            active: false
          }),
          headers: {}
        }
      ]);

      // Verify loadContext works seamlessly against referenceModels.Employee (rejects inactive employee!)
      const inactiveOrderRes = await fetch(`${baseUrl}/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "ORD-BLOCKED",
          orderNumber: "B-000",
          assignedEmployeeId: "EMP-INACTIVE",
          totalAmount: 100
        })
      });
      assert.equal(inactiveOrderRes.status, 422);

      // 3. Create 4 orders in TEAM-A, 1 order in TEAM-B, and 30 orders across the 20,500 background employees
      const featuredOrders = [
        { id: "ORD-1", orderNumber: "A-101", assignedEmployeeId: "EMP-ZUE", totalAmount: 500 },
        { id: "ORD-2", orderNumber: "A-102", assignedEmployeeId: "EMP-BRU", totalAmount: 750 },
        { id: "ORD-3", orderNumber: "A-103", assignedEmployeeId: "EMP-AMM", totalAmount: 300 },
        { id: "ORD-4", orderNumber: "A-104", assignedEmployeeId: "EMP-KEL", totalAmount: 900 },
        { id: "ORD-B1", orderNumber: "B-201", assignedEmployeeId: "EMP-TEAM-B", totalAmount: 450 }
      ];
      for (const ord of featuredOrders) {
        const res = await fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(ord)
        });
        assert.equal(res.status, 201);
        const createdJson = (await res.json()) as JsonObj;
        // Immediate 201 response already hydrates assigneeName & assigneeTeamId!
        assert.equal(typeof createdJson["assigneeName"], "string");
      }
      for (let i = 1; i <= 30; i++) {
        await machine.dispatch({
          bindingId: "ordersApi.createOrder",
          payload: {
            id: `ORD-BG-${i}`,
            orderNumber: `BG-${i}`,
            assignedEmployeeId: `EMP-BG-${i * 500}`,
            totalAmount: 100 + i
          }
        });
      }

      // 4. Query: "Give me all orders of TEAM-A sorted by employee lastName ASC" (Paged: pageSize=2)
      const t0 = performance.now();
      const page0Res = await fetch(
        `${baseUrl}/orders?assignee.teamId=TEAM-A&sortBy=assignee.lastName&sortDirection=ASC&pageNumber=0&pageSize=2`
      );
      const queryMs = performance.now() - t0;
      assert.equal(page0Res.status, 200);
      const page0 = (await page0Res.json()) as {
        readonly totalCount: number;
        readonly data: readonly JsonObj[];
      };

      assert.equal(queryMs < 150, true, `Expected indexed 20.5k LEFT JOIN < 150ms, took ${queryMs}ms`);
      assert.equal(page0.totalCount, 4);
      assert.deepEqual(
        page0.data.map((o) => ({
          id: o["id"],
          assigneeLastName: o["assigneeLastName"],
          assigneeName: o["assigneeName"],
          assigneeTeamId: o["assigneeTeamId"]
        })),
        [
          {
            id: "ORD-3",
            assigneeLastName: "Ammann",
            assigneeName: "Lukas Ammann",
            assigneeTeamId: "TEAM-A"
          },
          {
            id: "ORD-2",
            assigneeLastName: "Brunner",
            assigneeName: "Anna Brunner",
            assigneeTeamId: "TEAM-A"
          }
        ]
      );

      const page1Res = await fetch(
        `${baseUrl}/orders?assignee.teamId=TEAM-A&sortBy=assignee.lastName&sortDirection=ASC&pageNumber=1&pageSize=2`
      );
      const page1 = (await page1Res.json()) as {
        readonly totalCount: number;
        readonly data: readonly JsonObj[];
      };
      assert.equal(page1.totalCount, 4);
      assert.deepEqual(
        page1.data.map((o) => o["assigneeLastName"]),
        ["Keller", "Zuercher"]
      );

      // 5. LIVE REORGANIZATION on Kafka Compacted Topic: Anna Brunner moves from TEAM-A -> TEAM-B!
      await broker.sendBatch([
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-BRU",
          value: JSON.stringify({
            id: "EMP-BRU",
            teamId: "TEAM-B",
            lastName: "Brunner",
            displayName: "Anna Brunner (Team Lead B)",
            active: true
          }),
          headers: {}
        }
      ]);

      // Without touching "orders": TEAM-A drops from 4 -> 3 orders, TEAM-B grows from 1 -> 2 orders!
      const teamAAfterReorg = (await (
        await fetch(`${baseUrl}/orders?assignee.teamId=TEAM-A`)
      ).json()) as { readonly totalCount: number };
      assert.equal(teamAAfterReorg.totalCount, 3);

      // Also test filtering & sorting via hydrated alias (?assigneeTeamId=TEAM-B&sortBy=assigneeLastName)
      const teamBAfterReorg = (await (
        await fetch(
          `${baseUrl}/orders?assigneeTeamId=TEAM-B&sortBy=assigneeLastName&sortDirection=ASC`
        )
      ).json()) as { readonly totalCount: number; readonly data: readonly JsonObj[] };
      assert.equal(teamBAfterReorg.totalCount, 2);
      assert.deepEqual(
        teamBAfterReorg.data.map((o) => ({
          id: o["id"],
          assigneeName: o["assigneeName"],
          assigneeTeamId: o["assigneeTeamId"]
        })),
        [
          {
            id: "ORD-B1",
            assigneeName: "Beat Baumann",
            assigneeTeamId: "TEAM-B"
          },
          {
            id: "ORD-2",
            assigneeName: "Anna Brunner (Team Lead B)",
            assigneeTeamId: "TEAM-B"
          }
        ]
      );

      // 6. Kafka Compacted-Topic TOMBSTONE (`value: ""`) deletes retired replica record cleanly without crashing LEFT JOIN!
      await broker.sendBatch([
        {
          topic: "tapas.masterdata.employees.v1",
          key: "EMP-KEL",
          value: "",
          headers: {}
        }
      ]);
      assert.equal(await store.load("Employee", "EMP-KEL"), null);

      // ORD-4 itself still loads safely via LEFT JOIN (with unhydrated assignee fields)
      const ord4AfterTombstone = await fetch(`${baseUrl}/orders/ORD-4`);
      assert.equal(ord4AfterTombstone.status, 200);
      assert.equal(((await ord4AfterTombstone.json()) as JsonObj)["id"], "ORD-4");
    } finally {
      await kafkaConsumer.stop();
      await httpServer.close();
      db.close();
    }
  });

  it("3) generates parameterized PostgreSQL LEFT JOIN + ON CONFLICT DO UPDATE SQL and satisfies InMemory parity", async () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildTeamOrdersManifest(),
      contracts: ENTERPRISE_CONTRACTS
    });

    // 3a. InMemory parity (used by Serverless Browser Studio)
    const memStore = new InMemoryStateStoreAdapter(skeleton);
    await memStore.upsert("Employee", "E1", {
      id: "E1",
      teamId: "TEAM-A",
      lastName: "Zeta",
      displayName: "Zara Zeta",
      active: true
    });
    await memStore.upsert("Employee", "E2", {
      id: "E2",
      teamId: "TEAM-A",
      lastName: "Alpha",
      displayName: "Alex Alpha",
      active: true
    });
    const memMachine = new SkeletonMachine(skeleton, {
      store: memStore,
      uow: new ImmediateUnitOfWorkAdapter(),
      effects: { async emit() { return {}; } },
      context: new NodeBackendContextAdapter(),
      extensions: new MapExtensionAdapter()
    });
    await memMachine.dispatch({
      bindingId: "ordersApi.createOrder",
      payload: { id: "O1", orderNumber: "1", assignedEmployeeId: "E1", totalAmount: 10 }
    });
    await memMachine.dispatch({
      bindingId: "ordersApi.createOrder",
      payload: { id: "O2", orderNumber: "2", assignedEmployeeId: "E2", totalAmount: 20 }
    });
    const memSearch = await memMachine.search({
      bindingId: "ordersApi.searchOrders",
      criteria: {
        filters: [{ field: "assignee.teamId", op: "eq", value: "TEAM-A" }],
        sortBy: "assignee.lastName",
        sortDirection: "ASC"
      }
    });
    assert.equal(memSearch.ok, true);
    if (memSearch.ok) {
      assert.deepEqual(
        memSearch.page.data.map((d) => d["assigneeName"]),
        ["Alex Alpha", "Zara Zeta"]
      );
    }

    // 3b. PostgreSQL SQL generation check (ON CONFLICT DO UPDATE + LEFT JOIN + qualified ORDER BY)
    const pgQueries: string[] = [];
    const client: PgClientLike = {
      async query<TRow = Record<string, unknown>>(sql: string): Promise<PgQueryResult<TRow>> {
        pgQueries.push(sql.replace(/\s+/g, " ").trim());
        if (sql.includes("COUNT(*)")) {
          return { rows: [{ cnt: 1 } as unknown as TRow], rowCount: 1 };
        }
        if (sql.startsWith("SELECT")) {
          return {
            rows: [
              {
                id: "O2",
                order_number: "2",
                assigned_employee_id: "E2",
                total_amount: 20,
                status: "OPEN",
                version: 1,
                __hyd__assigneeName: "Alex Alpha",
                __hyd__assigneeLastName: "Alpha",
                __hyd__assigneeTeamId: "TEAM-A"
              } as unknown as TRow
            ],
            rowCount: 1
          };
        }
        return { rows: [{ ver: 2 } as unknown as TRow], rowCount: 1 };
      },
      release() {}
    };
    const pool: PgPoolLike = {
      query: (sql) => client.query(sql),
      connect: async () => client
    };
    const pgUow = new PostgresUnitOfWorkAdapter(pool);
    const pgStore = new GenericPostgresJsonbStoreAdapter(pgUow, skeleton);

    const ver = await pgStore.upsert("Employee", "E2", {
      id: "E2",
      teamId: "TEAM-A",
      lastName: "Alpha",
      displayName: "Alex Alpha",
      active: true
    });
    assert.equal(ver, 2);
    assert.equal(
      pgQueries.some(
        (q) =>
          q.includes('INSERT INTO "public"."ref_employees"') &&
          q.includes('ON CONFLICT ("id") DO UPDATE SET')
      ),
      true
    );

    const pgPage = await pgStore.search("Order", {
      filters: [{ field: "assignee.teamId", op: "eq", value: "TEAM-A" }],
      sortBy: "assignee.lastName",
      sortDirection: "ASC",
      pageNumber: 0,
      pageSize: 20
    });
    assert.equal(pgPage.totalCount, 1);
    assert.equal(pgPage.data[0]?.data["assigneeName"], "Alex Alpha");
    assert.equal(
      pgQueries.some(
        (q) =>
          q.includes('LEFT JOIN "public"."ref_employees" AS "_rel_assignee" ON "orders"."assigned_employee_id" = "_rel_assignee"."id"') &&
          q.includes('WHERE "_rel_assignee"."team_id" = $1') &&
          q.includes('ORDER BY "_rel_assignee"."last_name" ASC, "orders"."id" ASC LIMIT $2 OFFSET $3')
      ),
      true
    );
  });
});
