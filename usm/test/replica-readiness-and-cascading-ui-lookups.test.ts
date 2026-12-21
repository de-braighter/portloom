import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  GenericOpenApiKafkaConsumerAdapter,
  GenericPostgresJsonbStoreAdapter,
  GenericSqliteJsonStoreAdapter,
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
  UsmProductionHost,
  WebDomDesignSystemAdapter,
  compileFromMemory,
  createServerlessStudioRuntime,
  generateSchemaDdl,
  type JsonObj,
  type KafkaConsumerTransportPort,
  type KafkaDeliveredRecord,
  type KafkaSubscriptionHandle,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult
} from "../src/index.js";

// --- Lightweight Headless Mini-DOM for exercising WebDomDesignSystemAdapter ---
class MiniNode {
  public children: MiniNode[] = [];
  public textContent = "";
  constructor(public readonly nodeName: string) {}
  appendChild(child: MiniNode): MiniNode {
    this.children.push(child);
    return child;
  }
}

class MiniElement extends MiniNode {
  public id = "";
  public className = "";
  public type = "";
  public value = "";
  public placeholder = "";
  public disabled = false;
  public selected = false;
  public checked = false;
  public rows = 0;
  public min = "";
  public max = "";
  public step = "";
  public style: Record<string, string> = {};
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<() => void>>();

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(event: string, fn: () => void): void {
    const arr = this.listeners.get(event) ?? [];
    arr.push(fn);
    this.listeners.set(event, arr);
  }
  trigger(event: string): void {
    for (const fn of this.listeners.get(event) ?? []) fn();
  }
  replaceChildren(...nodes: MiniNode[]): void {
    this.children = [...nodes];
  }
  focus(): void {}
  findByAttr(attrName: string, attrVal: string): MiniElement | null {
    if (this.attrs.get(attrName) === attrVal) return this;
    for (const c of this.children) {
      if (c instanceof MiniElement) {
        const hit = c.findByAttr(attrName, attrVal);
        if (hit) return hit;
      }
    }
    return null;
  }
  findById(targetId: string): MiniElement | null {
    if (this.id === targetId) return this;
    for (const c of this.children) {
      if (c instanceof MiniElement) {
        const hit = c.findById(targetId);
        if (hit) return hit;
      }
    }
    return null;
  }
  querySelector(selector: string): MiniElement | null {
    const m = /^\[data-usm-focus-key="(.+)"\]$/.exec(selector);
    if (m) return this.findByAttr("data-usm-focus-key", m[1]!);
    return null;
  }
}

function createMiniDocument(): { readonly doc: Document; readonly root: MiniElement } {
  const root = new MiniElement("div");
  const docStub = {
    activeElement: null,
    createElement: (tag: string) => new MiniElement(tag.toLowerCase()),
    createTextNode: (txt: string) => {
      const n = new MiniNode("#text");
      n.textContent = txt;
      return n;
    }
  };
  return { doc: docStub as unknown as Document, root };
}

const CASCADING_CONTRACTS: Readonly<Record<string, JsonObj>> = {
  masterDataEvents: {
    openapi: "3.1.0",
    info: { title: "Versioned Master-Data Kafka Contracts", version: "1.0.0" },
    components: {
      schemas: {
        OrgUnitMessage: {
          type: "object",
          required: ["id", "name", "sourceVersion"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            parentOrgId: { type: "string" },
            sourceVersion: { type: "integer" }
          }
        },
        TeamMessage: {
          type: "object",
          required: ["id", "name", "orgUnitId", "sourceVersion"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            orgUnitId: { type: "string" },
            sourceVersion: { type: "integer" }
          }
        },
        EmployeeMessage: {
          type: "object",
          required: ["id", "teamId", "displayName", "sourceVersion"],
          properties: {
            id: { type: "string" },
            teamId: { type: "string" },
            displayName: { type: "string" },
            sourceVersion: { type: "integer" }
          }
        }
      }
    }
  },
  ordersApi: {
    openapi: "3.1.0",
    info: { title: "Orders & Read-Only Master-Data Lookup API", version: "1.0.0" },
    paths: {
      "/api/masterdata/orgunits": {
        get: {
          operationId: "lookupOrgUnits",
          responses: {
            "200": {
              description: "OrgUnits",
              content: { "application/json": { schema: { type: "object" } } }
            }
          }
        }
      },
      "/api/masterdata/teams": {
        get: {
          operationId: "lookupTeams",
          responses: {
            "200": {
              description: "Teams",
              content: { "application/json": { schema: { type: "object" } } }
            }
          }
        }
      },
      "/api/masterdata/employees": {
        get: {
          operationId: "lookupEmployees",
          responses: {
            "200": {
              description: "Employees",
              content: { "application/json": { schema: { type: "object" } } }
            }
          }
        }
      },
      "/api/orders": {
        get: {
          operationId: "searchOrders",
          responses: {
            "200": {
              description: "Orders",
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
                "application/json": {
                  schema: { $ref: "#/components/schemas/OrderResource" }
                }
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
          required: ["title", "orgUnitId", "teamId", "assigneeId"],
          properties: {
            title: { type: "string" },
            orgUnitId: { type: "string" },
            teamId: { type: "string" },
            assigneeId: { type: "string" }
          }
        },
        OrderResource: {
          type: "object",
          required: ["id", "status", "title", "orgUnitId", "teamId", "assigneeId"],
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["OPEN"] },
            title: { type: "string" },
            orgUnitId: { type: "string" },
            teamId: { type: "string" },
            assigneeId: { type: "string" },
            assigneeName: { type: "string", readOnly: true }
          }
        }
      }
    }
  }
};

