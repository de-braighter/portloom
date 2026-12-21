import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  AUDIT_REDACTED_PLACEHOLDER,
  BlobStorageError,
  GenericOpenApiKafkaOutboxProducerAdapter,
  GenericPostgresJsonbStoreAdapter,
  GenericSqliteJsonStoreAdapter,
  InMemoryBlobClaimCheckAdapter,
  InMemoryKafkaBroker,
  LocalFsBlobClaimCheckAdapter,
  LocalRs256JwtIssuer,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  OidcJwksVerifier,
  PostgresBackendLifecycleEffectAdapter,
  PostgresIdempotencyStore,
  PostgresOperationalLedger,
  PostgresTransactionalOutboxAdapter,
  PostgresUnitOfWorkAdapter,
  ProductionBootSecurityError,
  SkeletonCompileError,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteIdempotencyStore,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  UsmEventAndTimerOrchestrator,
  UsmProductionHost,
  compileFromMemory,
  generatePostgresDdl,
  generateSchemaDdl,
  verifySkeletonI18nCatalog,
  type JsonObj,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult
} from "../src/index.js";

describe("Pre-Launch Enterprise Flight-Readiness Suite (All 5 Checklist Items)", () => {
  describe("1. Multi-Pod PostgreSQL Operational Parity (SKIP LOCKED Timers/Outbox, DLQ, Idempotency & TTL Pruning)", () => {
    it("generates all 5 Postgres operational tables and executes SKIP LOCKED timers, outbox, DLQ replay, idempotency claims, and TTL pruning", async () => {
      const moduleDoc: JsonObj = {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "pg-ops-orders",
        domain: {
          aggregates: {
            Order: {
              schema: {
                properties: {
                  id: { type: "string" },
                  note: { type: "string" },
                  status: { type: "string", enum: ["DRAFT", "ESCALATED"] }
                }
              },
              commands: {
                CreateOrder: {
                  schema: { properties: { id: { type: "string" }, note: { type: "string" } } }
                }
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
                    timers: [{ id: "sla1", after: "PT5M", intent: "ESCALATE" }],
                    on: {
                      ESCALATE: {
                        target: "ESCALATED",
                        invariants: ["allowEscalate"]
                      }
                    }
                  },
                  ESCALATED: { final: true }
                }
              }
            }
          }
        },
        rules: {
          invariants: {
            allowEscalate: {
              errorKey: "order.escalateBlocked",
              assert: { "!==": [{ var: "entity.note" }, "BLOCK"] }
            }
          }
        },
        outbound: {
          persistence: {
            Order: {
              table: "orders",
              idStrategy: "assigned",
              camelToSnake: true,
              optimisticLockColumn: "version"
            }
          },
          outboxEvents: {
            OrderCreated: { topic: "orders.created.v1" }
          }
        }
      };

      const skeleton = compileFromMemory({ moduleDoc });
      (skeleton.bindings as Record<string, unknown>)["cmd.create"] = {
        bindingId: "cmd.create",
        machineId: "Order",
        modelId: "Order",
        kind: "create",
        requestDelta: {
          targetWhitelist: ["id", "note"],
          renames: {},
          defaults: {},
          constants: {},
          enumMaps: {}
        },
        responseDelta: {
          targetWhitelist: ["id", "note", "status"],
          renames: {},
          defaults: {},
          constants: {},
          enumMaps: {}
        }
      };

      const ddl = generatePostgresDdl(skeleton);
      for (const expectedTable of [
        '"public"."orders"',
        '"public"."usm_outbox"',
        '"public"."usm_audit_log"',
        '"public"."usm_timers"',
        '"public"."usm_processed_events"',
        '"public"."usm_dead_letters"',
        '"public"."usm_idempotency_keys"'
      ]) {
        assert.equal(
          ddl.some((s) => s.includes(`CREATE TABLE IF NOT EXISTS ${expectedTable}`)),
          true,
          `Missing Postgres DDL for ${expectedTable}`
        );
      }

      // Stateful mock Postgres backing all operational tables to verify SKIP LOCKED SQL & roundtrips
      const orders = new Map<string, Record<string, unknown>>();
      const timers = new Map<string, Record<string, unknown>>();
      const outbox = new Map<string, Record<string, unknown>>();
      const processed = new Set<string>();
      const deadLetters = new Map<string, Record<string, unknown>>();
      const idemKeys = new Map<string, Record<string, unknown>>();
      const sqlHistory: string[] = [];

      const client: PgClientLike = {
        async query<TRow = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = []
        ): Promise<PgQueryResult<TRow>> {
          const run = async (): Promise<PgQueryResult<Record<string, unknown>>> => {
            sqlHistory.push(sql.replace(/\s+/g, " ").trim());
            const norm = sql.replace(/\s+/g, " ").trim();

            if (norm === "BEGIN" || norm === "COMMIT" || norm === "ROLLBACK") {
              return { rows: [], rowCount: 0 };
            }
            // Orders CRUD
            if (norm.startsWith('INSERT INTO "public"."orders"')) {
              const colMatch = /\(([^)]+)\)\s*VALUES/i.exec(norm);
              const cols = (colMatch?.[1] ?? "")
                .split(",")
                .map((c) => c.trim().replace(/^"|"$/g, ""));
              const row: Record<string, unknown> = {};
              cols.forEach((c, idx) => {
                row[c] = params[idx];
              });
              orders.set(String(row["id"]), row);
              return { rows: [], rowCount: 1 };
            }
            if (norm.startsWith('SELECT * FROM "public"."orders" WHERE "id" = $1')) {
              const r = orders.get(String(params[0]));
              return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
            }
            if (norm.startsWith('UPDATE "public"."orders" SET')) {
              const id = String(params[params.length - 2]);
              const expVer = Number(params[params.length - 1]);
              const r = orders.get(id);
              if (!r || Number(r["version"]) !== expVer) return { rows: [], rowCount: 0 };
              r["status"] = params[0];
              r["version"] = expVer + 1;
              return { rows: [], rowCount: 1 };
            }

            // Timers
            if (norm.startsWith('INSERT INTO "public"."usm_timers"')) {
              const id = String(params[0]);
              timers.set(id, {
                id,
                module_id: params[1],
                model_id: params[2],
                aggregate_id: params[3],
                state: params[4],
                timer_id: params[5],
                binding_id: params[6],
                due_at: params[7],
                created_at: params[8],
                cancelled_at: null,
                fired_at: null,
                attempt_count: 0,
                last_error: null,
                quarantined_at: null
              });
              return { rows: [], rowCount: 1 };
            }
            if (norm.includes('FROM "public"."usm_timers"') && norm.includes("FOR UPDATE SKIP LOCKED")) {
              const asOf = String(params[0]);
              const due = [...timers.values()].filter(
                (t) =>
                  !t["fired_at"] &&
                  !t["cancelled_at"] &&
                  !t["quarantined_at"] &&
                  String(t["due_at"]) <= asOf
              );
              return { rows: due, rowCount: due.length };
            }
            if (norm.startsWith('UPDATE "public"."usm_timers" SET "fired_at"')) {
              const t = timers.get(String(params[params.length - 1]));
              if (t) {
                t["fired_at"] = params[0];
                t["quarantined_at"] = null;
                t["last_error"] = null;
              }
              return { rows: [], rowCount: t ? 1 : 0 };
            }
            if (norm.startsWith('UPDATE "public"."usm_timers" SET "attempt_count" = $1, "last_error" = $2, "quarantined_at"')) {
              const t = timers.get(String(params[3]));
              if (t) {
                t["attempt_count"] = params[0];
                t["last_error"] = params[1];
                t["quarantined_at"] = params[2];
              }
              return { rows: [], rowCount: t ? 1 : 0 };
            }

            // Outbox
            if (norm.startsWith('INSERT INTO "public"."usm_outbox"')) {
              const id = String(params[0]);
              outbox.set(id, {
                id,
                event_name: params[1],
                module_id: params[2],
                aggregate_model: params[3],
                aggregate_id: params[4],
                aggregate_version: params[5],
                principal_subject: params[6],
                payload: params[7],
                created_at: params[8],
                published_at: null,
                attempt_count: 0,
                quarantined_at: null
              });
              return { rows: [], rowCount: 1 };
            }
            if (norm.includes('FROM "public"."usm_outbox"') && norm.includes("FOR UPDATE SKIP LOCKED")) {
              const pending = [...outbox.values()].filter(
                (o) => !o["published_at"] && !o["quarantined_at"]
              );
              return { rows: pending, rowCount: pending.length };
            }
            if (norm.startsWith('UPDATE "public"."usm_outbox" SET "published_at"')) {
              const o = outbox.get(String(params[params.length - 1]));
              if (o) o["published_at"] = params[0];
              return { rows: [], rowCount: o ? 1 : 0 };
            }

            // Dead letters
            if (norm.startsWith('INSERT INTO "public"."usm_dead_letters"')) {
              const isConstTimer = norm.includes("'timer'");
              const id = String(params[0]);
              deadLetters.set(id, {
                id,
                source_kind: isConstTimer ? "timer" : params[1],
                source_id: isConstTimer ? params[1] : params[2],
                module_id: isConstTimer ? params[2] : params[3],
                binding_id: isConstTimer ? params[3] : params[4],
                target_id: isConstTimer ? params[4] : params[5],
                payload: isConstTimer ? params[5] : params[6],
                error_code: isConstTimer ? params[6] : params[7],
                error_message: isConstTimer ? params[7] : params[8],
                attempts: isConstTimer ? params[8] : params[9],
                quarantined_at: isConstTimer ? params[9] : params[10],
                replayed_at: null
              });
              return { rows: [], rowCount: 1 };
            }
            if (norm.startsWith('SELECT * FROM "public"."usm_dead_letters" WHERE "id" = $1')) {
              const d = deadLetters.get(String(params[0]));
              return { rows: d ? [d] : [], rowCount: d ? 1 : 0 };
            }
            if (norm.startsWith('SELECT * FROM "public"."usm_dead_letters"')) {
              const list = norm.includes('"replayed_at" IS NULL')
                ? [...deadLetters.values()].filter((d) => !d["replayed_at"])
                : [...deadLetters.values()];
              return { rows: list, rowCount: list.length };
            }
            if (norm.startsWith('UPDATE "public"."usm_dead_letters" SET "replayed_at"')) {
              const d = deadLetters.get(String(params[1]));
              if (d) d["replayed_at"] = params[0];
              return { rows: [], rowCount: d ? 1 : 0 };
            }

            // Processed events
            if (norm.startsWith('INSERT INTO "public"."usm_processed_events"')) {
              const k = String(params[0]);
              if (processed.has(k)) return { rows: [], rowCount: 0 };
              processed.add(k);
              return { rows: [], rowCount: 1 };
            }

            // Idempotency keys
            if (norm.startsWith('SELECT * FROM "public"."usm_idempotency_keys" WHERE "idempotency_key" = $1')) {
              const k = idemKeys.get(String(params[0]));
              if (!k) return { rows: [], rowCount: 0 };
              if (norm.includes('"status_code" > 0') && Number(k["status_code"]) <= 0) {
                return { rows: [], rowCount: 0 };
              }
              return { rows: [k], rowCount: 1 };
            }
            if (norm.startsWith('INSERT INTO "public"."usm_idempotency_keys"') && norm.includes("DO NOTHING")) {
              const key = String(params[0]);
              if (idemKeys.has(key)) return { rows: [], rowCount: 0 };
              idemKeys.set(key, {
                idempotency_key: key,
                request_fingerprint: params[1],
                status_code: 0,
                etag_version: null,
                response: "{}",
                created_at: params[2]
              });
              return { rows: [], rowCount: 1 };
            }
            if (norm.startsWith('INSERT INTO "public"."usm_idempotency_keys"') && norm.includes("DO UPDATE")) {
              const key = String(params[0]);
              idemKeys.set(key, {
                idempotency_key: key,
                request_fingerprint: params[1],
                status_code: params[2],
                etag_version: params[3],
                response: params[4],
                created_at: params[5]
              });
              return { rows: [], rowCount: 1 };
            }

            // Retention DELETEs
            if (norm.startsWith('DELETE FROM "public"."usm_outbox"')) {
              let del = 0;
              for (const [k, v] of outbox.entries()) {
                if (v["published_at"] && String(v["published_at"]) < String(params[0])) {
                  outbox.delete(k);
                  del += 1;
                }
              }
              return { rows: [], rowCount: del };
            }
            if (norm.startsWith('DELETE FROM "public"."usm_timers"')) {
              let del = 0;
              for (const [k, v] of timers.entries()) {
                if (
                  (v["fired_at"] && String(v["fired_at"]) < String(params[0])) ||
                  (v["cancelled_at"] && String(v["cancelled_at"]) < String(params[0]))
                ) {
                  timers.delete(k);
                  del += 1;
                }
              }
              return { rows: [], rowCount: del };
            }
            if (norm.startsWith('DELETE FROM "public"."usm_idempotency_keys" WHERE "status_code" > 0')) {
              let del = 0;
              for (const [k, v] of idemKeys.entries()) {
                if (Number(v["status_code"]) > 0 && String(v["created_at"]) < String(params[0])) {
                  idemKeys.delete(k);
                  del += 1;
                }
              }
              return { rows: [], rowCount: del };
            }
            if (norm.startsWith('DELETE FROM "public"."usm_dead_letters"')) {
              let del = 0;
              for (const [k, v] of deadLetters.entries()) {
                if (v["replayed_at"] && String(v["replayed_at"]) < String(params[0])) {
                  deadLetters.delete(k);
                  del += 1;
                }
              }
              return { rows: [], rowCount: del };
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
      const pgOutbox = new PostgresTransactionalOutboxAdapter(pgUow);
      const pgLifecycle = new PostgresBackendLifecycleEffectAdapter(pgUow, pgOutbox);
      const pgLedger = new PostgresOperationalLedger(pool);
      const pgIdem = new PostgresIdempotencyStore(pool);
      const ctx = new NodeBackendContextAdapter();

      const machine = new SkeletonMachine(skeleton, {
        store: pgStore,
        uow: pgUow,
        effects: pgLifecycle,
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      const orchestrator = new UsmEventAndTimerOrchestrator(pgLedger, { maxAttempts: 1 });
      orchestrator.registerModule({
        machine,
        runAsSystemPrincipal: (p, fn) => ctx.runWithPrincipal(p, fn)
      });

      const broker = new InMemoryKafkaBroker(2);
      const kafkaProducer = new GenericOpenApiKafkaOutboxProducerAdapter(
        pgLedger,
        skeleton,
        broker
      );

      // 1. Distributed Postgres Idempotency claim -> put -> get
      const baseMs = Date.now();
      const nowIso = new Date(baseMs).toISOString();
      assert.deepEqual(await pgIdem.tryClaim("pg-idem-1", "fp-1", nowIso), { status: "CLAIMED" });
      assert.deepEqual(await pgIdem.tryClaim("pg-idem-1", "fp-1", nowIso), {
        status: "IN_FLIGHT"
      });
      assert.deepEqual(await pgIdem.tryClaim("pg-idem-1", "fp-DIFF", nowIso), {
        status: "MISMATCH"
      });
      await pgIdem.put({
        key: "pg-idem-1",
        fingerprint: "fp-1",
        statusCode: 201,
        etagVersion: 1,
        responseBody: { id: "PG-ORD-1" },
        createdAt: nowIso
      });
      const completedClaim = await pgIdem.tryClaim("pg-idem-1", "fp-1", nowIso);
      assert.equal(completedClaim.status, "COMPLETED");

      // 2. Create order with note="BLOCK" -> schedules Postgres timer + Postgres outbox in same UoW
      const created = await machine.dispatch({
        bindingId: "cmd.create",
        payload: { id: "PG-ORD-1", note: "BLOCK" }
      });
      assert.equal(created.ok, true);

      // 3. Drain Postgres outbox to Kafka using FOR UPDATE SKIP LOCKED
      const pubIso = new Date(baseMs + 60_000).toISOString();
      const pubCount = await kafkaProducer.publishPendingOutbox(pubIso);
      assert.equal(pubCount, 1);
      assert.equal(broker.readTopic("orders.created.v1").length, 1);
      assert.equal(
        sqlHistory.some((s) => s.includes('FROM "public"."usm_outbox"') && s.includes("FOR UPDATE SKIP LOCKED")),
        true
      );

      // 4. Process due Postgres timer using FOR UPDATE SKIP LOCKED -> blocked -> quarantined to DLQ -> unblock & replay!
      const futureIso = new Date(baseMs + 30 * 60_000).toISOString();
      assert.equal(await orchestrator.processDueTimers(futureIso), 0);
      assert.equal(
        sqlHistory.some((s) => s.includes('FROM "public"."usm_timers"') && s.includes("FOR UPDATE SKIP LOCKED")),
        true
      );

      const dlqs = await orchestrator.listDeadLettersAsync();
      assert.equal(dlqs.length, 1);
      orders.get("PG-ORD-1")!["note"] = "READY";
      const replayed = await orchestrator.replayDeadLetter(dlqs[0]!.id, futureIso);
      assert.equal(replayed.ok, true);
      assert.equal((await orchestrator.listDeadLettersAsync()).length, 0);

      // 5. Retention TTL Pruning cleans completed outbox, fired timer, idempotency key & replayed DLQ!
      const pruneCutoffIso = new Date(baseMs + 60 * 60_000).toISOString();
      const pruneStats = await orchestrator.pruneOperationalHistory(pruneCutoffIso);
      assert.equal(pruneStats.outboxDeleted, 1);
      assert.equal(pruneStats.timersDeleted, 1);
      assert.equal(pruneStats.idempotencyKeysDeleted, 1);
      assert.equal(pruneStats.replayedDeadLettersDeleted, 1);
    });
  });

  describe("2. Declarative loadContext (Master-Data / Cross-Model Lookup Before Guard, Invariants & DMN)", () => {
    it("type-checks context.<alias>.* at compile time (independent of aggregate YAML order), enforces tenant isolation, and drives DMN decisions", async () => {
      const buildManifest = (extraInvariantAssert?: JsonObj, badContextModel?: string): JsonObj => ({
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "context-credit-orders",
        domain: {
          aggregates: {
            // Order intentionally declared BEFORE Customer to verify order-independent pre-folding!
            Order: {
              schema: {
                properties: {
                  id: { type: "string" },
                  customerId: { type: "string" },
                  amount: { type: "number" },
                  appliedDiscountPct: { type: "number" },
                  status: { type: "string", enum: ["VIP_FAST_TRACK", "STANDARD_REVIEW"] }
                }
              },
              commands: {
                PlaceOrder: {
                  schema: {
                    required: ["customerId", "amount"],
                    properties: {
                      customerId: { type: "string" },
                      amount: { type: "number" }
                    }
                  }
                }
              },
              stateMachine: {
                stateField: "status",
                initial: "STANDARD_REVIEW",
                createCommand: {
                  command: "PlaceOrder",
                  loadContext: {
                    customer: {
                      model: badContextModel ?? "Customer",
                      idFrom: "command.customerId"
                    }
                  },
                  invariants: ["customerActiveAndWithinCredit"],
                  decide: {
                    table: "routeByCustomerTier",
                    branches: {
                      VIP: {
                        target: "VIP_FAST_TRACK",
                        computed: { appliedDiscountPct: 10 }
                      },
                      STANDARD: {
                        target: "STANDARD_REVIEW",
                        computed: { appliedDiscountPct: 0 }
                      }
                    }
                  }
                },
                states: {
                  VIP_FAST_TRACK: { final: true },
                  STANDARD_REVIEW: { final: true }
                }
              }
            },
            Customer: {
              schema: {
                properties: {
                  id: { type: "string" },
                  status: { type: "string", enum: ["ACTIVE", "SUSPENDED"] },
                  tier: { type: "string", enum: ["GOLD", "SILVER"] },
                  creditLimit: { type: "number" }
                }
              }
            }
          }
        },
        rules: {
          decisionTables: {
            routeByCustomerTier: {
              hitPolicy: "FIRST",
              inputs: [{ expr: { var: "context.customer.tier" }, type: "string" }],
              returns: "string",
              defaultResult: "STANDARD",
              rows: [{ id: "R-VIP", when: ["GOLD"], then: "VIP" }]
            }
          },
          invariants: {
            customerActiveAndWithinCredit: {
              field: "amount",
              errorKey: "order.creditLimitOrStatusRejected",
              assert: extraInvariantAssert ?? {
                and: [
                  { "===": [{ var: "context.customer.status" }, "ACTIVE"] },
                  { "<=": [{ var: "command.amount" }, { var: "context.customer.creditLimit" }] }
                ]
              }
            }
          }
        },
        outbound: {
          persistence: {
            Order: {
              table: "orders",
              tenantField: "tenantId",
              camelToSnake: true,
              optimisticLockColumn: "version"
            },
            Customer: {
              table: "customers",
              idStrategy: "assigned",
              tenantField: "tenantId",
              camelToSnake: true,
              optimisticLockColumn: "version"
            }
          }
        }
      });

      // 2a. Static compile-time checks on loadContext
      assert.throws(
        () => compileFromMemory({ moduleDoc: buildManifest(undefined, "NonExistentMasterData") }),
        (err: unknown) =>
          err instanceof SkeletonCompileError && err.code === "PORT_CONTRACT_MISMATCH"
      );

      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: buildManifest({ "===": [{ var: "context.customer.typoField" }, "X"] })
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "UNKNOWN_VAR_PATH" &&
          err.message.includes("context.customer.typoField")
      );

      // 2b. Runtime verification (credit check + DMN routing + cross-tenant isolation)
      const skeleton = compileFromMemory({ moduleDoc: buildManifest() });
      const anyBindings = skeleton.bindings as Record<string, unknown>;
      const emptyDelta = (fields: string[]) => ({
        targetWhitelist: fields,
        renames: {},
        defaults: {},
        constants: {},
        enumMaps: {}
      });
      anyBindings["customer.upsert"] = {
        bindingId: "customer.upsert",
        machineId: "Customer",
        modelId: "Customer",
        kind: "create",
        requestDelta: emptyDelta(["id", "status", "tier", "creditLimit"]),
        responseDelta: emptyDelta(["id", "status", "tier", "creditLimit"])
      };
      anyBindings["order.place"] = {
        bindingId: "order.place",
        machineId: "Order",
        modelId: "Order",
        kind: "create",
        requestDelta: emptyDelta(["customerId", "amount"]),
        responseDelta: emptyDelta(["id", "customerId", "amount", "appliedDiscountPct", "status"])
      };

      const db = new DatabaseSync(":memory:");
      for (const ddl of generateSchemaDdl(skeleton)) db.exec(ddl);
      const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const ctx = new NodeBackendContextAdapter({
        subject: "alice",
        roles: ["USER"],
        tenantId: "tenant-A",
        claims: { tenantId: "tenant-A" }
      });

      const machine = new SkeletonMachine(skeleton, {
        store,
        uow,
        effects: outbox,
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      // Seed GOLD Customer in tenant-A (creditLimit: 5000) and another Customer in tenant-B
      await machine.dispatch({
        bindingId: "customer.upsert",
        payload: { id: "CUST-GOLD-A", status: "ACTIVE", tier: "GOLD", creditLimit: 5000 }
      });
      await ctx.runWithPrincipal(
        { subject: "bob", roles: ["USER"], tenantId: "tenant-B", claims: { tenantId: "tenant-B" } },
        () =>
          machine.dispatch({
            bindingId: "customer.upsert",
            payload: { id: "CUST-OTHER-TENANT", status: "ACTIVE", tier: "GOLD", creditLimit: 99999 }
          })
      );

      // Cross-tenant lookup attempt from tenant-A to tenant-B's customer MUST fail as notFound!
      const crossTenantAttempt = await machine.dispatch({
        bindingId: "order.place",
        payload: { customerId: "CUST-OTHER-TENANT", amount: 100 }
      });
      assert.equal(crossTenantAttempt.ok, false);
      if (!crossTenantAttempt.ok) {
        assert.equal(crossTenantAttempt.violations?.[0]?.errorKey, "context.customer.notFound");
      }

      // Over credit limit (6000 > 5000) -> rejected by invariant reading context.customer.creditLimit!
      const overLimit = await machine.dispatch({
        bindingId: "order.place",
        payload: { customerId: "CUST-GOLD-A", amount: 6000 }
      });
      assert.equal(overLimit.ok, false);
      if (!overLimit.ok) {
        assert.equal(
          overLimit.violations?.[0]?.errorKey,
          "order.creditLimitOrStatusRejected"
        );
      }

      // Within credit limit (3200 <= 5000) -> DMN reads context.customer.tier === 'GOLD' -> VIP_FAST_TRACK + 10% discount!
      const vipOrder = await machine.dispatch({
        bindingId: "order.place",
        payload: { customerId: "CUST-GOLD-A", amount: 3200 }
      });
      assert.equal(vipOrder.ok, true);
      if (vipOrder.ok) {
        assert.equal(vipOrder.data["status"], "VIP_FAST_TRACK");
        assert.equal(vipOrder.data["appliedDiscountPct"], 10);
      }
      db.close();
    });
  });

  describe("3. Fail-Closed UsmProductionHost, Strict CORS Allowlist & 5-Phase SIGTERM Choreography", () => {
    it("refuses unauthenticated production boot, enforces CORS allowlist/preflight, and executes 5-phase SIGTERM shutdown with final outbox flush", async () => {
      const openApi: JsonObj = {
        openapi: "3.1.0",
        info: { title: "Prod API", version: "1.0.0" },
        paths: {
          "/tickets": {
            post: {
              operationId: "createTicket",
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["title"],
                      properties: { title: { type: "string" } }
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
                        properties: { id: { type: "string" }, title: { type: "string" } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      };

      const skeleton = compileFromMemory({
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "prod-tickets",
          contracts: { api: { openapi: "./api.yaml" } },
          domain: {
            aggregates: {
              Ticket: {
                schema: {
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                    status: { type: "string" }
                  }
                },
                commands: {
                  CreateTicket: { $fromOperation: "api.createTicket" }
                },
                stateMachine: {
                  stateField: "status",
                  initial: "OPEN",
                  createCommand: {
                    command: "CreateTicket",
                    emitEvent: "TicketOpened"
                  },
                  states: { OPEN: { final: true } }
                }
              }
            }
          },
          inbound: {
            openapiBindings: {
              "api.createTicket": { aggregate: "Ticket", kind: "create" }
            }
          },
          outbound: {
            persistence: {
              Ticket: { table: "tickets", camelToSnake: true, optimisticLockColumn: "version" }
            },
            outboxEvents: {
              TicketOpened: { topic: "prod.tickets.opened.v1" }
            }
          }
        },
        contracts: { api: openApi }
      });

      const db = new DatabaseSync(":memory:");
      for (const ddl of generateSchemaDdl(skeleton)) db.exec(ddl);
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

      // 3a. Fail-Closed Security Check: omitting oidcVerifier in default "oidc" mode MUST throw!
      assert.throws(
        () => new UsmProductionHost({ machine, contextAdapter: ctx }),
        (err: unknown) =>
          err instanceof ProductionBootSecurityError &&
          err.message.includes("FAIL_CLOSED_AUTH_MISSING")
      );

      // 3b. Real OIDC + CORS + Background Worker + 5-Phase SIGTERM Choreography
      const issuer = new LocalRs256JwtIssuer("prod-k1", "https://login.post.ch");
      const verifier = new OidcJwksVerifier({
        inlineJwks: issuer.getJwks(),
        expectedIssuer: issuer.issuer
      });
      const broker = new InMemoryKafkaBroker(2);
      const kafkaProducer = new GenericOpenApiKafkaOutboxProducerAdapter(db, skeleton, broker);
      const orchestrator = new UsmEventAndTimerOrchestrator(db);
      orchestrator.registerModule({
        machine,
        runAsSystemPrincipal: (p, fn) => ctx.runWithPrincipal(p, fn)
      });

      const observedPhases: string[] = [];
      let resourcesClosed = false;

      const host = new UsmProductionHost({
        machine,
        contextAdapter: ctx,
        oidcVerifier: verifier,
        idempotencyStore: new SqliteIdempotencyStore(db),
        cors: {
          allowedOrigins: ["https://cockpit.post.ch"],
          allowCredentials: true
        },
        orchestrator,
        kafkaProducer,
        onShutdownPhase: (p) => observedPhases.push(p),
        onCloseResources: () => {
          resourcesClosed = true;
          db.close();
        }
      });

      const { baseUrl } = await host.start(0);

      // Forbidden CORS Origin -> 403 CORS_ORIGIN_FORBIDDEN
      const badOriginRes = await fetch(`${baseUrl}/tickets`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.attacker.test" }
      });
      assert.equal(badOriginRes.status, 403);
      assert.equal(((await badOriginRes.json()) as JsonObj)["code"], "CORS_ORIGIN_FORBIDDEN");

      // Allowed CORS Preflight -> 204
      const preflightOk = await fetch(`${baseUrl}/tickets`, {
        method: "OPTIONS",
        headers: { Origin: "https://cockpit.post.ch" }
      });
      assert.equal(preflightOk.status, 204);
      assert.equal(
        preflightOk.headers.get("access-control-allow-origin"),
        "https://cockpit.post.ch"
      );
      assert.equal(
        preflightOk.headers.get("access-control-allow-headers")?.includes("Idempotency-Key"),
        true
      );

      // Unauthenticated POST -> 401 AUTH_TOKEN_REQUIRED (no insecure header fallback!)
      const unauthRes = await fetch(`${baseUrl}/tickets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-usm-subject": "spoofed-admin",
          "x-usm-roles": "ADMIN"
        },
        body: JSON.stringify({ title: "Should be blocked" })
      });
      assert.equal(unauthRes.status, 401);

      // Authenticated RS256 POST -> 201 + writes event to usm_outbox (not yet flushed to Kafka)
      const jwt = issuer.signJwt({ sub: "clara", roles: ["AGENT"] });
      const okPost = await fetch(`${baseUrl}/tickets`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          Origin: "https://cockpit.post.ch",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ title: "Launch Checklist Ticket" })
      });
      assert.equal(okPost.status, 201);
      assert.equal(
        okPost.headers.get("access-control-expose-headers")?.includes("ETag"),
        true
      );
      assert.equal(broker.readTopic("prod.tickets.opened.v1").length, 0);

      // Execute Graceful Shutdown -> Phase 4 MUST flush pending outbox to Kafka before Phase 5 closes SQLite!
      await host.gracefulShutdown(3_000);

      assert.deepEqual(observedPhases, [
        "1:readiness-draining",
        "2:stop-consumers-and-pollers",
        "3:http-drain-and-close",
        "4:final-outbox-flush",
        "5:close-resources"
      ]);
      assert.equal(broker.readTopic("prod.tickets.opened.v1").length, 1);
      assert.equal(resourcesClosed, true);
    });
  });

  describe("4. DSG / GDPR Automatic PII & Secret Redaction in Audit-Log", () => {
    it("redacts writeOnly, pii, and nested secret fields in usm_audit_log while preserving domain storage values", async () => {
      const skeleton = compileFromMemory({
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "dsg-accounts",
          domain: {
            aggregates: {
              Account: {
                schema: {
                  properties: {
                    id: { type: "string" },
                    holderName: { type: "string" },
                    iban: { type: "string" },
                    apiPassword: { type: "string", writeOnly: true },
                    taxProfile: {
                      type: "object",
                      properties: {
                        canton: { type: "string" },
                        ahvNumber: { type: "string" }
                      }
                    },
                    status: { type: "string" }
                  },
                  delta: {
                    semantics: {
                      iban: { kind: "pii" },
                      "taxProfile.ahvNumber": { kind: "pii" }
                    }
                  }
                }
              }
            }
          },
          outbound: {
            persistence: {
              Account: {
                table: "accounts",
                camelToSnake: true,
                optimisticLockColumn: "version",
                auditTrail: true,
                jsonbColumns: ["taxProfile"]
              }
            }
          }
        }
      });

      const anyBindings = skeleton.bindings as Record<string, unknown>;
      const fields = ["id", "holderName", "iban", "apiPassword", "taxProfile", "status"];
      const delta = {
        targetWhitelist: fields,
        renames: {},
        defaults: {},
        constants: {},
        enumMaps: {}
      };
      anyBindings["acc.create"] = {
        bindingId: "acc.create",
        machineId: "Account",
        modelId: "Account",
        kind: "create",
        requestDelta: delta,
        responseDelta: delta
      };
      anyBindings["acc.history"] = {
        bindingId: "acc.history",
        machineId: "Account",
        modelId: "Account",
        kind: "history",
        requestDelta: delta,
        responseDelta: delta
      };

      const db = new DatabaseSync(":memory:");
      for (const ddl of generateSchemaDdl(skeleton)) db.exec(ddl);
      const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const ctx = new NodeBackendContextAdapter({
        subject: "compliance-officer",
        roles: ["ADMIN"],
        claims: {}
      });
      const machine = new SkeletonMachine(skeleton, {
        store,
        uow,
        effects: outbox,
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      const created = await machine.dispatch({
        bindingId: "acc.create",
        payload: {
          holderName: "Heidi Muster",
          iban: "CH9300762011623852957",
          apiPassword: "super-secret-password",
          taxProfile: {
            canton: "BE",
            ahvNumber: "756.1234.5678.97"
          }
        }
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      // Primary row retains real domain data for business execution
      const storedRow = await store.load("Account", created.id);
      assert.equal(storedRow?.data["iban"], "CH9300762011623852957");
      assert.equal(
        (storedRow?.data["taxProfile"] as JsonObj)["ahvNumber"],
        "756.1234.5678.97"
      );

      // Raw SQLite usm_audit_log & machine.history() contain ZERO plaintext PII or writeOnly secrets!
      const rawAuditRow = db
        .prepare(`SELECT "diff_json" FROM "usm_audit_log" WHERE "aggregate_id" = ?`)
        .get(created.id) as { readonly diff_json: string };
      assert.equal(rawAuditRow.diff_json.includes("CH9300762011623852957"), false);
      assert.equal(rawAuditRow.diff_json.includes("super-secret-password"), false);
      assert.equal(rawAuditRow.diff_json.includes("756.1234.5678.97"), false);

      const hist = await machine.history({ bindingId: "acc.history", targetId: created.id });
      assert.equal(hist.ok, true);
      if (hist.ok) {
        const entryDiff = hist.entries[0]!.diff;
        assert.equal(entryDiff["holderName"], "Heidi Muster");
        assert.equal(entryDiff["iban"], AUDIT_REDACTED_PLACEHOLDER);
        assert.equal(entryDiff["apiPassword"], AUDIT_REDACTED_PLACEHOLDER);
        assert.deepEqual(entryDiff["taxProfile"], {
          canton: "BE",
          ahvNumber: AUDIT_REDACTED_PLACEHOLDER
        });
      }
      db.close();
    });
  });

  describe("5. Claim-Check BlobStoragePort (PDF/Binary Offloading) & Compile-Time i18n Catalog Verifier", () => {
    it("stages binary attachments with SHA-256 & MIME/size policy, verifies HMAC pre-signed tokens, and detects bitrot", async () => {
      const tmpDir = mkdtempSync(resolve(tmpdir(), "usm-blob-claim-"));
      try {
        const secret = "rocket-hmac-signing-secret-2026";
        const memBlob = new InMemoryBlobClaimCheckAdapter({
          signingSecret: secret,
          maxBytes: 1024,
          allowedMimeTypes: ["application/pdf"]
        });
        const fsBlob = new LocalFsBlobClaimCheckAdapter(tmpDir, {
          signingSecret: secret,
          maxBytes: 1024,
          allowedMimeTypes: ["application/pdf"]
        });

        // Reject forbidden MIME (.exe) & oversized payload
        await assert.rejects(
          () =>
            memBlob.stageUpload({
              filename: "malware.exe",
              mimeType: "application/x-msdownload",
              bytes: new Uint8Array([1, 2, 3]),
              uploadedBy: "alice"
            }),
          (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_MIME_FORBIDDEN"
        );

        await assert.rejects(
          () =>
            fsBlob.stageUpload({
              filename: "huge.pdf",
              mimeType: "application/pdf",
              bytes: new Uint8Array(2048),
              uploadedBy: "alice"
            }),
          (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_TOO_LARGE"
        );

        // Stage real PDF bytes into LocalFs Claim-Check store
        const pdfBytes = new TextEncoder().encode("%PDF-1.7 Swiss Post Delivery Receipt #42");
        const claimRef = await fsBlob.stageUpload({
          filename: "../unsafe/path/Lieferschein #42.pdf",
          mimeType: "application/pdf",
          bytes: pdfBytes,
          uploadedBy: "clara"
        });
        assert.equal(claimRef.filename, "Lieferschein__42.pdf");
        assert.equal(claimRef.sizeBytes, pdfBytes.byteLength);
        assert.equal(claimRef.sha256.length, 64);

        const validTok = fsBlob.createPreSignedDownloadToken(claimRef.blobId, 2_000_000_000);
        const downloaded = await fsBlob.downloadWithToken(validTok, 1_900_000_000);
        assert.equal(
          new TextDecoder().decode(downloaded.bytes),
          "%PDF-1.7 Swiss Post Delivery Receipt #42"
        );

        // Expired & tampered pre-signed tokens are rejected with 403
        await assert.rejects(
          () => fsBlob.downloadWithToken(validTok, 2_000_000_001),
          (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_TOKEN_EXPIRED"
        );
        await assert.rejects(
          () => fsBlob.downloadWithToken(`${validTok}tamper`, 1_900_000_000),
          (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_TOKEN_INVALID"
        );

        // Corrupt binary file on disk -> SHA-256 verification catches bitrot!
        writeFileSync(resolve(tmpDir, `${claimRef.blobId}.bin`), "CORRUPTED_BYTES");
        await assert.rejects(
          () => fsBlob.downloadWithToken(validTok, 1_900_000_000),
          (err: unknown) =>
            err instanceof BlobStorageError && err.code === "BLOB_INTEGRITY_MISMATCH"
        );

        assert.equal(await fsBlob.deleteBlob(claimRef.blobId), true);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("verifies multi-locale i18n catalogs (de/fr/it) against compiled Frontend & Backend errorKeys, notifications, and UI labels at build time", () => {
      const feSkeleton = compileFromMemory({
        moduleDoc: {
          usmVersion: "1.0",
          kind: "FrontendModule",
          module: "post-portal",
          models: {
            ParcelForm: {
              ephemeral: true,
              properties: {
                weightKg: { type: "number" }
              }
            }
          },
          rules: {
            fieldPolicies: {
              "ParcelForm.weightKg": {
                validWhen: { "<=": [{ var: "ParcelForm.weightKg" }, 30] },
                errorKey: "parcel.weight.max30kg"
              }
            }
          },
          stateMachine: {
            initial: "edit",
            states: {
              edit: {
                on: {
                  SUBMIT_PARCEL: {
                    target: "done",
                    onSuccess: {
                      notify: { level: "success", key: "parcel.submitted.toast" }
                    }
                  }
                }
              },
              done: {}
            }
          },
          surfaces: {
            root: {
              id: "form",
              archetype: "form",
              model: "ParcelForm",
              triggers: [{ intent: "SUBMIT_PARCEL", role: "primary" }]
            }
          }
        }
      });

      const completeDe = {
        "parcel.weight.max30kg": "Maximal 30 kg erlaubt.",
        "parcel.submitted.toast": "Paket erfolgreich aufgegeben.",
        "post-portal.ParcelForm.weightKg.label": "Gewicht (kg)",
        "post-portal.transitions.SUBMIT_PARCEL": "Paket aufgeben"
      };
      const incompleteFr = {
        "parcel.weight.max30kg": "Maximum 30 kg autorisé.",
        "post-portal.ParcelForm.weightKg.label": "Poids (kg)",
        "post-portal.transitions.SUBMIT_PARCEL": "Expédier le colis"
        // Missing "parcel.submitted.toast"!
      };

      assert.throws(
        () =>
          verifySkeletonI18nCatalog(
            feSkeleton,
            { de: completeDe, fr: incompleteFr },
            { includeUiLabels: true }
          ),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "MISSING_I18N_KEY" &&
          err.message.includes("fr:parcel.submitted.toast")
      );

      const verified = verifySkeletonI18nCatalog(
        feSkeleton,
        {
          de: completeDe,
          fr: { ...incompleteFr, "parcel.submitted.toast": "Colis enregistré avec succès." }
        },
        { includeUiLabels: true }
      );
      assert.equal(verified.requiredKeys.length, 4);
      assert.deepEqual(verified.verifiedLocales, ["de", "fr"]);
    });
  });
});
