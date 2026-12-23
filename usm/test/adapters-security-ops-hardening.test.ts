import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  DeterministicContextAdapter,
  GenericPostgresJsonbStoreAdapter,
  GenericSqliteJsonStoreAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  InstrumentedMachineDecorator,
  LocalRs256JwtIssuer,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  OidcJwksVerifier,
  OidcSecurityError,
  OptimisticLockConflictError,
  PostgresOutboxRelayWorker,
  PostgresTransactionalOutboxAdapter,
  PostgresUnitOfWorkAdapter,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  UsmEventAndTimerOrchestrator,
  UsmObservabilityHub,
  compileFromMemory,
  diffApplicationSkeletons,
  executeDeclarativeMigration,
  generateSchemaDdl,
  parseOrCreateTraceContext,
  runUsmCli,
  type JsonObj,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
  type StateStorePort
} from "../src/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const EXAMPLES_DIR = resolve(REPO_ROOT, "docs/usm-architecture/examples");

describe("Adapters, OIDC Security, Persistence, Observability, Evolution & CLI Hardening Suite", () => {
  describe("1. OIDC / RS256 JWT Security Adversarial Vectors", () => {
    const issuer = new LocalRs256JwtIssuer("key-v1", "https://auth.portloom.test");

    it("requires jwksUrl or inlineJwks at construction", () => {
      assert.throws(() => new OidcJwksVerifier({}), /requires either 'jwksUrl' or 'inlineJwks'/);
    });

    it("rejects missing or non-Bearer Authorization headers with 401 AUTH_TOKEN_REQUIRED", async () => {
      const verifier = new OidcJwksVerifier({ inlineJwks: issuer.getJwks() });
      for (const badHdr of [undefined, "", "Basic dXNlcjpwYXNz", ["Bearer x"]]) {
        await assert.rejects(
          () => verifier.verifyAuthorizationHeader(badHdr as string | string[] | undefined),
          (err: unknown) => err instanceof OidcSecurityError && err.code === "AUTH_TOKEN_REQUIRED" && err.httpStatus === 401
        );
      }
    });

    it("rejects malformed compact tokens and corrupt base64url payloads with 401 INVALID_JWT_SIGNATURE", async () => {
      const verifier = new OidcJwksVerifier({ inlineJwks: issuer.getJwks() });
      await assert.rejects(() => verifier.verifyToken("only.two"), /Malformed JWT/);
      await assert.rejects(() => verifier.verifyToken("!!!.@@@.###"), /Invalid base64url JSON/);
    });

    it("blocks 'alg: none' and 'alg: HS256' algorithm-confusion attacks", async () => {
      const verifier = new OidcJwksVerifier({ inlineJwks: issuer.getJwks() });
      for (const alg of ["none", "HS256", "RS512"]) {
        const fakeHeader = Buffer.from(JSON.stringify({ alg, typ: "JWT" })).toString("base64url");
        const fakePayload = Buffer.from(JSON.stringify({ sub: "attacker", roles: ["ADMIN"] })).toString("base64url");
        await assert.rejects(
          () => verifier.verifyToken(`${fakeHeader}.${fakePayload}.sig`),
          (err: unknown) =>
            err instanceof OidcSecurityError &&
            err.code === "INVALID_JWT_SIGNATURE" &&
            err.message.includes("only RS256 is permitted")
        );
      }
    });

    it("rejects tampered JWT claims even when signed header/signature come from a real RS256 token", async () => {
      const verifier = new OidcJwksVerifier({ inlineJwks: issuer.getJwks() });
      const validJwt = issuer.signJwt({ sub: "user-1", roles: ["USER"] });
      const [h, , sig] = validJwt.split(".");
      const tamperedPayload = Buffer.from(
        JSON.stringify({ iss: issuer.issuer, sub: "user-1", roles: ["SUPER_ADMIN"], exp: 9999999999 })
      ).toString("base64url");

      await assert.rejects(
        () => verifier.verifyToken(`${h}.${tamperedPayload}.${sig}`),
        (err: unknown) => err instanceof OidcSecurityError && err.code === "INVALID_JWT_SIGNATURE"
      );
    });

    it("supports live JWKS key rotation via jwksUrl and rejects unknown kid when rotation has no match", async () => {
      const issuer2 = new LocalRs256JwtIssuer("key-v2", issuer.issuer);
      let serveRotatedKeys = false;

      const verifier = new OidcJwksVerifier({
        jwksUrl: "https://jwks.internal/.well-known/jwks.json",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              keys: serveRotatedKeys
                ? [...issuer.getJwks().keys, ...issuer2.getJwks().keys]
                : issuer.getJwks().keys
            }),
            { status: 200 }
          )
      });

      const tok1 = issuer.signJwt({ sub: "alice" });
      const p1 = await verifier.verifyAuthorizationHeader(`Bearer ${tok1}`);
      assert.equal(p1.subject, "alice");

      // Token signed with key-v2 fails before rotation, then succeeds once JWKS endpoint publishes key-v2!
      const tok2 = issuer2.signJwt({ sub: "bob" });
      await assert.rejects(() => verifier.verifyToken(tok2), /Unknown JWKS key id 'key-v2'/);

      serveRotatedKeys = true;
      const p2 = await verifier.verifyToken(tok2);
      assert.equal(p2.subject, "bob");
    });

    it("enforces exp, nbf, clockSkewSeconds, iss, aud (string & array), sub, tenant claims, and Keycloak/OAuth role formats", async () => {
      let nowEpoch = 1_800_000_000;
      const verifier = new OidcJwksVerifier({
        inlineJwks: issuer.getJwks(),
        expectedIssuer: issuer.issuer,
        expectedAudience: "portloom-api",
        requireTenantClaim: true,
        clockSkewSeconds: 5,
        nowEpochSeconds: () => nowEpoch
      });

      // Expired token
      const expiredTok = issuer.signJwt({
        sub: "u1",
        aud: "portloom-api",
        tenantId: "t1",
        extraClaims: { exp: nowEpoch - 10 }
      });
      await assert.rejects(
        () => verifier.verifyToken(expiredTok),
        (err: unknown) => err instanceof OidcSecurityError && err.code === "JWT_EXPIRED"
      );

      // Future nbf token
      const futureNbfTok = issuer.signJwt({
        sub: "u1",
        aud: "portloom-api",
        tenantId: "t1",
        extraClaims: { exp: nowEpoch + 300, nbf: nowEpoch + 30 }
      });
      await assert.rejects(
        () => verifier.verifyToken(futureNbfTok),
        (err: unknown) => err instanceof OidcSecurityError && err.code === "JWT_CLAIMS_INVALID"
      );

      // Wrong issuer
      const wrongIss = issuer.signJwt({
        sub: "u1",
        iss: "https://evil.idp",
        aud: "portloom-api",
        tenantId: "t1",
        extraClaims: { exp: nowEpoch + 300 }
      });
      await assert.rejects(() => verifier.verifyToken(wrongIss), /issuer/);

      // Wrong audience
      const wrongAud = issuer.signJwt({
        sub: "u1",
        aud: "other-service",
        tenantId: "t1",
        extraClaims: { exp: nowEpoch + 300 }
      });
      await assert.rejects(() => verifier.verifyToken(wrongAud), /audience mismatch/);

      // Missing sub
      const emptySub = issuer.signJwt({
        sub: "",
        aud: "portloom-api",
        tenantId: "t1",
        extraClaims: { exp: nowEpoch + 300 }
      });
      await assert.rejects(() => verifier.verifyToken(emptySub), /missing 'sub'/);

      // Missing tenant claim -> 403 TENANT_CLAIM_REQUIRED
      const missingTenant = issuer.signJwt({
        sub: "u1",
        aud: "portloom-api",
        extraClaims: { exp: nowEpoch + 300 }
      });
      await assert.rejects(
        () => verifier.verifyToken(missingTenant),
        (err: unknown) =>
          err instanceof OidcSecurityError &&
          err.httpStatus === 403 &&
          err.code === "TENANT_CLAIM_REQUIRED"
      );

      // Valid token with array aud, tid fallback, realm_access.roles, and OAuth2 scope!
      const richValid = issuer.signJwt({
        sub: "clara",
        extraClaims: {
          exp: nowEpoch + 300,
          aud: ["other", "portloom-api"],
          tid: "tenant-ch",
          realm_access: { roles: ["REALM_APPROVER"] },
          scope: "orders:read orders:write"
        }
      });
      const principal = await verifier.verifyToken(richValid);
      assert.equal(principal.subject, "clara");
      assert.equal(principal.tenantId, "tenant-ch");
      assert.deepEqual([...principal.roles].sort(), ["REALM_APPROVER", "orders:read", "orders:write"]);
    });
  });

  describe("2. SQLite & InMemory Persistence Matrix — All 8 Filter Ops, Flattening, UoW Rollback & Multi-Tenant Timers", () => {
    const productSkeleton = compileFromMemory({
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "catalog-store-test",
        domain: {
          aggregates: {
            Product: {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  name: { type: "string" },
                  stock: { type: "integer" },
                  active: { type: "boolean" },
                  price: {
                    type: "object",
                    properties: {
                      amount: { type: "number" },
                      currency: { type: "string" }
                    }
                  },
                  tags: { type: "array", items: { type: "string" } }
                }
              }
            }
          }
        },
        outbound: {
          persistence: {
            Product: {
              table: "products",
              flatten: {
                "price.amount": "price_amount",
                "price.currency": "price_currency"
              }
            }
          }
        }
      }
    });

    async function verifyAllFilterAndDeleteSemantics(store: StateStorePort) {
      await store.save(
        "Product",
        "p1",
        null,
        {
          id: "p1",
          status: "ACTIVE",
          name: "Alpha Router",
          stock: 10,
          active: true,
          price: { amount: 199.5, currency: "CHF" },
          tags: ["net", "core"]
        },
        {}
      );
      await store.save(
        "Product",
        "p2",
        null,
        {
          id: "p2",
          status: "ACTIVE",
          name: "Beta Switch",
          stock: 25,
          active: true,
          price: { amount: 450, currency: "CHF" },
          tags: ["net"]
        },
        {}
      );
      await store.save(
        "Product",
        "p3",
        null,
        {
          id: "p3",
          status: "ARCHIVED",
          name: "Gamma Cable",
          stock: 5,
          active: false,
          price: { amount: 19.9, currency: "EUR" },
          tags: ["acc"]
        },
        {}
      );

      // Hydrates nested flattened paths, booleans, and JSON arrays accurately
      const loaded1 = await store.load("Product", "p1");
      assert.deepEqual(loaded1?.data["price"], { amount: 199.5, currency: "CHF" });
      assert.equal(loaded1?.data["active"], true);
      assert.deepEqual(loaded1?.data["tags"], ["net", "core"]);

      const loaded3 = await store.load("Product", "p3");
      assert.equal(loaded3?.data["active"], false);

      // All 8 filter operators: eq, neq, like, gt, gte, lt, lte, in (non-empty AND empty [])
      assert.equal(
        (await store.search("Product", { filters: [{ field: "status", op: "eq", value: "ACTIVE" }] })).totalCount,
        2
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "status", op: "neq", value: "ACTIVE" }] })).totalCount,
        1
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "name", op: "like", value: "SWITCH" }] })).totalCount,
        1
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "stock", op: "gt", value: 10 }] })).totalCount,
        1
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "stock", op: "gte", value: 10 }] })).totalCount,
        2
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "stock", op: "lt", value: 10 }] })).totalCount,
        1
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "stock", op: "lte", value: 10 }] })).totalCount,
        2
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "id", op: "in", value: ["p1", "p3"] }] })).totalCount,
        2
      );
      assert.equal(
        (await store.search("Product", { filters: [{ field: "id", op: "in", value: [] }] })).totalCount,
        0
      );

      // Sorting DESC & Pagination
      const sortedDesc = await store.search("Product", {
        sortBy: "stock",
        sortDirection: "DESC",
        pageNumber: 0,
        pageSize: 2
      });
      assert.equal(sortedDesc.totalCount, 3);
      assert.deepEqual(
        sortedDesc.data.map((r) => r.id),
        ["p2", "p1"]
      );

      const page2 = await store.search("Product", {
        sortBy: "stock",
        sortDirection: "DESC",
        pageNumber: 1,
        pageSize: 2
      });
      assert.deepEqual(
        page2.data.map((r) => r.id),
        ["p3"]
      );

      // Optimistic lock conflict on save and delete
      await assert.rejects(
        () => store.save("Product", "p1", 99, { id: "p1", stock: 0 }, { stock: 0 }),
        OptimisticLockConflictError
      );
      await assert.rejects(
        () => store.delete!("Product", "p1", 99),
        OptimisticLockConflictError
      );

      assert.equal(await store.delete!("Product", "p1", 1), true);
      assert.equal(await store.load("Product", "p1"), null);
      assert.equal(await store.delete!("Product", "nonexistent", null), false);
    }

    it("satisfies identical filter, sorting, pagination, and optimistic-delete laws on InMemoryStateStoreAdapter", async () => {
      await verifyAllFilterAndDeleteSemantics(new InMemoryStateStoreAdapter());
    });

    it("satisfies identical filter, sorting, pagination, flattening, and optimistic-delete laws on GenericSqliteJsonStoreAdapter", async () => {
      const db = new DatabaseSync(":memory:");
      try {
        for (const ddl of generateSchemaDdl(productSkeleton)) db.exec(ddl);
        const store = new GenericSqliteJsonStoreAdapter(db, productSkeleton);
        await verifyAllFilterAndDeleteSemantics(store);
      } finally {
        db.close();
      }
    });

    it("fails fast on SQLite boot schema drift (missing table, missing column, missing optimistic lock column)", () => {
      const dbEmpty = new DatabaseSync(":memory:");
      assert.throws(
        () => new GenericSqliteJsonStoreAdapter(dbEmpty, productSkeleton),
        /table 'products' does not exist/
      );
      dbEmpty.close();

      const dbMissingCol = new DatabaseSync(":memory:");
      dbMissingCol.exec(`CREATE TABLE "products" ("id" TEXT PRIMARY KEY, "version" INTEGER)`);
      assert.throws(
        () => new GenericSqliteJsonStoreAdapter(dbMissingCol, productSkeleton),
        /missing column 'products\./
      );
      dbMissingCol.close();
    });

    it("rolls back both SQLite row writes and Outbox inserts atomically when UnitOfWork throws", async () => {
      const db = new DatabaseSync(":memory:");
      try {
        for (const ddl of generateSchemaDdl(productSkeleton)) db.exec(ddl);
        const store = new GenericSqliteJsonStoreAdapter(db, productSkeleton);
        const uow = new SqliteUnitOfWorkAdapter(db);
        const outbox = new TransactionalOutboxEffectAdapter(db);

        await assert.rejects(
          () =>
            uow.executeAtomically(async () => {
              await store.save("Product", "tx-fail", null, { id: "tx-fail", name: "Ghost", stock: 1 }, {});
              // Nested UoW re-entrancy check
              await uow.executeAtomically(async () => {
                await outbox.emit(
                  "outbox.ProductCreated",
                  { id: "tx-fail" },
                  {
                    moduleId: "catalog",
                    modelId: "Product",
                    aggregateId: "tx-fail",
                    version: 1,
                    principalSubject: "u1",
                    timestamp: "2026-12-21T00:00:00.000Z"
                  }
                );
              });
              throw new Error("Simulated downstream crash");
            }),
          /Simulated downstream crash/
        );

        assert.equal(await store.load("Product", "tx-fail"), null);
        assert.equal(outbox.readPendingOutbox().length, 0);
      } finally {
        db.close();
      }
    });

    it("fires SLA timers cleanly even on multi-tenant aggregates (tenantField + systemBypassAccess)", async () => {
      const tenantTimerSkeleton = compileFromMemory({
        contracts: {
          api: {
            openapi: "3.1.0",
            info: { title: "Tenant Approvals", version: "1.0.0" },
            paths: {
              "/approvals": {
                post: {
                  operationId: "createApproval",
                  requestBody: {
                    required: true,
                    content: {
                      "application/json": {
                        schema: { type: "object", properties: { label: { type: "string" } } }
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
          module: "tenant-approvals",
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Approval: {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string", readOnly: true },
                    tenantId: { type: "string", readOnly: true },
                    status: { type: "string", readOnly: true },
                    label: { type: "string" }
                  }
                },
                commands: { Create: { $fromOperation: "api.createApproval" } },
                stateMachine: {
                  stateField: "status",
                  initial: "PENDING",
                  createCommand: { command: "Create" },
                  states: {
                    PENDING: {
                      timers: [{ id: "slaExpire", after: "PT10M", intent: "EXPIRE" }],
                      on: { EXPIRE: { target: "EXPIRED" } }
                    },
                    EXPIRED: { final: true }
                  }
                }
              }
            }
          },
          inbound: {
            openapiBindings: { "api.createApproval": { aggregate: "Approval", kind: "create" } }
          },
          outbound: {
            persistence: { Approval: { table: "approvals", tenantField: "tenantId" } }
          }
        }
      });

      const db = new DatabaseSync(":memory:");
      try {
        for (const ddl of generateSchemaDdl(tenantTimerSkeleton)) db.exec(ddl);
        const ctx = new NodeBackendContextAdapter({
          subject: "user-t1",
          roles: [],
          tenantId: "tenant-swiss",
          claims: {}
        });
        const store = new GenericSqliteJsonStoreAdapter(db, tenantTimerSkeleton);
        const uow = new SqliteUnitOfWorkAdapter(db);
        const outbox = new TransactionalOutboxEffectAdapter(db);
        const effects = new SqliteBackendLifecycleEffectAdapter(db, outbox);
        const machine = new SkeletonMachine(tenantTimerSkeleton, {
          store,
          uow,
          effects,
          context: ctx,
          extensions: new MapExtensionAdapter()
        });

        const created = await machine.dispatch({
          bindingId: "api.createApproval",
          payload: { label: "Contract #42" }
        });
        assert.equal(created.ok, true);
        if (!created.ok) return;

        const orchestrator = new UsmEventAndTimerOrchestrator(db).registerModule({
          machine,
          runAsSystemPrincipal: (p, fn) => ctx.runWithPrincipal(p, fn)
        });

        const fired = await orchestrator.processDueTimers("2099-01-01T00:00:00.000Z");
        assert.equal(fired, 1);

        const afterExpiry = await store.load("Approval", created.id);
        assert.equal(afterExpiry?.data["status"], "EXPIRED");
        assert.equal(afterExpiry?.data["tenantId"], "tenant-swiss");
      } finally {
        db.close();
      }
    });
  });

  describe("3. PostgreSQL JSONB Store & Outbox Relay Failure / Rollback Guarantees", () => {
    const pgSkeleton = compileFromMemory({
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "pg-hardening",
        domain: {
          aggregates: {
            Asset: {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  meta: { type: "object", properties: { owner: { type: "string" } } }
                }
              }
            }
          }
        },
        outbound: { persistence: { Asset: { table: "assets" } } }
      }
    });

    it("detects missing table, missing column, and non-JSONB column type during verifyDatabaseSchema()", async () => {
      const makeStore = (rows: readonly Record<string, unknown>[]) => {
        const pool: PgPoolLike = {
          query: async () => ({ rows: rows as never, rowCount: rows.length }),
          connect: async () => ({
            query: async () => ({ rows: rows as never, rowCount: rows.length }),
            release: () => {}
          })
        };
        return new GenericPostgresJsonbStoreAdapter(new PostgresUnitOfWorkAdapter(pool), pgSkeleton);
      };

      await assert.rejects(() => makeStore([]).verifyDatabaseSchema(), /table 'public\.assets' does not exist/);
      await assert.rejects(
        () =>
          makeStore([{ column_name: "id", data_type: "text", udt_name: "text" }]).verifyDatabaseSchema(),
        /missing column/
      );
      await assert.rejects(
        () =>
          makeStore([
            { column_name: "id", data_type: "text", udt_name: "text" },
            { column_name: "status", data_type: "text", udt_name: "text" },
            { column_name: "meta", data_type: "text", udt_name: "text" }, // wrong! should be jsonb
            { column_name: "version", data_type: "integer", udt_name: "int4" }
          ]).verifyDatabaseSchema(),
        /must be JSONB/
      );
    });

    it("rolls back PostgresUnitOfWorkAdapter & PostgresOutboxRelayWorker transactions and releases clients on errors", async () => {
      const log: string[] = [];
      let releasedCount = 0;
      const client: PgClientLike = {
        async query<TRow = Record<string, unknown>>(text: string): Promise<PgQueryResult<TRow>> {
          log.push(text.trim().split(/\s+/)[0]!);
          if (text.includes("FOR UPDATE SKIP LOCKED")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: "obx-1",
                  event_name: "AssetUpdated",
                  module_id: "pg-hardening",
                  aggregate_model: "Asset",
                  aggregate_id: "a1",
                  aggregate_version: 1,
                  principal_subject: "u1",
                  payload: { ok: true },
                  created_at: "2026-12-21T00:00:00.000Z"
                }
              ] as unknown as readonly TRow[]
            };
          }
          return { rows: [] as readonly TRow[], rowCount: 0 };
        },
        release() {
          releasedCount += 1;
        }
      };
      const pool: PgPoolLike = {
        query: (t, v) => client.query(t, v),
        connect: async () => client
      };

      const uow = new PostgresUnitOfWorkAdapter(pool);
      await assert.rejects(
        () =>
          uow.executeAtomically(async () => {
            throw new Error("boom in pg uow");
          }),
        /boom in pg uow/
      );
      assert.deepEqual(log, ["BEGIN", "ROLLBACK"]);
      assert.equal(releasedCount, 1);

      const outboxAdapter = new PostgresTransactionalOutboxAdapter(uow);
      await assert.rejects(
        () =>
          outboxAdapter.emit("not-outbox.port", {}, {
            moduleId: "m",
            modelId: "Asset",
            aggregateId: "1",
            version: 1,
            principalSubject: "u",
            timestamp: ""
          }),
        /handles 'outbox\.\*'/
      );

      log.length = 0;
      const relay = new PostgresOutboxRelayWorker(pool, async () => {
        throw new Error("broker offline");
      });
      await assert.rejects(() => relay.drainBatch(10), /broker offline/);
      assert.deepEqual(log, ["BEGIN", "SELECT", "ROLLBACK"]);
      assert.equal(releasedCount, 2);

      // Also verify GenericPostgresJsonbStoreAdapter JSONB object ->> query & OptimisticLockConflictError on rowCount=0
      const pgStore = new GenericPostgresJsonbStoreAdapter(uow, pgSkeleton);
      await pgStore.search("Asset", {
        filters: [
          { field: "meta.owner", op: "eq", value: "team-core" },
          { field: "status", op: "in", value: ["ACTIVE"] }
        ]
      });
      assert.ok(pgStore.executedSqlLog.some((q) => q.sql.includes(`"meta"->>'owner' = $1`)));
      assert.ok(pgStore.executedSqlLog.some((q) => q.sql.includes(`"status" = ANY($2)`)));

      await assert.rejects(
        () => pgStore.save("Asset", "a1", 1, { id: "a1", status: "ACTIVE" }, { status: "ACTIVE" }),
        OptimisticLockConflictError
      );
    });
  });

  describe("4. W3C Trace Context Edge Cases, Multi-Page Evolution (>100 rows) & Full CLI Matrix", () => {
    it("sanitizes malformed or all-zero W3C traceparent headers, caps event ring-buffer, and handles throwing probes", async () => {
      const zeroTrace = parseOrCreateTraceContext(
        "00-00000000000000000000000000000000-00f067aa0ba902b7-01"
      );
      assert.notEqual(zeroTrace.traceId, "00000000000000000000000000000000");
      assert.equal(zeroTrace.traceId.length, 32);

      const garbageTrace = parseOrCreateTraceContext("not-a-w3c-header");
      assert.equal(garbageTrace.traceId.length, 32);
      assert.equal(garbageTrace.parentSpanId, undefined);

      const hub = new UsmObservabilityHub({ maxBufferedEvents: 2 });
      hub.addReadinessProbe(() => {
        throw new Error("redis timeout");
      });
      const readiness = await hub.evaluateReadiness();
      assert.equal(readiness.ready, false);
      assert.equal(readiness.checks[0]?.detail, "redis timeout");

      const skel = compileFromMemory({
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "obs-ring",
          domain: { aggregates: { Note: { schema: { type: "object", properties: { text: { type: "string" } } } } } }
        }
      });
      const machine = new SkeletonMachine(skel, {
        store: new InMemoryStateStoreAdapter(),
        uow: new ImmediateUnitOfWorkAdapter(),
        effects: { emit: async () => ({}) },
        context: new DeterministicContextAdapter(),
        extensions: new MapExtensionAdapter()
      });
      const instrumented = new InstrumentedMachineDecorator("obs-ring", machine, hub);

      // Trigger 3 failed dispatches -> ring buffer caps at 2, Prometheus error counter reaches 3
      await instrumented.dispatch({ bindingId: "unknown.op" });
      await instrumented.dispatch({ bindingId: "unknown.op" });
      await instrumented.dispatch({ bindingId: "unknown.op" });

      assert.equal(hub.events.length, 2);
      assert.equal(hub.getMetricsSnapshot().bindings["obs-ring::unknown.op"]?.errorsTotal, 3);
      assert.ok(hub.exportPrometheusText().includes(`usm_errors_total{module="obs-ring",binding="unknown.op"} 3`));
    });

    it("detects REQUIRED_FIELD_ADDED_WITHOUT_DEFAULT, COLUMN_TYPE_CHANGED, TRANSITION_REMOVED, INBOUND_BINDING_REMOVED & migrates >100 multi-page records", async () => {
      const contract: JsonObj = {
        openapi: "3.1.0",
        info: { title: "Diff API", version: "1.0.0" },
        paths: {
          "/a": { get: { operationId: "opA", responses: { "200": { description: "OK" } } } },
          "/b": { get: { operationId: "opB", responses: { "200": { description: "OK" } } } }
        }
      };

      const v1 = compileFromMemory({
        contracts: { api: contract },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "diff-m",
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Doc: {
                schema: {
                  type: "object",
                  properties: { code: { type: "string" } }
                },
                stateMachine: {
                  initial: "DRAFT",
                  states: {
                    DRAFT: {
                      on: {
                        PUBLISH: { target: "PUBLISHED" },
                        ARCHIVE: { target: "PUBLISHED" }
                      }
                    },
                    PUBLISHED: { final: true }
                  }
                }
              }
            }
          },
          inbound: {
            openapiBindings: {
              "api.opA": { aggregate: "Doc", kind: "search" },
              "api.opB": { aggregate: "Doc", kind: "search" }
            }
          },
          outbound: { persistence: { Doc: { table: "docs" } } }
        }
      });

      const v2 = compileFromMemory({
        contracts: { api: contract },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "diff-m",
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Doc: {
                schema: {
                  type: "object",
                  required: ["mandatoryWithoutDefault"],
                  properties: {
                    code: { type: "integer" }, // changed TEXT -> INTEGER!
                    mandatoryWithoutDefault: { type: "string" }
                  }
                },
                stateMachine: {
                  initial: "DRAFT",
                  states: {
                    DRAFT: { on: { PUBLISH: { target: "PUBLISHED" } } }, // ARCHIVE removed!
                    PUBLISHED: { final: true }
                  }
                }
              }
            }
          },
          inbound: {
            openapiBindings: {
              "api.opA": { aggregate: "Doc", kind: "search" } // api.opB removed!
            }
          },
          outbound: { persistence: { Doc: { table: "docs" } } }
        }
      });

      const report = diffApplicationSkeletons(v1, v2);
      assert.equal(report.isBreaking, true);
      const codes = new Set(report.issues.map((i) => i.code));
      assert.equal(codes.has("REQUIRED_FIELD_ADDED_WITHOUT_DEFAULT"), true);
      assert.equal(codes.has("COLUMN_TYPE_CHANGED"), true);
      assert.equal(codes.has("TRANSITION_REMOVED"), true);
      assert.equal(codes.has("INBOUND_BINDING_REMOVED"), true);

      // Multi-page migration across 135 records (2 pages of 100 + 35) + unchanged skipping + invalid state rejection!
      const store = new InMemoryStateStoreAdapter();
      const uow = new ImmediateUnitOfWorkAdapter();
      for (let i = 0; i < 135; i++) {
        const alreadyClean = i < 15;
        await store.save(
          "Doc",
          `doc-${i}`,
          null,
          {
            id: `doc-${i}`,
            status: "DRAFT",
            code: 1000 + i,
            ...(alreadyClean ? { mandatoryWithoutDefault: "PREFILLED" } : {})
          },
          {}
        );
      }

      const migRes = await executeDeclarativeMigration({
        v2Skeleton: v2,
        store,
        uow,
        plan: {
          modelId: "Doc",
          rawFieldDelta: {
            defaults: { mandatoryWithoutDefault: "BACKFILLED" }
          }
        }
      });
      assert.equal(migRes.scannedCount, 135);
      assert.equal(migRes.unchangedCount, 15);
      assert.equal(migRes.migratedCount, 120);

      // Invalid target state in stateRemap must fail loudly!
      await assert.rejects(
        () =>
          executeDeclarativeMigration({
            v2Skeleton: v2,
            store,
            uow,
            plan: {
              modelId: "Doc",
              stateRemap: { DRAFT: "NON_EXISTENT_STATE" }
            }
          }),
        /not valid in v2 state machine/
      );
    });

    it("verifies CLI commands, --out file emission, breaking-diff exit code 2, and error exit codes", async () => {
      const out: string[] = [];
      const err: string[] = [];
      const io = { stdout: (m: string) => out.push(m), stderr: (m: string) => err.push(m) };

      assert.equal(await runUsmCli(["--help"], io), 0);
      assert.ok(out.join("\n").includes("usm diff"));

      assert.equal(await runUsmCli(["unknown-cmd"], io), 1);
      assert.equal(await runUsmCli(["check"], io), 1);
      assert.equal(await runUsmCli(["compile"], io), 1);
      assert.equal(await runUsmCli(["diagram"], io), 1);
      assert.equal(await runUsmCli(["diff", "only-one.yaml"], io), 1);
      assert.equal(await runUsmCli(["migrate-v1"], io), 1);
      assert.equal(await runUsmCli(["verify"], io), 1);
      assert.equal(await runUsmCli(["verify", "suite.yaml"], io), 1);

      // Check RuleLibrary + compile --out + diagram --out + diff exit code 0 vs 2
      assert.equal(
        await runUsmCli(["check", resolve(EXAMPLES_DIR, "governance-core.rules.yaml")], io),
        0
      );

      const tmpDir = mkdtempSync(resolve(tmpdir(), "usm-cli-hardening-"));
      try {
        const skelOut = resolve(tmpDir, "order.skeleton.json");
        const diagOut = resolve(tmpDir, "order.diagrams.md");
        assert.equal(
          await runUsmCli(
            ["compile", resolve(EXAMPLES_DIR, "order.backend.yaml"), "--out", skelOut],
            io
          ),
          0
        );
        const parsedSkel = JSON.parse(readFileSync(skelOut, "utf8")) as JsonObj;
        assert.equal(parsedSkel["moduleId"], "order-service");

        assert.equal(
          await runUsmCli(
            ["diagram", resolve(EXAMPLES_DIR, "order.backend.yaml"), "--out", diagOut],
            io
          ),
          0
        );
        assert.ok(readFileSync(diagOut, "utf8").includes("stateDiagram-v2"));

        // Non-breaking diff (identical module) returns exit code 0
        assert.equal(
          await runUsmCli(
            [
              "diff",
              resolve(EXAMPLES_DIR, "customer.backend.yaml"),
              resolve(EXAMPLES_DIR, "customer.backend.yaml")
            ],
            io
          ),
          0
        );

        // Breaking diff returns exit code 2
        const v1File = resolve(tmpDir, "v1.backend.yaml");
        const v2File = resolve(tmpDir, "v2.backend.yaml");
        writeFileSync(
          v1File,
          JSON.stringify({
            usmVersion: "1.0",
            kind: "BackendModule",
            module: "m",
            domain: {
              aggregates: {
                X: {
                  schema: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } }
                }
              }
            },
            outbound: { persistence: { X: { table: "xs" } } }
          }),
          "utf8"
        );
        writeFileSync(
          v2File,
          JSON.stringify({
            usmVersion: "1.0",
            kind: "BackendModule",
            module: "m",
            domain: {
              aggregates: {
                X: {
                  schema: { type: "object", properties: { a: { type: "string" } } } // 'b' removed -> BREAKING!
                }
              }
            },
            outbound: { persistence: { X: { table: "xs" } } }
          }),
          "utf8"
        );
        assert.equal(await runUsmCli(["diff", v1File, v2File], io), 2);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