function buildBackendWithReplicaLookups(): JsonObj {
  return {
    usmVersion: "1.0",
    kind: "BackendModule",
    module: "replica-ops-orders-backend",
    contracts: {
      masterDataEvents: { openapi: "masterdata.openapi.yaml" },
      ordersApi: { openapi: "orders.openapi.yaml" }
    },
    referenceModels: {
      OrgUnit: {
        $fromSchema: "masterDataEvents#/components/schemas/OrgUnitMessage",
        hierarchy: { parentField: "parentOrgId" },
        kafkaReplica: {
          topic: "hr.orgunits.v1",
          table: "ref_org_units",
          versionField: "sourceVersion",
          readinessGate: true
        }
      },
      Team: {
        $fromSchema: "masterDataEvents#/components/schemas/TeamMessage",
        relations: {
          orgUnit: { localField: "orgUnitId", targetModel: "OrgUnit" }
        },
        kafkaReplica: {
          topic: "hr.teams.v1",
          table: "ref_teams",
          versionField: "sourceVersion",
          readinessGate: true
        }
      },
      Employee: {
        $fromSchema: "masterDataEvents#/components/schemas/EmployeeMessage",
        relations: {
          team: { localField: "teamId", targetModel: "Team" }
        },
        kafkaReplica: {
          topic: "hr.employees.v1",
          table: "ref_employees",
          versionField: "sourceVersion",
          indexes: ["displayName"],
          readinessGate: true
        }
      }
    },
    domain: {
      aggregates: {
        Order: {
          schema: { $fromSchema: "ordersApi#/components/schemas/OrderResource" },
          relations: {
            assignee: {
              localField: "assigneeId",
              targetModel: "Employee",
              hydrateFields: { displayName: "assigneeName" }
            }
          },
          commands: {
            CreateOrder: { $fromOperation: "ordersApi.createOrder" }
          },
          stateMachine: {
            stateField: "status",
            initial: "OPEN",
            createCommand: { command: "CreateOrder" },
            states: {
              OPEN: { final: true }
            }
          }
        }
      }
    },
    inbound: {
      openapiBindings: {
        "ordersApi.lookupOrgUnits": { referenceModel: "OrgUnit", kind: "search" },
        "ordersApi.lookupTeams": { referenceModel: "Team", kind: "search" },
        "ordersApi.lookupEmployees": { referenceModel: "Employee", kind: "search" },
        "ordersApi.searchOrders": { aggregate: "Order", kind: "search" },
        "ordersApi.createOrder": { aggregate: "Order", kind: "create" }
      }
    },
    outbound: {
      persistence: {
        Order: { table: "orders", idStrategy: "uuidv7" }
      }
    }
  };
}

