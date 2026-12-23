import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  DeterministicContextAdapter,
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
  RecordingEffectAdapter,
  SkeletonCompileError,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  compileFromMemory,
  generateSchemaDdl,
  type JsonObj,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult
} from "../src/index.js";

const DEEP_MASTERDATA_CONTRACTS: Readonly<Record<string, JsonObj>> = {
  masterDataEvents: {
    openapi: "3.1.0",
    info: { title: "Enterprise Org-Tree, Team, Employee & Temporal Tariff Kafka Contracts", version: "1.0.0" },
    components: {
      schemas: {
        OrgUnitMasterMessage: {
          type: "object",
          required: ["id", "name", "regionCode"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            parentOrgId: { type: "string" },
            regionCode: { type: "string" }
          }
        },
        TeamMasterMessage: {
          type: "object",
          required: ["id", "name", "orgUnitId"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            orgUnitId: { type: "string" }
          }
        },
        EmployeeMasterMessage: {
          type: "object",
          required: ["id", "teamId", "displayName", "costCenter", "active"],
          properties: {
            id: { type: "string" },
            teamId: { type: "string" },
            displayName: { type: "string" },
            costCenter: { type: "string" },
            active: { type: "boolean" }
          }
        },
        TariffMasterMessage: {
          type: "object",
          required: ["id", "tariffCode", "rateChf", "validFrom"],
          properties: {
            id: { type: "string" },
            tariffCode: { type: "string" },
            rateChf: { type: "number" },
            validFrom: { type: "string" },
            validTo: { type: "string" }
          }
        }
      }
    }
  },
  ordersApi: {
    openapi: "3.1.0",
    info: { title: "Org-Scoped & Temporally Governed Orders API", version: "1.0.0" },
    paths: {
      "/api/orders": {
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
                "application/json": {
                  schema: { $ref: "#/components/schemas/OrderResource" }
                }
              }
            }
          }
        }
      },
      "/api/orders/{id}": {
        get: {
          operationId: "getOrder",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Order",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/OrderResource" }
                }
              }
            }
          }
        },
        patch: {
          operationId: "amendApprovedOrder",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AmendApprovedRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "Amended",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/OrderResource" }
                }
              }
            }
          }
        },
        delete: {
          operationId: "deleteOrder",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Deleted",
              content: { "application/json": { schema: { type: "object" } } }
            }
          }
        }
      },
      "/api/orders/{id}/approve": {
        post: {
          operationId: "approveOrder",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { type: "object", properties: { comment: { type: "string" } } }
              }
            }
          },
          responses: {
            "200": {
              description: "Approved",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/OrderResource" }
                }
              }
            }
          }
        }
      },
      "/api/orders/{id}/history": {
        get: {
          operationId: "getOrderHistory",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Audit History",
              content: { "application/json": { schema: { type: "object" } } }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        CreateOrderRequest: {
          type: "object",
          required: ["title", "assigneeId", "tariffCode", "orderDate"],
          properties: {
            title: { type: "string" },
            assigneeId: { type: "string" },
            tariffCode: { type: "string" },
            orderDate: { type: "string" }
          }
        },
        AmendApprovedRequest: {
          type: "object",
          properties: {
            title: { type: "string" },
            approvedCostCenter: { type: "string" },
            lockedTariffRate: { type: "number" }
          }
        },
        OrderResource: {
          type: "object",
          required: ["id", "status", "title", "assigneeId", "tariffCode", "orderDate"],
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["SUBMITTED", "APPROVED"] },
            title: { type: "string" },
            assigneeId: { type: "string" },
            tariffCode: { type: "string" },
            orderDate: { type: "string" },
            // Live multi-hop & temporal LEFT JOIN hydrated fields (virtual!)
            assigneeName: { type: "string", readOnly: true },
            assigneeTeamName: { type: "string", readOnly: true },
            assigneeOrgName: { type: "string", readOnly: true },
            liveTariffRate: { type: "number", readOnly: true },
            // Persisted regulatory snapshot fields frozen on APPROVE!
            approvedCostCenter: { type: "string" },
            approvedTeamId: { type: "string" },
            lockedTariffRate: { type: "number" },
            approvalComment: { type: "string" },
            _actions: { type: "array", items: { type: "string" }, readOnly: true },
            _version: { type: "integer", readOnly: true }
          }
        }
      }
    }
  }
};

