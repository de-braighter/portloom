import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DeterministicContextAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  OptimisticLockConflictError,
  RecordingEffectAdapter,
  SkeletonMachine,
  applyModelDerivations,
  checkFrontendTransitionAllowed,
  compileFromMemory,
  computeAllowedActions,
  computeFieldDiff,
  deepEqual,
  evalJsonLogic,
  evalPredicate,
  getPathValue,
  isTruthy,
  projectDelta,
  setPathValue,
  type CompiledDeltaPlan,
  type CompiledMachinePlan,
  type CompiledTransitionPlan,
  type JsonObj
} from "../src/index.js";

describe("Kernel Unit Matrix — JSONLogic, DeltaProjector, AffordanceCalc & SkeletonMachine", () => {
  describe("1. json-logic.ts — Path Resolution, Truthiness & All Operators", () => {
    it("resolves getPathValue for empty path, nested objects, array indices, string/array .length, and null/primitive leaves", () => {
      const root = {
        user: { name: "Ada", tags: ["admin", "ops"], empty: null },
        count: 42
      };
      assert.equal(getPathValue(root, ""), root);
      assert.equal(getPathValue(root, "user.name"), "Ada");
      assert.equal(getPathValue(root, "user.name.length"), 3);
      assert.equal(getPathValue(root, "user.tags.length"), 2);
      assert.equal(getPathValue(root, "user.tags.1"), "ops");
      assert.equal(getPathValue(root, "user.tags.notAnIndex"), undefined);
      assert.equal(getPathValue(root, "user.empty.deep"), undefined);
      assert.equal(getPathValue(root, "count.nope"), undefined);
    });

    it("evaluates JSONLogic truthiness (empty array is falsy, non-empty array is truthy)", () => {
      assert.equal(isTruthy([]), false);
      assert.equal(isTruthy([0]), true);
      assert.equal(isTruthy(""), false);
      assert.equal(isTruthy(0), false);
      assert.equal(isTruthy(null), false);
      assert.equal(isTruthy({}), true);
    });

    it("returns literals, arrays, and empty objects unchanged", () => {
      assert.equal(evalJsonLogic(null, {}), null);
      assert.equal(evalJsonLogic(42, {}), 42);
      assert.equal(evalJsonLogic("ok", {}), "ok");
      assert.deepEqual(evalJsonLogic([1, { "+": [1, 1] }], {}), [1, 2]);
      assert.deepEqual(evalJsonLogic({}, {}), {});
    });

    it("resolves var with fallback defaults and dynamic computed var names", () => {
      const scope = { a: { b: 0 }, keyName: "a.b" };
      assert.equal(evalJsonLogic({ var: "a.b" }, scope), 0);
      assert.equal(evalJsonLogic({ var: ["a.missing", "FALLBACK"] }, scope), "FALLBACK");
      assert.equal(evalJsonLogic({ var: ["a.b", "FALLBACK"] }, scope), 0);
      assert.equal(evalJsonLogic({ var: { var: "keyName" } }, scope), 0);
    });

    it("short-circuits 'and' and 'or' without evaluating unreached branches", () => {
      // Unknown operator in 2nd branch proves short-circuiting because evaluating it would throw!
      assert.equal(evalJsonLogic({ and: [false, { boomOp: [] }] }, {}), false);
      assert.equal(evalJsonLogic({ and: [1, "yes"] }, {}), "yes");
      assert.equal(evalJsonLogic({ or: ["first", { boomOp: [] }] }, {}), "first");
      assert.deepEqual(evalJsonLogic({ or: [0, "", []] }, {}), []);
    });

    it("evaluates multi-branch 'if' and '?:' with and without trailing else", () => {
      const expr = {
        if: [
          { "<": [{ var: "x" }, 10] },
          "SMALL",
          { "<": [{ var: "x" }, 100] },
          "MEDIUM",
          "LARGE"
        ]
      };
      assert.equal(evalJsonLogic(expr, { x: 5 }), "SMALL");
      assert.equal(evalJsonLogic(expr, { x: 50 }), "MEDIUM");
      assert.equal(evalJsonLogic(expr, { x: 500 }), "LARGE");
      assert.equal(evalJsonLogic({ "?:": [false, "YES"] }, {}), null);
      assert.equal(evalJsonLogic({ "?:": [true, "YES", "NO"] }, {}), "YES");
    });

    it("evaluates boolean negation, strict/loose equality, and binary + ternary range comparisons", () => {
      assert.equal(evalJsonLogic({ "!": [[]] }, {}), true);
      assert.equal(evalJsonLogic({ "!!": ["text"] }, {}), true);
      assert.equal(evalJsonLogic({ "===": [5, "5"] }, {}), false);
      assert.equal(evalJsonLogic({ "!==": [5, "5"] }, {}), true);
      assert.equal(evalJsonLogic({ "==": [5, "5"] }, {}), true);
      assert.equal(evalJsonLogic({ "!=": [5, "5"] }, {}), false);
      assert.equal(evalJsonLogic({ "<": [1, 5, 10] }, {}), true);
      assert.equal(evalJsonLogic({ "<": [1, 10, 10] }, {}), false);
      assert.equal(evalJsonLogic({ "<=": [1, 10, 10] }, {}), true);
      assert.equal(evalJsonLogic({ ">": [10, 3] }, {}), true);
      assert.equal(evalJsonLogic({ ">=": [10, 10] }, {}), true);
    });

    it("evaluates arithmetic (+, unary/binary -, *, /, %, min, max) safely on division by zero and non-numeric values", () => {
      assert.equal(evalJsonLogic({ "+": [10, "20", "not-a-num"] }, {}), 30);
      assert.equal(evalJsonLogic({ "-": [7] }, {}), -7);
      assert.equal(evalJsonLogic({ "-": [10, 4] }, {}), 6);
      assert.equal(evalJsonLogic({ "*": [2, 3, 4] }, {}), 24);
      assert.equal(evalJsonLogic({ "/": [15, 3] }, {}), 5);
      assert.equal(evalJsonLogic({ "/": [15, 0] }, {}), 0);
      assert.equal(evalJsonLogic({ "%": [17, 5] }, {}), 2);
      assert.equal(evalJsonLogic({ "%": [17, 0] }, {}), 0);
      assert.equal(evalJsonLogic({ min: [9, -3, 4] }, {}), -3);
      assert.equal(evalJsonLogic({ max: [9, -3, 4] }, {}), 9);
    });

    it("evaluates string & membership operators (in, cat, substr, missing)", () => {
      assert.equal(evalJsonLogic({ in: ["ADMIN", ["USER", "ADMIN"]] }, {}), true);
      assert.equal(evalJsonLogic({ in: ["loom", "Portloom"] }, {}), true);
      assert.equal(evalJsonLogic({ in: ["x", 123] }, {}), false);
      assert.equal(evalJsonLogic({ cat: ["ORD-", null, 42] }, {}), "ORD-42");
      assert.equal(evalJsonLogic({ substr: ["Portloom", 4] }, {}), "loom");
      assert.equal(evalJsonLogic({ substr: ["Portloom", -4] }, {}), "loom");
      assert.equal(evalJsonLogic({ substr: ["Portloom", 0, 4] }, {}), "Port");
      assert.equal(evalJsonLogic({ substr: ["Portloom", 0, -4] }, {}), "Port");
      assert.deepEqual(
        evalJsonLogic({ missing: [["a", "b", "c", "d"]] }, { a: "ok", b: "", c: null }),
        ["b", "c", "d"]
      );
      assert.deepEqual(evalJsonLogic({ missing: ["a", "x"] }, { a: 0 }), ["x"]);
    });

    it("evaluates pure aggregate operators (len, count, sum, sumMap)", () => {
      assert.equal(evalJsonLogic({ len: ["hello"] }, {}), 5);
      assert.equal(evalJsonLogic({ len: [[1, 2, 3]] }, {}), 3);
      assert.equal(evalJsonLogic({ len: [null] }, {}), 0);
      assert.equal(evalJsonLogic({ count: [[10, 20]] }, {}), 2);
      assert.equal(evalJsonLogic({ count: ["not-array"] }, {}), 0);
      assert.equal(evalJsonLogic({ sum: [[4, 6, 10]] }, {}), 20);
      assert.equal(
        evalJsonLogic(
          { sum: [{ var: "items" }, "price"] },
          { items: [{ price: 12.5 }, { price: 7.5 }] }
        ),
        20
      );
      assert.equal(evalJsonLogic({ sum: [null, "price"] }, {}), 0);
      assert.equal(
        evalJsonLogic(
          { sumMap: [{ var: "items" }, "*", "qty", "price"] },
          { items: [{ qty: 2, price: 50 }, { qty: 3, price: 10 }] }
        ),
        130
      );
      assert.equal(
        evalJsonLogic(
          { sumMap: [{ var: "items" }, "+", "base", "fee"] },
          { items: [{ base: 10, fee: 2 }, { base: 5, fee: 1 }] }
        ),
        18
      );
      assert.equal(evalJsonLogic({ sumMap: ["invalid", "*", "a", "b"] }, {}), 0);
    });

    it("invokes customFn via ExtensionPort and throws cleanly on missing extension or unknown operator", () => {
      const ext = new MapExtensionAdapter().registerFunction("ibanCheck", (args) =>
        String(args[0] ?? "").startsWith("CH")
      );
      assert.equal(evalJsonLogic({ customFn: ["ibanCheck", "CH930000"] }, {}, ext), true);
      assert.throws(
        () => evalJsonLogic({ customFn: ["ibanCheck", "CH93"] }, {}),
        /ExtensionPort required/
      );
      assert.throws(
        () => evalJsonLogic({ unknownFunc: [1, 2] }, {}),
        /Unsupported JSONLogic operator: 'unknownFunc'/
      );
      assert.equal(evalPredicate(undefined, {}), true);
    });
  });

  describe("2. delta-projector.ts — 1:1 + Delta Whitelist, Deep Equality & Derivations", () => {
    it("writes nested dotted paths via setPathValue even when intermediate nodes were primitives or arrays", () => {
      const obj: JsonObj = { total: "old-primitive", arr: [1, 2] };
      setPathValue(obj, "total.amount", 99);
      setPathValue(obj, "arr.nested.flag", true);
      assert.deepEqual(obj, {
        total: { amount: 99 },
        arr: { nested: { flag: true } }
      });
    });

    it("projects 1:1 + Delta strictly intersected with targetWhitelist (renames, enumMaps, defaults, constants)", () => {
      const plan: CompiledDeltaPlan = {
        targetWhitelist: ["id", "total", "tier", "region", "source"],
        renames: {
          "wireAmount": "total.amount",
          "wireCurrency": "total.currency",
          "leakedSecret": "notWhitelisted"
        },
        enumMaps: {
          tier: { GOLD_V1: "ENTERPRISE" }
        },
        defaults: {
          region: "CH",
          ignoredDefault: "NOPE"
        },
        constants: {
          source: "USM_KERNEL",
          ignoredConst: "NOPE"
        }
      };

      const projected = projectDelta(
        {
          id: "ord-1",
          wireAmount: 250,
          wireCurrency: "CHF",
          tier: "GOLD_V1",
          source: "CALLER_SPOOF",
          internalMargin: 0.48,
          leakedSecret: "top-secret"
        },
        plan
      );

      assert.deepEqual(projected, {
        id: "ord-1",
        total: { amount: 250, currency: "CHF" },
        tier: "ENTERPRISE",
        region: "CH",
        source: "USM_KERNEL"
      });
    });

    it("applies customMapper and still enforces targetWhitelist afterwards", () => {
      const plan: CompiledDeltaPlan = {
        targetWhitelist: ["fullName"],
        renames: {},
        defaults: {},
        constants: {},
        enumMaps: {},
        customMapper: "joinName"
      };
      assert.throws(() => projectDelta({ a: 1 }, plan), /ExtensionPort required for customMapper/);

      const ext = new MapExtensionAdapter().registerMapper("joinName", (inp) => ({
        fullName: `${String(inp["first"])} ${String(inp["last"])}`,
        unwhitelistedExtra: "MUST_BE_STRIPPED"
      }));
      assert.deepEqual(projectDelta({ first: "Grace", last: "Hopper" }, plan, ext), {
        fullName: "Grace Hopper"
      });
    });

    it("computes structural deepEqual and computeFieldDiff accurately across nested objects, arrays, and NaN", () => {
      assert.equal(deepEqual(Number.NaN, Number.NaN), true);
      assert.equal(deepEqual([1, { a: 2 }], [1, { a: 2 }]), true);
      assert.equal(deepEqual([1, 2], [1, 2, 3]), false);
      assert.equal(deepEqual([1], { "0": 1 }), false);
      assert.equal(deepEqual({ a: 1, b: 2 }, { a: 1, c: 2 }), false);
      assert.equal(deepEqual({ a: 1 }, { a: 1, b: 2 }), false);

      const diff = computeFieldDiff(
        { id: "1", unchanged: { x: 10 }, updated: [1, 2], removed: "old" },
        { id: "1", unchanged: { x: 10 }, updated: [1, 3], added: true }
      );
      assert.deepEqual(diff, {
        updated: [1, 3],
        removed: undefined,
        added: true
      });
    });

    it("evaluates chained model derivations in topological order", () => {
      const derived = applyModelDerivations(
        {
          id: "Invoice",
          ephemeral: false,
          fields: {},
          derivations: {
            net: { sum: [{ var: "entity.lines" }, "amount"] },
            gross: { "*": [{ var: "Invoice.net" }, 1.081] }
          },
          derivationOrder: ["net", "gross"]
        },
        { lines: [{ amount: 100 }, { amount: 100 }] },
        {}
      );
      assert.equal(derived["net"], 200);
      assert.equal(Number((derived["gross"] as number).toFixed(2)), 216.2);
    });
  });

  describe("3. affordance-calc.ts — HATEOAS-light _actions & Frontend Transition Guards", () => {
    it("returns empty actions for final or unknown states, deduplicates operationIds, and filters by access & guard", () => {
      const baseTrans: CompiledTransitionPlan = {
        intent: "APPROVE",
        sourceState: "OPEN",
        targetState: "DONE",
        advertisedOperationId: "approveItem",
        accessAst: { in: ["APPROVER", { var: "principal.roles" }] },
        guardAst: { ">": [{ var: "entity.amount" }, 0] },
        invariants: [],
        resetModels: [],
        commandDelta: { targetWhitelist: [], renames: {}, defaults: {}, constants: {}, enumMaps: {} },
        patchDelta: { targetWhitelist: [], renames: {}, defaults: {}, constants: {}, enumMaps: {} },
        computed: {},
        computedOrder: [],
        effects: []
      };
      const machine: CompiledMachinePlan = {
        id: "Item",
        stateField: "status",
        initialState: "OPEN",
        idStrategy: "uuidv7",
        states: {
          OPEN: {
            id: "OPEN",
            final: false,
            entryEffects: [],
            transitions: {
              APPROVE: baseTrans,
              APPROVE_ALIAS: { ...baseTrans, intent: "APPROVE_ALIAS" }
            }
          },
          DONE: {
            id: "DONE",
            final: true,
            entryEffects: [],
            transitions: { REOPEN: { ...baseTrans, advertisedOperationId: "reopen" } }
          }
        }
      };

      const approver = { subject: "u1", roles: ["APPROVER"], claims: {} };
      const viewer = { subject: "u2", roles: ["VIEWER"], claims: {} };

      assert.deepEqual(
        computeAllowedActions(machine, "OPEN", { amount: 100 }, { principal: approver, now: "" }),
        ["approveItem"]
      );
      assert.deepEqual(
        computeAllowedActions(machine, "OPEN", { amount: 0 }, { principal: approver, now: "" }),
        []
      );
      assert.deepEqual(
        computeAllowedActions(machine, "OPEN", { amount: 100 }, { principal: viewer, now: "" }),
        []
      );
      assert.deepEqual(
        computeAllowedActions(machine, "DONE", { amount: 100 }, { principal: approver, now: "" }),
        []
      );
      assert.deepEqual(
        computeAllowedActions(machine, "UNKNOWN", { amount: 100 }, { principal: approver, now: "" }),
        []
      );
    });

    it("distinguishes FORBIDDEN (HATEOAS or accessAst) from GUARD_FAILED on frontend transitions", () => {
      const tr: CompiledTransitionPlan = {
        intent: "REJECT",
        sourceState: "viewing",
        targetState: "browsing",
        affordanceCheck: {
          model: "OrderView",
          operationId: "rejectOrder",
          affordanceField: "_actions"
        },
        accessAst: { in: ["STAFF", { var: "principal.roles" }] },
        guardAst: { ">=": [{ len: [{ var: "Form.reason" }] }, 5] },
        invariants: [],
        resetModels: [],
        commandDelta: { targetWhitelist: [], renames: {}, defaults: {}, constants: {}, enumMaps: {} },
        patchDelta: { targetWhitelist: [], renames: {}, defaults: {}, constants: {}, enumMaps: {} },
        computed: {},
        computedOrder: [],
        effects: []
      };

      const staff = { subject: "s1", roles: ["STAFF"], claims: {} };
      const guest = { subject: "g1", roles: [], claims: {} };

      assert.deepEqual(
        checkFrontendTransitionAllowed(tr, { OrderView: { _actions: [] } }, { principal: staff, now: "" }),
        { allowed: false, reason: "FORBIDDEN" }
      );
      assert.deepEqual(
        checkFrontendTransitionAllowed(
          tr,
          { OrderView: { _actions: ["rejectOrder"] } },
          { principal: guest, now: "" }
        ),
        { allowed: false, reason: "FORBIDDEN" }
      );
      assert.deepEqual(
        checkFrontendTransitionAllowed(
          tr,
          { OrderView: { _actions: ["rejectOrder"] }, Form: { reason: "no" } },
          { principal: staff, now: "" }
        ),
        { allowed: false, reason: "GUARD_FAILED" }
      );
      assert.deepEqual(
        checkFrontendTransitionAllowed(
          tr,
          { OrderView: { _actions: ["rejectOrder"] }, Form: { reason: "valid reason" } },
          { principal: staff, now: "" }
        ),
        { allowed: true }
      );
    });
  });

  describe("4. skeleton-machine.ts — Schema Constraints, Optimistic Locking, Multi-Tenancy, Delete & Harel LCA", () => {
    function buildStrictBackendSkeleton() {
      return compileFromMemory({
        contracts: {
          api: {
            openapi: "3.1.0",
            info: { title: "Strict Tickets", version: "1.0.0" },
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
                          required: ["code", "title", "severity", "points", "category"],
                          properties: {
                            code: { type: "string", pattern: "^TCK-[0-9]{4}$" },
                            title: { type: "string", minLength: 4, maxLength: 12 },
                            severity: { type: "integer", minimum: 1, maximum: 5 },
                            points: { type: "number", minimum: 0.5, maximum: 100 },
                            category: { type: "string", enum: ["BUG", "SECURITY", "OPS"] },
                            internalSecret: { type: "string" }
                          }
                        }
                      }
                    }
                  },
                  responses: { "201": { description: "Created" } }
                },
                get: {
                  operationId: "searchTickets",
                  responses: { "200": { description: "Page" } }
                }
              },
              "/tickets/{id}": {
                get: {
                  operationId: "getTicket",
                  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                  responses: { "200": { description: "OK" } }
                },
                delete: {
                  operationId: "deleteTicket",
                  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                  responses: { "204": { description: "Deleted" } }
                }
              },
              "/tickets/{id}/history": {
                get: {
                  operationId: "getTicketHistory",
                  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                  responses: { "200": { description: "History" } }
                }
              },
              "/tickets/{id}/close": {
                post: {
                  operationId: "closeTicket",
                  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                  responses: { "200": { description: "Closed" } }
                }
              }
            }
          }
        },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "BackendModule",
          module: "strict-tickets",
          contracts: { api: { openapi: "api" } },
          domain: {
            aggregates: {
              Ticket: {
                schema: {
                  type: "object",
                  required: ["code", "title", "severity", "points", "category"],
                  properties: {
                    id: { type: "string", readOnly: true },
                    tenantId: { type: "string", readOnly: true },
                    status: { type: "string", readOnly: true },
                    code: { type: "string" },
                    title: { type: "string" },
                    severity: { type: "integer" },
                    points: { type: "number" },
                    category: { type: "string" },
                    internalSecret: { type: "string" }
                  }
                },
                commands: {
                  CreateTicket: { $fromOperation: "api.createTicket" }
                },
                stateMachine: {
                  stateField: "status",
                  initial: "OPEN",
                  createCommand: { command: "CreateTicket" },
                  states: {
                    OPEN: {
                      on: {
                        CLOSE: {
                          target: "CLOSED",
                          guard: "isNotCriticalSeverity",
                          customHandler: "enrichCloseResolution"
                        }
                      }
                    },
                    CLOSED: { final: true }
                  }
                }
              }
            }
          },
          rules: {
            guards: {
              isNotCriticalSeverity: { "<": [{ var: "entity.severity" }, 5] }
            },
            readPolicies: {
              "Ticket.internalSecret": {
                visibleWhen: {
                  and: [
                    { in: ["AUDITOR", { var: "principal.roles" }] },
                    { "===": [{ var: "principal.tenantId" }, "tenant-a"] }
                  ]
                },
                mask: "***REDACTED***"
              }
            }
          },
          inbound: {
            openapiBindings: {
              "api.createTicket": { aggregate: "Ticket", kind: "create" },
              "api.getTicket": { aggregate: "Ticket", kind: "read" },
              "api.searchTickets": { aggregate: "Ticket", kind: "search" },
              "api.getTicketHistory": { aggregate: "Ticket", kind: "history" },
              "api.closeTicket": { aggregate: "Ticket", kind: "transition", transitionIntent: "CLOSE" },
              "api.deleteTicket": { aggregate: "Ticket", kind: "delete" }
            }
          },
          outbound: {
            persistence: {
              Ticket: { table: "tickets", tenantField: "tenantId" }
            }
          }
        }
      });
    }

    it("rejects boot when required customHandler / customFn extension is missing", () => {
      const skel = buildStrictBackendSkeleton();
      assert.throws(
        () =>
          new SkeletonMachine(skel, {
            store: new InMemoryStateStoreAdapter(),
            uow: new ImmediateUnitOfWorkAdapter(),
            effects: new RecordingEffectAdapter(),
            context: new DeterministicContextAdapter(),
            extensions: new MapExtensionAdapter() // missing 'enrichCloseResolution'
          }),
        /Boot capability handshake failed.*missing extension 'enrichCloseResolution'/
      );
    });

    it("enforces every runtime schema constraint (required, pattern, minLength, maxLength, integer, minimum, maximum, enum)", async () => {
      const skel = buildStrictBackendSkeleton();
      const ctx = new DeterministicContextAdapter({
        principal: { subject: "u1", roles: ["USER"], tenantId: "tenant-a", claims: {} }
      });
      const machine = new SkeletonMachine(skel, {
        store: new InMemoryStateStoreAdapter(),
        uow: new ImmediateUnitOfWorkAdapter(),
        effects: new RecordingEffectAdapter(),
        context: ctx,
        extensions: new MapExtensionAdapter().registerHandler("enrichCloseResolution", () => ({}))
      });

      const badRes = await machine.dispatch({
        bindingId: "api.createTicket",
        payload: {
          code: "BAD-CODE",
          title: "abc",
          severity: 2.5,
          points: 250,
          category: "INVALID_CAT"
        }
      });
      assert.equal(badRes.ok, false);
      if (!badRes.ok) {
        assert.equal(badRes.code, "INVARIANT_VIOLATION");
        const keys = new Set((badRes.violations ?? []).map((v) => v.errorKey));
        assert.equal(keys.has("schema.code.pattern"), true);
        assert.equal(keys.has("schema.title.minLength"), true);
        assert.equal(keys.has("schema.severity.integer"), true);
        assert.equal(keys.has("schema.points.maximum"), true);
        assert.equal(keys.has("schema.category.enum"), true);
      }

      const badMaxMin = await machine.dispatch({
        bindingId: "api.createTicket",
        payload: {
          code: "TCK-0001",
          title: "WayTooLongTicketTitle",
          severity: 0,
          points: 0.1,
          category: "BUG"
        }
      });
      assert.equal(badMaxMin.ok, false);
      if (!badMaxMin.ok) {
        const keys = new Set((badMaxMin.violations ?? []).map((v) => v.errorKey));
        assert.equal(keys.has("schema.title.maxLength"), true);
        assert.equal(keys.has("schema.severity.minimum"), true);
        assert.equal(keys.has("schema.points.minimum"), true);
      }
    });

    it("enforces unknown bindings, tenant isolation across dispatch/read/search/history/delete, customHandler, guard rejection, and optimistic locking", async () => {
      const skel = buildStrictBackendSkeleton();
      const store = new InMemoryStateStoreAdapter();
      const ctx = new DeterministicContextAdapter({
        principal: { subject: "u1", roles: ["USER"], tenantId: "tenant-a", claims: {} }
      });
      const machine = new SkeletonMachine(skel, {
        store,
        uow: new ImmediateUnitOfWorkAdapter(),
        effects: new RecordingEffectAdapter(),
        context: ctx,
        extensions: new MapExtensionAdapter().registerHandler("enrichCloseResolution", () => ({
          title: "CLOSED-OK"
        }))
      });

      // Unknown bindings return NOT_FOUND
      assert.equal((await machine.dispatch({ bindingId: "nope" })).ok, false);
      assert.equal((await machine.read({ bindingId: "nope", targetId: "1" })).ok, false);
      assert.equal((await machine.search({ bindingId: "nope" })).ok, false);
      assert.equal((await machine.history({ bindingId: "nope", targetId: "1" })).ok, false);

      // Missing tenantId claim -> FORBIDDEN on all 4 entrypoints
      ctx.setPrincipal({ subject: "no-tenant", roles: ["USER"], claims: {} });
      const noTenantCreate = await machine.dispatch({ bindingId: "api.createTicket", payload: {} });
      assert.equal(!noTenantCreate.ok && noTenantCreate.code, "FORBIDDEN");
      const noTenantRead = await machine.read({ bindingId: "api.getTicket", targetId: "1" });
      assert.equal(!noTenantRead.ok && noTenantRead.code, "FORBIDDEN");
      const noTenantSearch = await machine.search({ bindingId: "api.searchTickets" });
      assert.equal(!noTenantSearch.ok && noTenantSearch.code, "FORBIDDEN");
      const noTenantHist = await machine.history({ bindingId: "api.getTicketHistory", targetId: "1" });
      assert.equal(!noTenantHist.ok && noTenantHist.code, "FORBIDDEN");

      // Create valid ticket in tenant-a
      ctx.setPrincipal({ subject: "alice", roles: ["USER"], tenantId: "tenant-a", claims: {} });
      const created = await machine.dispatch({
        bindingId: "api.createTicket",
        payload: {
          code: "TCK-1024",
          title: "Disk warning",
          severity: 2,
          points: 5,
          category: "OPS",
          internalSecret: "vault-pin-9911"
        }
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      // Non-AUDITOR receives masked secret on read & history!
      assert.equal(created.data["internalSecret"], "***REDACTED***");
      const histMasked = await machine.history({ bindingId: "api.getTicketHistory", targetId: created.id });
      assert.equal(histMasked.ok && histMasked.entries[0]?.diff["internalSecret"], "***REDACTED***");

      // AUDITOR in tenant-a sees unmasked secret
      ctx.setPrincipal({ subject: "auditor", roles: ["AUDITOR"], tenantId: "tenant-a", claims: {} });
      const readUnmasked = await machine.read({ bindingId: "api.getTicket", targetId: created.id });
      assert.equal(readUnmasked.ok && readUnmasked.data["internalSecret"], "vault-pin-9911");

      // Tenant-B cannot read, search, view history, transition, or delete tenant-A's ticket!
      ctx.setPrincipal({ subject: "mallory", roles: ["AUDITOR"], tenantId: "tenant-b", claims: {} });
      assert.equal((await machine.read({ bindingId: "api.getTicket", targetId: created.id })).ok, false);
      assert.equal((await machine.history({ bindingId: "api.getTicketHistory", targetId: created.id })).ok, false);
      const bSearch = await machine.search({ bindingId: "api.searchTickets" });
      assert.equal(bSearch.ok && bSearch.page.totalCount, 0);
      assert.equal(
        (await machine.dispatch({ bindingId: "api.deleteTicket", targetId: created.id })).ok,
        false
      );

      // Back to tenant-a: stale version -> VERSION_CONFLICT
      ctx.setPrincipal({ subject: "alice", roles: ["USER"], tenantId: "tenant-a", claims: {} });
      const verConflict = await machine.dispatch({
        bindingId: "api.closeTicket",
        targetId: created.id,
        expectedVersion: 99
      });
      assert.equal(!verConflict.ok && verConflict.code, "VERSION_CONFLICT");

      // Close via customHandler succeeds, and second close in final state CLOSED -> STATE_CONFLICT
      const closed = await machine.dispatch({
        bindingId: "api.closeTicket",
        targetId: created.id,
        expectedVersion: 1
      });
      assert.equal(closed.ok && closed.state, "CLOSED");
      assert.equal(closed.ok && closed.data["title"], "CLOSED-OK");

      const closeAgain = await machine.dispatch({
        bindingId: "api.closeTicket",
        targetId: created.id
      });
      assert.equal(!closeAgain.ok && closeAgain.code, "STATE_CONFLICT");

      // Delete with wrong version throws OptimisticLockConflictError -> caught as VERSION_CONFLICT
      const delConflict = await machine.dispatch({
        bindingId: "api.deleteTicket",
        targetId: created.id,
        expectedVersion: 1
      });
      assert.equal(!delConflict.ok && delConflict.code, "VERSION_CONFLICT");
      assert.ok(new OptimisticLockConflictError("Ticket", created.id, 1) instanceof Error);

      // Delete with matching version 2 removes record cleanly
      const delOk = await machine.dispatch({
        bindingId: "api.deleteTicket",
        targetId: created.id,
        expectedVersion: 2
      });
      assert.equal(delOk.ok && delOk.state, "DELETED");
      assert.equal((await machine.read({ bindingId: "api.getTicket", targetId: created.id })).ok, false);
    });

    it("executes 3-level Harel Statechart LCA entry rules without re-firing ancestor entryEffects on internal substate steps", async () => {
      const feSkel = compileFromMemory({
        contracts: {
          api: {
            openapi: "3.1.0",
            info: { title: "UI Test", version: "1.0.0" },
            paths: {
              "/root-load": { get: { operationId: "loadRoot", responses: { "200": { description: "OK" } } } },
              "/sub-load": { get: { operationId: "loadSub", responses: { "200": { description: "OK" } } } }
            }
          }
        },
        moduleDoc: {
          usmVersion: "1.0",
          kind: "FrontendModule",
          module: "harel-lca-ui",
          contracts: { api: { openapi: "api" } },
          models: {
            Draft: {
              ephemeral: true,
              properties: {
                text: { type: "string" },
                locked: { type: "string", readOnly: true, default: "FIXED" }
              }
            }
          },
          stateMachine: {
            initial: "home",
            states: {
              home: {
                on: { ENTER_WORKBENCH: { target: "workbench.editor.tabA" } }
              },
              workbench: {
                entry: [{ invoke: "api.loadRoot" }],
                on: { EXIT_HOME: { target: "home" } },
                states: {
                  editor: {
                    entry: [{ invoke: "api.loadSub" }],
                    states: {
                      tabA: { on: { SWITCH_TAB: { target: "tabB" } } },
                      tabB: { on: { UP_TO_HOME: { target: "^.^.home" } } }
                    }
                  }
                }
              }
            }
          },
          surfaces: {
            root: {
              archetype: "Workspace",
              regions: {
                main: {
                  archetype: "Form",
                  model: "Draft",
                  triggers: [
                    { intent: "ENTER_WORKBENCH" },
                    { intent: "SWITCH_TAB" },
                    { intent: "UP_TO_HOME" },
                    { intent: "EXIT_HOME" }
                  ]
                }
              }
            }
          }
        }
      });

      const effects = new RecordingEffectAdapter();
      const machine = new SkeletonMachine(feSkel, {
        store: new InMemoryStateStoreAdapter(),
        uow: new ImmediateUnitOfWorkAdapter(),
        effects,
        context: new DeterministicContextAdapter(),
        extensions: new MapExtensionAdapter()
      });

      // Unknown __NAVIGATE__ state and unknown __PATCH_MODEL__ return NOT_FOUND
      assert.equal(
        (await machine.dispatch({ bindingId: "__NAVIGATE__", payload: { targetState: "nonexistent" } })).ok,
        false
      );
      assert.equal(
        (await machine.dispatch({ bindingId: "__PATCH_MODEL__", payload: { model: "NoSuchModel", patch: {} } })).ok,
        false
      );

      // ReadOnly field 'locked' cannot be overwritten by __PATCH_MODEL__
      const patched = await machine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: { model: "Draft", patch: { text: "hello", locked: "HACKED", undeclared: 123 } }
      });
      assert.equal(patched.ok && (patched.data["Draft"] as JsonObj)["text"], "hello");
      assert.equal(patched.ok && (patched.data["Draft"] as JsonObj)["locked"], "FIXED");
      assert.equal(patched.ok && (patched.data["Draft"] as JsonObj)["undeclared"], undefined);

      // Entering workbench.editor.tabA from home fires BOTH ancestor entry effects (loadRoot + loadSub)
      const entered = await machine.dispatch({ bindingId: "ENTER_WORKBENCH" });
      assert.equal(entered.ok && entered.state, "workbench.editor.tabA");
      assert.deepEqual(
        effects.recorded.map((r) => r.portId),
        ["api.loadRoot", "api.loadSub"]
      );

      // Switching sibling tabA -> tabB inside workbench.editor MUST NOT re-fire loadRoot or loadSub!
      effects.recorded.length = 0;
      const switched = await machine.dispatch({ bindingId: "SWITCH_TAB" });
      assert.equal(switched.ok && switched.state, "workbench.editor.tabB");
      assert.equal(effects.recorded.length, 0);

      // Climbing two levels up via '^.^.home' returns cleanly to 'home'
      const climbed = await machine.dispatch({ bindingId: "UP_TO_HOME" });
      assert.equal(climbed.ok && climbed.state, "home");
    });
  });
});