function buildFrontendWithCascadingLookups(): JsonObj {
  return {
    usmVersion: "1.0",
    kind: "FrontendModule",
    module: "cascading-order-cockpit",
    contracts: {
      ordersApi: { openapi: "orders.openapi.yaml" }
    },
    models: {
      CreateOrderDraft: {
        $fromOperation: "ordersApi.createOrder",
        ephemeral: true,
        delta: {
          semantics: {
            orgUnitId: {
              kind: "lookup",
              searchPort: "ordersApi.lookupOrgUnits",
              displayField: "name",
              valueField: "id"
            },
            teamId: {
              kind: "lookup",
              searchPort: "ordersApi.lookupTeams",
              displayField: "name",
              valueField: "id",
              dependsOn: {
                "orgUnitId:subtreeOf": "orgUnitId"
              }
            },
            assigneeId: {
              kind: "autocomplete",
              searchPort: "ordersApi.lookupEmployees",
              displayField: "displayName",
              valueField: "id",
              searchParam: "displayName:like",
              minChars: 2,
              limit: 10,
              dependsOn: {
                teamId: "teamId"
              }
            }
          }
        }
      },
      OrderView: {
        $fromSchema: "ordersApi#/components/schemas/OrderResource"
      }
    },
    stateMachine: {
      initial: "creating",
      states: {
        creating: {
          entry: [{ invoke: "ordersApi.searchOrders" }],
          on: {
            SUBMIT_ORDER: {
              invoke: "ordersApi.createOrder",
              inputFrom: "CreateOrderDraft",
              outputTo: "OrderView",
              onSuccess: {
                target: "creating",
                notify: { level: "success", key: "order.created" }
              }
            }
          }
        }
      }
    },
    routes: [{ path: "/orders/new", state: "creating" }],
    surfaces: {
      root: {
        id: "CascadingOrderWorkspace",
        archetype: "Workspace",
        regions: {
          primary: {
            id: "createForm",
            archetype: "Form",
            model: "CreateOrderDraft",
            triggers: [{ intent: "SUBMIT_ORDER", role: "primary" }]
          },
          detail: {
            id: "orderList",
            archetype: "Collection",
            bindPort: "ordersApi.searchOrders",
            uiDelta: { columns: ["title", "assigneeName", "status"] }
          }
        }
      }
    }
  };
}