function buildDeepMasterDataModule(overrides?: (doc: JsonObj) => void): JsonObj {
  const doc: JsonObj = {
    usmVersion: "1.0",
    kind: "BackendModule",
    module: "deep-masterdata-orders",
    contracts: {
      masterDataEvents: { openapi: "masterdata.openapi.yaml" },
      ordersApi: {
        openapi: "orders.openapi.yaml",
        affordanceField: "_actions",
        versionField: "_version"
      }
    },
    referenceModels: {
      OrgUnit: {
        $fromSchema: "masterDataEvents#/components/schemas/OrgUnitMasterMessage",
        hierarchy: {
          parentField: "parentOrgId"
        },
        kafkaReplica: {
          topic: "hr.masterdata.orgunits.v1",
          table: "ref_org_units",
          indexes: ["regionCode"]
        }
      },
      Team: {
        $fromSchema: "masterDataEvents#/components/schemas/TeamMasterMessage",
        relations: {
          orgUnit: {
            localField: "orgUnitId",
            targetModel: "OrgUnit"
          }
        },
        kafkaReplica: {
          topic: "hr.masterdata.teams.v1",
          table: "ref_teams"
        }
      },
      Employee: {
        $fromSchema: "masterDataEvents#/components/schemas/EmployeeMasterMessage",
        relations: {
          team: {
            localField: "teamId",
            targetModel: "Team"
          }
        },
        kafkaReplica: {
          topic: "hr.masterdata.employees.v1",
          table: "ref_employees"
        }
      },
      Tariff: {
        $fromSchema: "masterDataEvents#/components/schemas/TariffMasterMessage",
        temporal: {
          keyField: "tariffCode",
          validFromField: "validFrom",
          validToField: "validTo"
        },
        kafkaReplica: {
          topic: "pricing.masterdata.tariffs.v1",
          table: "ref_tariffs"
        }
      }
    },
    domain: {
      aggregates: {
        Order: {
          schema: {
            $fromSchema: "ordersApi#/components/schemas/OrderResource"
          },
          relations: {
            assignee: {
              localField: "assigneeId",
              targetModel: "Employee",
              hydrateFields: {
                displayName: "assigneeName",
                "team.name": "assigneeTeamName",
                "team.orgUnit.name": "assigneeOrgName"
              }
            },
            tariff: {
              localField: "tariffCode",
              targetModel: "Tariff",
              effectiveAtField: "orderDate",
              hydrateFields: {
                rateChf: "liveTariffRate"
              }
            }
          },
          commands: {
            CreateOrder: { $fromOperation: "ordersApi.createOrder" },
            ApproveOrder: { $fromOperation: "ordersApi.approveOrder" },
            AmendApproved: { $fromOperation: "ordersApi.amendApprovedOrder" }
          },
          stateMachine: {
            stateField: "status",
            initial: "SUBMITTED",
            createCommand: {
              command: "CreateOrder",
              loadContext: {
                assignee: {
                  model: "Employee",
                  idFrom: "command.assigneeId"
                },
                tariff: {
                  model: "Tariff",
                  idFrom: "command.tariffCode",
                  asOfFrom: "command.orderDate"
                }
              },
              invariants: ["assigneeMustBeActive"]
            },
            states: {
              SUBMITTED: {
                on: {
                  APPROVE: {
                    command: "ApproveOrder",
                    target: "APPROVED",
                    loadContext: {
                      assignee: {
                        model: "Employee",
                        idFrom: "entity.assigneeId"
                      },
                      tariff: {
                        model: "Tariff",
                        idFrom: "entity.tariffCode",
                        asOfFrom: "entity.orderDate"
                      }
                    },
                    patchDelta: {
                      rename: { comment: "approvalComment" }
                    },
                    captureSnapshot: {
                      approvedCostCenter: "assignee.costCenter",
                      approvedTeamId: "assignee.teamId",
                      lockedTariffRate: "tariff.rateChf"
                    }
                  }
                }
              },
              APPROVED: {
                frozenFields: ["approvedCostCenter", "approvedTeamId", "lockedTariffRate"],
                on: {
                  AMEND: {
                    command: "AmendApproved",
                    target: "APPROVED"
                  }
                }
              }
            }
          }
        }
      }
    },
    rules: {
      invariants: {
        assigneeMustBeActive: {
          field: "assigneeId",
          errorKey: "order.assignee.inactive",
          assert: { "==": [{ var: "context.assignee.active" }, true] }
        }
      },
      rowPolicies: {
        Order: {
          bypassRoles: ["ADMIN"],
          onDeny: "FORBIDDEN",
          anyOf: [
            {
              field: "assigneeId",
              op: "eq",
              principalFrom: "subject"
            },
            {
              whenRole: "TEAM_LEAD",
              field: "assignee.teamId",
              op: "eq",
              principalFrom: "claims.teamId"
            },
            {
              whenRole: "ORG_HEAD",
              field: "assignee.team.orgUnitId",
              op: "subtreeOf",
              principalFrom: "claims.orgUnitId"
            }
          ]
        }
      }
    },
    inbound: {
      openapiBindings: {
        "ordersApi.searchOrders": { aggregate: "Order", kind: "search" },
        "ordersApi.createOrder": { aggregate: "Order", kind: "create" },
        "ordersApi.getOrder": { aggregate: "Order", kind: "read" },
        "ordersApi.approveOrder": {
          aggregate: "Order",
          kind: "transition",
          transitionIntent: "APPROVE"
        },
        "ordersApi.amendApprovedOrder": {
          aggregate: "Order",
          kind: "transition",
          transitionIntent: "AMEND"
        },
        "ordersApi.deleteOrder": { aggregate: "Order", kind: "delete" },
        "ordersApi.getOrderHistory": { aggregate: "Order", kind: "history" }
      }
    },
    outbound: {
      persistence: {
        Order: {
          table: "orders",
          idStrategy: "uuidv7",
          auditColumns: true,
          auditTrail: true
        }
      }
    }
  };
  overrides?.(doc);
  return doc;
}