describe("Kafka Replica Ops (Monotonic-Version-Guard + Cold-Start Readiness Gate) & Cascading Frontend Master-Data Lookups", () => {
  it("1) enforces compile-time proofs for versionField, read-only referenceModel HTTP bindings, and UI semantics.dependsOn", () => {
    const feSkel = compileFromMemory({
      moduleDoc: buildFrontendWithCascadingLookups(),
      contracts: CASCADING_CONTRACTS
    });
    // All 3 lookup/autocomplete searchPorts MUST be auto-registered in Frontend adapterPlans.openapiCalls!
    assert.ok(feSkel.adapterPlans.openapiCalls?.["ordersApi.lookupOrgUnits"]);
    assert.ok(feSkel.adapterPlans.openapiCalls?.["ordersApi.lookupTeams"]);
    assert.ok(feSkel.adapterPlans.openapiCalls?.["ordersApi.lookupEmployees"]);

    // Negative 1: Unknown versionField on kafkaReplica
    assert.throws(
      () => {
        const badBe = buildBackendWithReplicaLookups();
        (
          ((badBe["referenceModels"] as JsonObj)["Employee"] as JsonObj)[
            "kafkaReplica"
          ] as JsonObj
        )["versionField"] = "nonExistentVer";
        compileFromMemory({ moduleDoc: badBe, contracts: CASCADING_CONTRACTS });
      },
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
    );

    // Negative 2: Mutating HTTP binding (delete) on a read-only referenceModel
    assert.throws(
      () => {
        const badBe = buildBackendWithReplicaLookups();
        ((badBe["inbound"] as JsonObj)["openapiBindings"] as JsonObj)[
          "ordersApi.lookupEmployees"
        ] = {
          referenceModel: "Employee",
          kind: "delete"
        };
        compileFromMemory({ moduleDoc: badBe, contracts: CASCADING_CONTRACTS });
      },
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "PORT_CONTRACT_MISMATCH"
    );

    // Negative 3: semantics.dependsOn referencing non-existent sibling field on UIModel
    assert.throws(
      () => {
        const badFe = buildFrontendWithCascadingLookups();
        const sems = (
          (((badFe["models"] as JsonObj)["CreateOrderDraft"] as JsonObj)["delta"] as JsonObj)[
            "semantics"
          ] as JsonObj
        );
        (sems["teamId"] as JsonObj)["dependsOn"] = { orgUnitId: "typoParentField" };
        compileFromMemory({ moduleDoc: badFe, contracts: CASCADING_CONTRACTS });
      },
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
    );
  });

  it("2) absorbs out-of-order Kafka master-data events via Monotonic-Version-Guard across SQLite, Postgres & InMemory", async () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildBackendWithReplicaLookups(),
      contracts: CASCADING_CONTRACTS
    });

    const db = new DatabaseSync(":memory:");
    for (const stmt of generateSchemaDdl(skeleton)) db.exec(stmt);

    const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
    const uow = new SqliteUnitOfWorkAdapter(db);
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const lifecycle = new SqliteBackendLifecycleEffectAdapter(db, outbox);
    const ctx = new NodeBackendContextAdapter();
    const machine = new SkeletonMachine(skeleton, {
      store,
      uow,
      effects: lifecycle,
      context: ctx,
      extensions: new MapExtensionAdapter()
    });

    const broker = new InMemoryKafkaBroker(2);
    const consumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, ctx, {
      dltProducer: broker
    });
    await consumer.start(broker);

    // 1. Arrive v5 FIRST
    await broker.sendBatch([
      {
        topic: "hr.employees.v1",
        key: "emp-1",
        value: JSON.stringify({
          id: "emp-1",
          teamId: "TEAM-CURRENT",
          displayName: "Anna v5",
          sourceVersion: 5
        }),
        headers: {}
      }
    ]);

    // 2. Arrive STALE out-of-order replay v3 (must be ignored without DLQ!)
    await broker.sendBatch([
      {
        topic: "hr.employees.v1",
        key: "emp-1",
        value: JSON.stringify({
          id: "emp-1",
          teamId: "TEAM-STALE",
          displayName: "Anna STALE v3",
          sourceVersion: 3
        }),
        headers: {}
      }
    ]);

    const afterStale = await store.load("Employee", "emp-1");
    assert.equal(afterStale?.data["displayName"], "Anna v5");
    assert.equal(afterStale?.data["teamId"], "TEAM-CURRENT");
    assert.equal(afterStale?.data["sourceVersion"], 5);
    assert.equal(broker.readTopic("hr.employees.v1.DLT").length, 0);

    // 3. Arrive newer v6 -> updates cleanly!
    await broker.sendBatch([
      {
        topic: "hr.employees.v1",
        key: "emp-1",
        value: JSON.stringify({
          id: "emp-1",
          teamId: "TEAM-V6",
          displayName: "Anna v6",
          sourceVersion: 6
        }),
        headers: {}
      }
    ]);
    const afterV6 = await store.load("Employee", "emp-1");
    assert.equal(afterV6?.data["displayName"], "Anna v6");
    assert.equal(afterV6?.data["sourceVersion"], 6);
    db.close();

    // 4. Verify PostgreSQL ON CONFLICT DO UPDATE ... WHERE EXCLUDED."source_version" >= ... SQL & 0-row stale return
    const pgSqls: string[] = [];
    const mockPgClient: PgClientLike = {
      async query<TRow>(sql: string): Promise<PgQueryResult<TRow>> {
        pgSqls.push(sql);
        // Simulate stale WHERE condition matching 0 rows
        return { rows: [], rowCount: 0 };
      },
      release() {}
    };
    const pgPool: PgPoolLike = {
      connect: async () => mockPgClient,
      query: mockPgClient.query.bind(mockPgClient)
    };
    const pgStore = new GenericPostgresJsonbStoreAdapter(
      new PostgresUnitOfWorkAdapter(pgPool),
      skeleton
    );
    const stalePgVer = await pgStore.upsert("Employee", "emp-1", {
      id: "emp-1",
      teamId: "TEAM-STALE",
      displayName: "Stale",
      sourceVersion: 2
    });
    assert.equal(stalePgVer, 0);
    assert.ok(
      pgSqls[0]?.includes(
        `WHERE "ref_employees"."source_version" IS NULL OR (EXCLUDED."source_version" IS NOT NULL AND EXCLUDED."source_version" >= "ref_employees"."source_version")`
      )
    );

    // 5. Verify InMemoryStateStoreAdapter monotonic version guard parity
    const memStore = new InMemoryStateStoreAdapter(skeleton);
    assert.equal(
      await memStore.upsert("Employee", "emp-1", {
        id: "emp-1",
        teamId: "T5",
        displayName: "Anna v5",
        sourceVersion: 5
      }),
      1
    );
    assert.equal(
      await memStore.upsert("Employee", "emp-1", {
        id: "emp-1",
        teamId: "T3",
        displayName: "Anna v3",
        sourceVersion: 3
      }),
      0
    );
    assert.equal((await memStore.load("Employee", "emp-1"))?.data["displayName"], "Anna v5");
  });

  it("3) gates /readyz with 503 NOT_READY during Kafka cold-start catch-up and flips to 200 READY at high-watermark", async () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildBackendWithReplicaLookups(),
      contracts: CASCADING_CONTRACTS
    });

    const db = new DatabaseSync(":memory:");
    for (const stmt of generateSchemaDdl(skeleton)) db.exec(stmt);

    const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
    const uow = new SqliteUnitOfWorkAdapter(db);
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const lifecycle = new SqliteBackendLifecycleEffectAdapter(db, outbox);
    const ctx = new NodeBackendContextAdapter();
    const machine = new SkeletonMachine(skeleton, {
      store,
      uow,
      effects: lifecycle,
      context: ctx,
      extensions: new MapExtensionAdapter()
    });

    // Simulate a real async streaming Kafka consumer transport where boot end-offsets exist
    // BEFORE subscribe() delivers the backlog asynchronously!
    let deliverAsyncRecord!: (rec: KafkaDeliveredRecord) => Promise<void>;
    const stagedStreamingTransport: KafkaConsumerTransportPort = {
      async getEndOffsets() {
        return {
          "hr.orgunits.v1": { 0: 1 },
          "hr.teams.v1": { 0: 1 },
          "hr.employees.v1": { 0: 1, 1: 1 } // 2 partitions waiting!
        };
      },
      async subscribe(_topics, _group, onRecord): Promise<KafkaSubscriptionHandle> {
        deliverAsyncRecord = onRecord;
        return { stop: async () => {} };
      }
    };

    const kafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, ctx);
    // Before start(): readiness status must report not ready!
    assert.equal(kafkaConsumer.getReplicaReadinessStatus().ready, false);

    const host = new UsmProductionHost({
      machine,
      contextAdapter: ctx,
      securityMode: "explicit-insecure-local-dev",
      kafkaConsumer: {
        adapter: kafkaConsumer,
        transport: stagedStreamingTransport
      }
    });

    const { baseUrl } = await host.start(0);
    try {
      // Liveness /healthz is 200 UP immediately, while /readyz MUST be 503 NOT_READY!
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);

      const readyBefore = await fetch(`${baseUrl}/readyz`);
      assert.equal(readyBefore.status, 503);
      const readyBeforeJson = (await readyBefore.json()) as {
        status: string;
        checks: readonly { name: string; ready: boolean; detail: string }[];
      };
      assert.equal(readyBeforeJson.status, "NOT_READY");
      assert.ok(readyBeforeJson.checks[0]?.detail.includes("hr.employees.v1[p0 0/1]"));

      // Stream 3 of the 4 required boot records -> still lagging on hr.employees.v1[p1 0/1]!
      const nowIso = new Date().toISOString();
      await deliverAsyncRecord({
        topic: "hr.orgunits.v1",
        partition: 0,
        offset: "0",
        key: "ORG-CH",
        value: JSON.stringify({ id: "ORG-CH", name: "Post CH", sourceVersion: 1 }),
        headers: {},
        timestamp: nowIso
      });
      await deliverAsyncRecord({
        topic: "hr.teams.v1",
        partition: 0,
        offset: "0",
        key: "TEAM-A",
        value: JSON.stringify({
          id: "TEAM-A",
          name: "Team Alpha",
          orgUnitId: "ORG-CH",
          sourceVersion: 1
        }),
        headers: {},
        timestamp: nowIso
      });
      await deliverAsyncRecord({
        topic: "hr.employees.v1",
        partition: 0,
        offset: "0",
        key: "emp-1",
        value: JSON.stringify({
          id: "emp-1",
          teamId: "TEAM-A",
          displayName: "Anna",
          sourceVersion: 1
        }),
        headers: {},
        timestamp: nowIso
      });

      const readyMid = await fetch(`${baseUrl}/readyz`);
      assert.equal(readyMid.status, 503);

      // Stream final high-watermark record on hr.employees.v1 partition 1 -> /readyz flips to 200 READY!
      await deliverAsyncRecord({
        topic: "hr.employees.v1",
        partition: 1,
        offset: "0",
        key: "emp-2",
        value: JSON.stringify({
          id: "emp-2",
          teamId: "TEAM-A",
          displayName: "Beat",
          sourceVersion: 1
        }),
        headers: {},
        timestamp: nowIso
      });

      const readyAfter = await fetch(`${baseUrl}/readyz`);
      assert.equal(readyAfter.status, 200);
      const readyAfterJson = (await readyAfter.json()) as { status: string };
      assert.equal(readyAfterJson.status, "READY");
    } finally {
      await host.gracefulShutdown(1000);
      db.close();
    }
  });

  it("4) drives 3-level cascading master-data lookups, server-side autocomplete, and transitive parent-change reset across DOM, Studio & MCP", async () => {
    const studio = createServerlessStudioRuntime({
      contracts: CASCADING_CONTRACTS,
      backendModules: [buildBackendWithReplicaLookups()],
      frontendModule: buildFrontendWithCascadingLookups()
    });

    try {
      const beMachine = studio.backendMachines.get("replica-ops-orders-backend")!;

      // Seed Org-Tree (Region Mitte -> Zentrum Bern, plus Region Ost), Teams & Employees into Backend referenceModels
      for (const org of [
        { id: "ORG-MITTE", name: "Region Mitte", sourceVersion: 1 },
        { id: "ORG-BERN", name: "Zentrum Bern", parentOrgId: "ORG-MITTE", sourceVersion: 1 },
        { id: "ORG-OST", name: "Region Ost", sourceVersion: 1 }
      ]) {
        await beMachine.dispatch({
          bindingId: "replica.upsert::OrgUnit",
          targetId: org.id,
          payload: org
        });
      }

      for (const team of [
        { id: "TEAM-MITTE-STAB", name: "Stab Mitte", orgUnitId: "ORG-MITTE", sourceVersion: 1 },
        { id: "TEAM-BERN-1", name: "Team Bern Zustellung", orgUnitId: "ORG-BERN", sourceVersion: 1 },
        { id: "TEAM-OST-1", name: "Team Zürich Ost", orgUnitId: "ORG-OST", sourceVersion: 1 }
      ]) {
        await beMachine.dispatch({
          bindingId: "replica.upsert::Team",
          targetId: team.id,
          payload: team
        });
      }

      for (const emp of [
        { id: "emp-anna", teamId: "TEAM-BERN-1", displayName: "Anna Meier", sourceVersion: 1 },
        { id: "emp-anton", teamId: "TEAM-BERN-1", displayName: "Anton Berger", sourceVersion: 1 },
        { id: "emp-reto", teamId: "TEAM-BERN-1", displayName: "Reto Wyss", sourceVersion: 1 },
        { id: "emp-anna-ost", teamId: "TEAM-OST-1", displayName: "Anna Ostschweiz", sourceVersion: 1 }
      ]) {
        await beMachine.dispatch({
          bindingId: "replica.upsert::Employee",
          targetId: emp.id,
          payload: emp
        });
      }

      const { doc, root } = createMiniDocument();
      const domAdapter = new WebDomDesignSystemAdapter({
        doc,
        machine: studio.frontendMachine,
        store: studio.frontendStore,
        projector: studio.projector,
        effects: studio.frontendEffects,
        autocompleteDebounceMs: 0
      });
      const unmount = domAdapter.mount(root as unknown as HTMLElement);

      await studio.router.navigate("/orders/new");
      await new Promise((r) => setTimeout(r, 15));

      // Step 1: Before choosing orgUnitId, teamId & assigneeId are blocked by missing parent!
      const teamSelectBefore = root.findById("usm-input-CreateOrderDraft-teamId")!;
      assert.equal(teamSelectBefore.disabled, true);

      const mcpBlocked = await studio.mcpAgent.handleJsonRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "usm_list_lookup_options",
          arguments: { model: "CreateOrderDraft", field: "teamId" }
        }
      });
      assert.equal(
        ((mcpBlocked?.result as JsonObj)?.["structuredContent"] as JsonObj)?.["errorCode"],
        "MISSING_PARENT_SELECTION"
      );

      // Step 2: Select orgUnitId = "ORG-MITTE" -> unlocks teamId and loads recursive subtree teams (Stab Mitte + Team Bern Zustellung, NOT Zürich!)
      await studio.frontendMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: { model: "CreateOrderDraft", patch: { orgUnitId: "ORG-MITTE" } }
      });
      await new Promise((r) => setTimeout(r, 15));

      const teamSelectAfter = root.findById("usm-input-CreateOrderDraft-teamId")!;
      assert.equal(teamSelectAfter.disabled, false);
      const teamOptionValues = teamSelectAfter.children
        .filter((c): c is MiniElement => c instanceof MiniElement)
        .map((o) => o.value)
        .filter(Boolean);
      assert.deepEqual(teamOptionValues.sort(), ["TEAM-BERN-1", "TEAM-MITTE-STAB"]);

      // Step 3: Select teamId = "TEAM-BERN-1" -> unlocks assigneeId autocomplete!
      await studio.frontendMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: { model: "CreateOrderDraft", patch: { teamId: "TEAM-BERN-1" } }
      });
      await new Promise((r) => setTimeout(r, 10));

      // Type "an" into the autocomplete search input -> server-side filters TEAM-BERN-1 + displayName:like=an (Anna Meier & Anton Berger, NOT Reto Wyss or Anna Ostschweiz!)
      const autoSearchInput = root.findByAttr(
        "data-usm-autocomplete-input",
        "CreateOrderDraft.assigneeId"
      )!;
      assert.equal(autoSearchInput.disabled, false);
      autoSearchInput.value = "an";
      autoSearchInput.trigger("input");
      await new Promise((r) => setTimeout(r, 15));

      const autoSelect = root.findByAttr(
        "data-usm-autocomplete-select",
        "CreateOrderDraft.assigneeId"
      )!;
      const empMatches = autoSelect.children
        .filter((c): c is MiniElement => c instanceof MiniElement)
        .map((o) => o.value)
        .filter(Boolean);
      assert.deepEqual(empMatches.sort(), ["emp-anna", "emp-anton"]);

      // Verify MCP Agent autocomplete tool returns the exact same server-filtered options!
      const mcpEmpLookup = await studio.mcpAgent.handleJsonRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "usm_list_lookup_options",
          arguments: { model: "CreateOrderDraft", field: "assigneeId", query: "Anna" }
        }
      });
      const mcpOpts = (
        ((mcpEmpLookup?.result as JsonObj)?.["structuredContent"] as JsonObj)?.[
          "options"
        ] as readonly { value: string; label: string }[]
      );
      assert.deepEqual(mcpOpts, [{ value: "emp-anna", label: "Anna Meier" }]);

      // Select assigneeId = "emp-anna"
      await studio.frontendMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: {
          model: "CreateOrderDraft",
          patch: { assigneeId: "emp-anna", title: "Eilauftrag Bern" }
        }
      });

      // Step 4: Transitive Cascading Reset! Changing root orgUnitId from "ORG-MITTE" to "ORG-OST"
      // MUST automatically clear BOTH teamId ("") AND assigneeId ("")!
      await studio.frontendMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: { model: "CreateOrderDraft", patch: { orgUnitId: "ORG-OST" } }
      });
      const draftAfterParentChange = studio.frontendStore.getSnapshot().bundle[
        "CreateOrderDraft"
      ] as JsonObj;
      assert.equal(draftAfterParentChange["orgUnitId"], "ORG-OST");
      assert.equal(draftAfterParentChange["teamId"], "");
      assert.equal(draftAfterParentChange["assigneeId"], "");

      // Now select TEAM-OST-1 & emp-anna-ost and submit full-stack order!
      await studio.frontendMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: {
          model: "CreateOrderDraft",
          patch: { teamId: "TEAM-OST-1", assigneeId: "emp-anna-ost" }
        }
      });
      const submitRes = await studio.frontendMachine.dispatch({ bindingId: "SUBMIT_ORDER" });
      assert.equal(submitRes.ok, true);

      const createdOrderView = studio.frontendStore.getSnapshot().bundle["OrderView"] as JsonObj;
      assert.equal(createdOrderView["assigneeId"], "emp-anna-ost");
      assert.equal(createdOrderView["assigneeName"], "Anna Ostschweiz");

      unmount();
    } finally {
      studio.dispose();
    }
  });
});