describe("Deep Master-Data & Context: Multi-Hop Chains, Recursive Org-Trees, Stichtags-Temporality, Snapshot-Freeze & RLS SQL Pushdown", () => {
  it("1) enforces compile-time proofs on cyclic relations, multi-hop hydration, temporal/hierarchy fields, captureSnapshot & rowPolicies", () => {
    const skel = compileFromMemory({
      moduleDoc: buildDeepMasterDataModule(),
      contracts: DEEP_MASTERDATA_CONTRACTS
    });

    // Flattened 3-hop + temporal relation join plan on Order
    const orderPlan = skel.adapterPlans.persistence!["Order"]!;
    const relPaths = orderPlan.relations!.map((r) => r.relationName);
    assert.deepEqual(relPaths, [
      "assignee",
      "assignee.team",
      "assignee.team.orgUnit",
      "tariff"
    ]);
    assert.equal(orderPlan.relations![2]!.sourceAlias, "_rel_assignee__team");
    assert.equal(orderPlan.relations![2]!.hydrateFields["name"], "assigneeOrgName");
    assert.equal(orderPlan.relations![3]!.targetIdColumn, "tariff_code");
    assert.equal(orderPlan.relations![3]!.effectiveAtColumn, "order_date");

    // Auto-indexed parent_org_id on OrgUnit and tariff_code + valid_from on Tariff
    const orgPlan = skel.adapterPlans.persistence!["OrgUnit"]!;
    assert.ok(orgPlan.indexes?.includes("parent_org_id"));
    const tariffPlan = skel.adapterPlans.persistence!["Tariff"]!;
    assert.ok(tariffPlan.indexes?.includes("tariff_code"));
    assert.ok(tariffPlan.indexes?.includes("valid_from"));

    // Negative 1: Cyclic multi-hop relations (Team -> Employee -> Team)
    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: buildDeepMasterDataModule((d) => {
            ((d["referenceModels"] as JsonObj)["OrgUnit"] as JsonObj)["relations"] = {
              loopBack: { localField: "parentOrgId", targetModel: "Team" }
            };
          }),
          contracts: DEEP_MASTERDATA_CONTRACTS
        }),
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "DERIVATION_CYCLE"
    );

    // Negative 2: Unknown multi-hop hydrateFields leaf
    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: buildDeepMasterDataModule((d) => {
            const aggRels = (
              ((d["domain"] as JsonObj)["aggregates"] as JsonObj)["Order"] as JsonObj
            )["relations"] as JsonObj;
            ((aggRels["assignee"] as JsonObj)["hydrateFields"] as JsonObj) = {
              "team.orgUnit.nonExistent": "assigneeOrgName"
            };
          }),
          contracts: DEEP_MASTERDATA_CONTRACTS
        }),
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
    );

    // Negative 3: captureSnapshot into a virtual hydrated field instead of a persisted field
    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: buildDeepMasterDataModule((d) => {
            const approve = (
              (
                (
                  (((d["domain"] as JsonObj)["aggregates"] as JsonObj)["Order"] as JsonObj)[
                    "stateMachine"
                  ] as JsonObj
                )["states"] as JsonObj
              )["SUBMITTED"] as JsonObj
            )["on"] as JsonObj;
            ((approve["APPROVE"] as JsonObj)["captureSnapshot"] as JsonObj) = {
              assigneeName: "assignee.displayName"
            };
          }),
          contracts: DEEP_MASTERDATA_CONTRACTS
        }),
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "PORT_CONTRACT_MISMATCH"
    );

    // Negative 4: rowPolicies using 'subtreeOf' on a non-hierarchical model (Team has no hierarchy.parentField)
    assert.throws(
      () =>
        compileFromMemory({
          moduleDoc: buildDeepMasterDataModule((d) => {
            const rp = ((d["rules"] as JsonObj)["rowPolicies"] as JsonObj)["Order"] as JsonObj;
            rp["anyOf"] = [
              { field: "assignee.teamId", op: "subtreeOf", principalFrom: "claims.teamId" }
            ];
          }),
          contracts: DEEP_MASTERDATA_CONTRACTS
        }),
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "PORT_CONTRACT_MISMATCH"
    );
  });

  it("2) executes 3-hop joins, variable-depth recursive Org-Tree subtrees, Stichtags-Tarife, Snapshot-Freeze & RLS SQL Pushdown end-to-end", async () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildDeepMasterDataModule(),
      contracts: DEEP_MASTERDATA_CONTRACTS
    });

    const db = new DatabaseSync(":memory:");
    for (const stmt of generateSchemaDdl(skeleton)) {
      db.exec(stmt);
    }

    const uow = new SqliteUnitOfWorkAdapter(db);
    const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const lifecycle = new SqliteBackendLifecycleEffectAdapter(db, outbox);
    const context = new NodeBackendContextAdapter({ subject: "system", roles: ["ADMIN"], claims: {} });
    const machine = new SkeletonMachine(skeleton, {
      store,
      uow,
      effects: lifecycle,
      context,
      extensions: new MapExtensionAdapter()
    });

    const broker = new InMemoryKafkaBroker(2);
    const kafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, context, {
      dltProducer: broker
    });
    await kafkaConsumer.start(broker);

    // 1. Publish 5-level Swiss Post-style Org-Tree + cyclic poison nodes on Kafka
    await broker.sendBatch(
      [
        { id: "ORG-POST", name: "Post Konzern", regionCode: "CH" },
        { id: "ORG-LOGISTIK", name: "Logistik-Services", parentOrgId: "ORG-POST", regionCode: "CH" },
        { id: "ORG-CH-MITTE", name: "Region Mitte", parentOrgId: "ORG-LOGISTIK", regionCode: "MITTE" },
        { id: "ORG-BERN", name: "Zentrum Bern", parentOrgId: "ORG-CH-MITTE", regionCode: "MITTE" },
        {
          id: "ORG-BERN-ZUSTELLUNG",
          name: "Zustellung Bern-Nord",
          parentOrgId: "ORG-BERN",
          regionCode: "MITTE"
        },
        { id: "ORG-CH-OST", name: "Region Ost", parentOrgId: "ORG-LOGISTIK", regionCode: "OST" },
        { id: "ORG-ZURICH", name: "Zentrum Zürich", parentOrgId: "ORG-CH-OST", regionCode: "OST" },
        // Adversarial cycle to prove _depth < 32 recursive CTE termination!
        { id: "ORG-CYC-1", name: "Cycle 1", parentOrgId: "ORG-CYC-2", regionCode: "X" },
        { id: "ORG-CYC-2", name: "Cycle 2", parentOrgId: "ORG-CYC-1", regionCode: "X" }
      ].map((org) => ({
        topic: "hr.masterdata.orgunits.v1",
        key: org.id,
        value: JSON.stringify(org),
        headers: {}
      }))
    );

    // 2. Publish Teams on Kafka
    await broker.sendBatch(
      [
        { id: "TEAM-MITTE-HQ", name: "Stab Mitte", orgUnitId: "ORG-CH-MITTE" },
        { id: "TEAM-BERN-1", name: "Team Bern Alpha", orgUnitId: "ORG-BERN-ZUSTELLUNG" },
        { id: "TEAM-ZH-1", name: "Team Zürich Ost", orgUnitId: "ORG-ZURICH" }
      ].map((team) => ({
        topic: "hr.masterdata.teams.v1",
        key: team.id,
        value: JSON.stringify(team),
        headers: {}
      }))
    );

    // 3. Publish Employees on Kafka
    await broker.sendBatch(
      [
        {
          id: "emp-anna",
          teamId: "TEAM-BERN-1",
          displayName: "Anna Meier",
          costCenter: "CC-BERN-100",
          active: true
        },
        {
          id: "emp-beat",
          teamId: "TEAM-MITTE-HQ",
          displayName: "Beat Keller",
          costCenter: "CC-MITTE-010",
          active: true
        },
        {
          id: "emp-claudia",
          teamId: "TEAM-ZH-1",
          displayName: "Claudia Schmid",
          costCenter: "CC-ZH-500",
          active: true
        }
      ].map((emp) => ({
        topic: "hr.masterdata.employees.v1",
        key: emp.id,
        value: JSON.stringify(emp),
        headers: {}
      }))
    );

    // 4. Publish Effective-Dated Tariffs (2025 vs. 2026) on Kafka
    await broker.sendBatch(
      [
        {
          id: "EXPRESS@2025",
          tariffCode: "EXPRESS",
          rateChf: 12.5,
          validFrom: "2025-01-01",
          validTo: "2026-01-01"
        },
        {
          id: "EXPRESS@2026",
          tariffCode: "EXPRESS",
          rateChf: 14.9,
          validFrom: "2026-01-01"
        }
      ].map((tariff) => ({
        topic: "pricing.masterdata.tariffs.v1",
        key: tariff.id,
        value: JSON.stringify(tariff),
        headers: {}
      }))
    );

    const http = new GenericOpenApiHttpAdapter(machine, context);
    const { baseUrl } = await http.listen(0);

    try {
      const adminHeaders = {
        "content-type": "application/json",
        "x-usm-subject": "sys-admin",
        "x-usm-roles": "ADMIN"
      };

      // Reject order dated 2024-06-01 because no Tariff interval was valid on that Stichtag!
      const badDateResp = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          title: "Vor-Gültigkeits-Sendung",
          assigneeId: "emp-anna",
          tariffCode: "EXPRESS",
          orderDate: "2024-06-01"
        })
      });
      assert.equal(badDateResp.status, 422);
      const badDateBody = (await badDateResp.json()) as JsonObj;
      assert.equal(
        ((badDateBody["errors"] as readonly JsonObj[])[0] ?? {})["errorKey"],
        "context.tariff.notFound"
      );

      // Create 2025 Order for Anna (deep Bern leaf org unit) + 2026 Orders for Beat (Mitte HQ) & Claudia (Zürich)
      const createOrder = async (payload: JsonObj): Promise<JsonObj> => {
        const r = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify(payload)
        });
        assert.equal(r.status, 201);
        return (await r.json()) as JsonObj;
      };

      const ordAnna2025 = await createOrder({
        title: "Paket Bern 2025",
        assigneeId: "emp-anna",
        tariffCode: "EXPRESS",
        orderDate: "2025-06-15"
      });
      const ordBeat2026 = await createOrder({
        title: "Paket Mitte HQ 2026",
        assigneeId: "emp-beat",
        tariffCode: "EXPRESS",
        orderDate: "2026-06-15"
      });
      const ordClaudiaZh = await createOrder({
        title: "Paket Zürich 2026",
        assigneeId: "emp-claudia",
        tariffCode: "EXPRESS",
        orderDate: "2026-06-15"
      });

      // Verify 3-hop hydration + Stichtags-Tariff hydration right on create response!
      assert.equal(ordAnna2025["assigneeName"], "Anna Meier");
      assert.equal(ordAnna2025["assigneeTeamName"], "Team Bern Alpha");
      assert.equal(ordAnna2025["assigneeOrgName"], "Zustellung Bern-Nord");
      assert.equal(ordAnna2025["liveTariffRate"], 12.5);

      assert.equal(ordBeat2026["assigneeOrgName"], "Region Mitte");
      assert.equal(ordBeat2026["liveTariffRate"], 14.9);

      // Verify recursive variable-depth subtree query (ORG-CH-MITTE covers depth 0 Stab Mitte + depth 2 Zustellung Bern-Nord!)
      const subtreeMitteResp = await fetch(
        `${baseUrl}/api/orders?assignee.team.orgUnitId:subtreeOf=ORG-CH-MITTE&sortBy=assignee.team.name`,
        { headers: adminHeaders }
      );
      assert.equal(subtreeMitteResp.status, 200);
      const subtreeMittePage = (await subtreeMitteResp.json()) as {
        readonly totalCount: number;
        readonly data: readonly JsonObj[];
      };
      assert.equal(subtreeMittePage.totalCount, 2);
      assert.deepEqual(
        subtreeMittePage.data.map((o) => o["id"]),
        [ordBeat2026["id"], ordAnna2025["id"]] // "Stab Mitte" < "Team Bern Alpha"
      );

      // Verify cyclic org unit subtree query terminates cleanly with 0 matches!
      const cycResp = await fetch(
        `${baseUrl}/api/orders?assignee.team.orgUnitId:subtreeOf=ORG-CYC-1`,
        { headers: adminHeaders }
      );
      assert.equal(cycResp.status, 200);
      assert.equal(((await cycResp.json()) as JsonObj)["totalCount"], 0);

      // --- Row-Level Security (SQL WHERE Pushdown + Read/Approve/Delete Guards) ---
      // Persona A: Regular Employee Anna -> sees ONLY her own 1 order
      const annaHeaders = {
        "x-usm-subject": "emp-anna",
        "x-usm-roles": "EMPLOYEE"
      };
      const annaSearch = (await (
        await fetch(`${baseUrl}/api/orders`, { headers: annaHeaders })
      ).json()) as { totalCount: number; data: readonly JsonObj[] };
      assert.equal(annaSearch.totalCount, 1);
      assert.equal(annaSearch.data[0]!["id"], ordAnna2025["id"]);

      const annaReadBeat = await fetch(`${baseUrl}/api/orders/${String(ordBeat2026["id"])}`, {
        headers: annaHeaders
      });
      assert.equal(annaReadBeat.status, 403);

      // Persona B: TEAM_LEAD of TEAM-BERN-1 -> sees Anna's order, denied on Beat's & Claudia's
      const bernLeadHeaders = {
        "content-type": "application/json",
        "x-usm-subject": "lead-bern",
        "x-usm-roles": "TEAM_LEAD",
        "x-usm-claims": JSON.stringify({ teamId: "TEAM-BERN-1" })
      };
      const leadSearch = (await (
        await fetch(`${baseUrl}/api/orders`, { headers: bernLeadHeaders })
      ).json()) as { totalCount: number; data: readonly JsonObj[] };
      assert.equal(leadSearch.totalCount, 1);
      assert.equal(leadSearch.data[0]!["id"], ordAnna2025["id"]);

      const leadApproveClaudia = await fetch(
        `${baseUrl}/api/orders/${String(ordClaudiaZh["id"])}/approve`,
        { method: "POST", headers: bernLeadHeaders, body: JSON.stringify({}) }
      );
      assert.equal(leadApproveClaudia.status, 403);

      // Persona C: ORG_HEAD of ORG-CH-MITTE -> sees BOTH Anna (2 levels deeper) AND Beat (direct), denied on Zürich!
      const mitteHeadHeaders = {
        "content-type": "application/json",
        "x-usm-subject": "head-mitte",
        "x-usm-roles": "ORG_HEAD",
        "x-usm-claims": JSON.stringify({ orgUnitId: "ORG-CH-MITTE" })
      };
      const headSearch = (await (
        await fetch(`${baseUrl}/api/orders`, { headers: mitteHeadHeaders })
      ).json()) as { totalCount: number; data: readonly JsonObj[] };
      assert.equal(headSearch.totalCount, 2);

      const headDeleteZh = await fetch(`${baseUrl}/api/orders/${String(ordClaudiaZh["id"])}`, {
        method: "DELETE",
        headers: mitteHeadHeaders
      });
      assert.equal(headDeleteZh.status, 403);

      // --- Transition Snapshot-Freeze (APPROVE freezes costCenter, teamId & Stichtags-Tarif!) ---
      const approveAnnaResp = await fetch(
        `${baseUrl}/api/orders/${String(ordAnna2025["id"])}/approve`,
        {
          method: "POST",
          headers: mitteHeadHeaders,
          body: JSON.stringify({ comment: "Freigabe Region Mitte" })
        }
      );
      assert.equal(approveAnnaResp.status, 200);
      const approvedAnna = (await approveAnnaResp.json()) as JsonObj;
      assert.equal(approvedAnna["status"], "APPROVED");
      assert.equal(approvedAnna["approvedCostCenter"], "CC-BERN-100");
      assert.equal(approvedAnna["approvedTeamId"], "TEAM-BERN-1");
      assert.equal(approvedAnna["lockedTariffRate"], 12.5);

      // NOW Anna transfers on Kafka from Bern (TEAM-BERN-1 / CC-BERN-100) to Zürich (TEAM-ZH-1 / CC-ZH-999)!
      await broker.sendBatch([
        {
          topic: "hr.masterdata.employees.v1",
          key: "emp-anna",
          value: JSON.stringify({
            id: "emp-anna",
            teamId: "TEAM-ZH-1",
            displayName: "Anna Meier-Zürich",
            costCenter: "CC-ZH-999",
            active: true
          }),
          headers: {}
        }
      ]);

      // Reload Anna's APPROVED order as ADMIN:
      // - Live-joined fields reflect her new Zürich team/org immediately
      // - Regulatory frozen snapshot fields STILL hold CC-BERN-100, TEAM-BERN-1 & 12.50 CHF!
      const reloadedAnna = (await (
        await fetch(`${baseUrl}/api/orders/${String(ordAnna2025["id"])}`, {
          headers: adminHeaders
        })
      ).json()) as JsonObj;
      assert.equal(reloadedAnna["assigneeName"], "Anna Meier-Zürich");
      assert.equal(reloadedAnna["assigneeTeamName"], "Team Zürich Ost");
      assert.equal(reloadedAnna["assigneeOrgName"], "Zentrum Zürich");
      assert.equal(reloadedAnna["approvedCostCenter"], "CC-BERN-100");
      assert.equal(reloadedAnna["approvedTeamId"], "TEAM-BERN-1");
      assert.equal(reloadedAnna["lockedTariffRate"], 12.5);

      // Attempting to overwrite frozen snapshot field approvedCostCenter in APPROVED state is rejected (422)!
      const tamperFrozenResp = await fetch(
        `${baseUrl}/api/orders/${String(ordAnna2025["id"])}`,
        {
          method: "PATCH",
          headers: adminHeaders,
          body: JSON.stringify({ approvedCostCenter: "CC-TAMPERED" })
        }
      );
      assert.equal(tamperFrozenResp.status, 422);
    } finally {
      await http.drainAndClose(1000);
      db.close();
    }
  });

  it("3) verifies PostgreSQL multi-hop + temporal + WITH RECURSIVE + RLS SQL generation and InMemory parity", async () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildDeepMasterDataModule(),
      contracts: DEEP_MASTERDATA_CONTRACTS
    });

    // A) PostgreSQL SQL Verification
    const executedPgQueries: { sql: string; values: readonly unknown[] }[] = [];
    const mockClient: PgClientLike = {
      async query<TRow>(sql: string, values: readonly unknown[] = []): Promise<PgQueryResult<TRow>> {
        executedPgQueries.push({ sql, values });
        if (sql.includes("COUNT(*)::int")) {
          return { rows: [{ cnt: 1 } as unknown as TRow], rowCount: 1 };
        }
        return {
          rows: [
            {
              id: "ord-pg-1",
              status: "SUBMITTED",
              title: "PG Order",
              assignee_id: "emp-anna",
              tariff_code: "EXPRESS",
              order_date: "2025-06-15",
              version: 1,
              __hyd__assigneeName: "Anna Meier",
              __hyd__assigneeTeamName: "Team Bern Alpha",
              __hyd__assigneeOrgName: "Zustellung Bern-Nord",
              __hyd__liveTariffRate: 12.5
            } as unknown as TRow
          ],
          rowCount: 1
        };
      },
      release() {}
    };
    const pgPool: PgPoolLike = {
      connect: async () => mockClient,
      query: mockClient.query.bind(mockClient)
    };
    const pgStore = new GenericPostgresJsonbStoreAdapter(
      new PostgresUnitOfWorkAdapter(pgPool),
      skeleton
    );

    const pgPage = await pgStore.search("Order", {
      pageNumber: 0,
      pageSize: 10,
      filters: [{ field: "status", op: "eq", value: "SUBMITTED" }],
      anyOfFilters: [
        [{ field: "assigneeId", op: "eq", value: "emp-anna" }],
        [{ field: "assignee.team.orgUnitId", op: "subtreeOf", value: "ORG-CH-MITTE" }]
      ]
    });
    assert.equal(pgPage.totalCount, 1);
    assert.equal(pgPage.data[0]?.data["assigneeOrgName"], "Zustellung Bern-Nord");
    assert.equal(pgPage.data[0]?.data["liveTariffRate"], 12.5);

    const dataQuery = executedPgQueries.find((q) => q.sql.includes("LIMIT"))!;
    // Proves 3-hop chained LEFT JOINs, temporal column interval join, WITH RECURSIVE subtree & DNF OR-pushdown
    assert.ok(
      dataQuery.sql.includes(
        `LEFT JOIN "public"."ref_teams" AS "_rel_assignee__team" ON "_rel_assignee"."team_id" = "_rel_assignee__team"."id"`
      )
    );
    assert.ok(
      dataQuery.sql.includes(
        `LEFT JOIN "public"."ref_org_units" AS "_rel_assignee__team__orgUnit" ON "_rel_assignee__team"."org_unit_id" = "_rel_assignee__team__orgUnit"."id"`
      )
    );
    assert.ok(
      dataQuery.sql.includes(
        `"_rel_tariff"."valid_from" <= "orders"."order_date"`
      )
    );
    assert.ok(dataQuery.sql.includes(`WITH RECURSIVE "_usm_tree"`));
    assert.ok(dataQuery.sql.includes(`("orders"."assignee_id" = $2 OR "_rel_assignee__team"."org_unit_id" IN (`));

    // B) InMemory Parity Verification
    const memStore = new InMemoryStateStoreAdapter(skeleton);
    const memCtx = new DeterministicContextAdapter({
      now: "2026-06-20T10:00:00.000Z",
      principal: { subject: "sys-admin", roles: ["ADMIN"], claims: {} }
    });
    const memMachine = new SkeletonMachine(skeleton, {
      store: memStore,
      uow: new ImmediateUnitOfWorkAdapter(),
      effects: new RecordingEffectAdapter(),
      context: memCtx,
      extensions: new MapExtensionAdapter()
    });

    await memStore.upsert("OrgUnit", "ORG-CH-MITTE", {
      id: "ORG-CH-MITTE",
      name: "Region Mitte",
      regionCode: "MITTE"
    });
    await memStore.upsert("OrgUnit", "ORG-BERN", {
      id: "ORG-BERN",
      name: "Zentrum Bern",
      parentOrgId: "ORG-CH-MITTE",
      regionCode: "MITTE"
    });
    await memStore.upsert("Team", "TEAM-BERN-1", {
      id: "TEAM-BERN-1",
      name: "Team Bern Alpha",
      orgUnitId: "ORG-BERN"
    });
    await memStore.upsert("Employee", "emp-anna", {
      id: "emp-anna",
      teamId: "TEAM-BERN-1",
      displayName: "Anna Meier",
      costCenter: "CC-BERN-100",
      active: true
    });
    await memStore.upsert("Tariff", "EXPRESS@2025", {
      id: "EXPRESS@2025",
      tariffCode: "EXPRESS",
      rateChf: 12.5,
      validFrom: "2025-01-01",
      validTo: "2026-01-01"
    });

    const createdMem = await memMachine.dispatch({
      bindingId: "ordersApi.createOrder",
      payload: {
        title: "InMemory Bern 2025",
        assigneeId: "emp-anna",
        tariffCode: "EXPRESS",
        orderDate: "2025-05-10"
      }
    });
    assert.equal(createdMem.ok, true);
    if (createdMem.ok) {
      assert.equal(createdMem.data["assigneeOrgName"], "Zentrum Bern");
      assert.equal(createdMem.data["liveTariffRate"], 12.5);
    }

    memCtx.setPrincipal({
      subject: "head-mitte",
      roles: ["ORG_HEAD"],
      claims: { orgUnitId: "ORG-CH-MITTE" }
    });
    const memHeadSearch = await memMachine.search({ bindingId: "ordersApi.searchOrders" });
    assert.equal(memHeadSearch.ok, true);
    if (memHeadSearch.ok) {
      assert.equal(memHeadSearch.page.totalCount, 1);
    }

    memCtx.setPrincipal({
      subject: "head-ost",
      roles: ["ORG_HEAD"],
      claims: { orgUnitId: "ORG-CH-OST" }
    });
    const memOstSearch = await memMachine.search({ bindingId: "ordersApi.searchOrders" });
    assert.equal(memOstSearch.ok, true);
    if (memOstSearch.ok) {
      assert.equal(memOstSearch.page.totalCount, 0);
    }
  });
});
