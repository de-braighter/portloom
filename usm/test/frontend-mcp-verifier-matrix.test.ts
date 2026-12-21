import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BackendExternalOpenApiAdapter,
  CompositeBackendEffectAdapter,
  DeterministicContextAdapter,
  GenericOpenApiFetchAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  InstrumentedMachineDecorator,
  MapExtensionAdapter,
  OpenApiProblemError,
  ReactiveSnapshotStore,
  SkeletonMachine,
  SurfaceProjector,
  UrlRouterSyncAdapter,
  UsmMcpAgentAdapter,
  UsmObservabilityHub,
  compileFromMemory,
  createAngularSignalUsmBridge,
  createReactUsmBridge,
  createServerlessStudioRuntime,
  runVerificationSuite,
  type AngularSignalRuntimeLike,
  type JsonObj,
  type ReactRuntimeLike,
  type WritableSignalLike
} from "../src/index.js";

const FE_CONTRACT: JsonObj = {
  openapi: "3.1.0",
  info: { title: "Frontend Matrix API", version: "1.0.0" },
  paths: {
    "/tasks": {
      get: {
        operationId: "listTasks",
        parameters: [{ name: "status", in: "query", required: false, schema: { type: "string" } }],
        responses: { "200": { description: "OK" } }
      },
      post: {
        operationId: "createTask",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["title"],
                properties: {
                  title: { type: "string" },
                  assigneeId: { type: "string" },
                  _version: { type: "integer" }
                }
              }
            }
          }
        },
        responses: { "201": { description: "Created" } }
      }
    },
    "/tasks/{id}": {
      get: {
        operationId: "getTask",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "OK" } }
      }
    },
    "/users": {
      get: {
        operationId: "searchUsers",
        responses: { "200": { description: "OK" } }
      }
    }
  }
};

function buildFrontendMatrixSkeleton() {
  return compileFromMemory({
    contracts: { api: FE_CONTRACT },
    moduleDoc: {
      usmVersion: "1.0",
      kind: "FrontendModule",
      module: "task-board",
      contracts: { api: { openapi: "api" } },
      models: {
        NavState: {
          ephemeral: true,
          properties: {
            selectedId: { type: "string" },
            filterStatus: { type: "string" }
          }
        },
        TaskDraft: {
          $fromOperation: "api.createTask",
          delta: {
            semantics: {
              assigneeId: {
                kind: "lookup",
                searchPort: "api.searchUsers",
                displayField: "name",
                valueField: "id"
              }
            }
          }
        },
        TaskDetail: {
          ephemeral: true,
          properties: {
            id: { type: "string" },
            title: { type: "string" }
          }
        }
      },
      stateMachine: {
        initial: "list",
        states: {
          list: {
            entry: [{ invoke: "api.listTasks", inputFrom: "NavState" }],
            on: {
              OPEN_TASK: { patch: "NavState.selectedId", target: "detail" },
              NEW_TASK: { resetModel: "TaskDraft", target: "creating" }
            }
          },
          detail: {
            entry: [
              {
                invoke: "api.getTask",
                params: { id: "NavState.selectedId" },
                outputTo: "TaskDetail"
              }
            ],
            on: { BACK: { target: "list" } }
          },
          creating: {
            on: {
              CANCEL: { target: "list" },
              SAVE: {
                invoke: "api.createTask",
                inputFrom: "TaskDraft",
                onSuccess: {
                  target: "list",
                  notify: { level: "success", key: "task.saved" }
                }
              }
            }
          }
        }
      },
      routes: [
        {
          path: "/tasks",
          state: "list",
          queryBindings: { status: "NavState.filterStatus" }
        },
        {
          path: "/tasks/:id",
          state: "detail",
          paramBindings: { id: "NavState.selectedId" }
        }
      ],
      surfaces: {
        root: {
          archetype: "Workspace",
          regions: {
            top: { archetype: "ActionBar", triggers: [{ intent: "NEW_TASK", role: "primary" }] },
            list: {
              archetype: "Collection",
              bindPort: "api.listTasks",
              rowIntent: "OPEN_TASK",
              uiDelta: { columns: ["id", "title"] }
            },
            detail: {
              visibleInStates: ["detail"],
              archetype: "ReadView",
              model: "TaskDetail",
              triggers: [{ intent: "BACK" }]
            }
          }
        },
        overlays: [
          {
            id: "createModal",
            archetype: "Dialog",
            activeInStates: ["creating"],
            content: { archetype: "Form", model: "TaskDraft" },
            triggers: [
              { intent: "CANCEL", role: "neutral" },
              { intent: "SAVE", role: "primary" }
            ]
          }
        ]
      }
    }
  });
}

describe("Frontend Adapters, MCP JSON-RPC 2.0 & VerificationRunner Edge-Case Matrix", () => {
  it("batches ReactiveSnapshotStore notifications inside executeAtomically and maps field & __root__ server errors", async () => {
    const store = new ReactiveSnapshotStore();
    let emissions = 0;
    const unsub = store.subscribe(() => {
      emissions += 1;
    });

    await store.executeAtomically(async () => {
      await store.save("__ui__", "s", null, { __state: "a" }, {});
      await store.save("__ui__", "s", null, { __state: "b" }, {});
      await store.save("__ui__", "s", null, { __state: "c" }, {});
    });
    assert.equal(emissions, 1);
    assert.equal(store.getSnapshot().state, "c");
    assert.equal((await store.search("__ui__", {})).totalCount, 1);

    store.recordServerProblem("TaskDraft", "INVARIANT_VIOLATION", [
      { field: "title", errorKey: "title.tooShort" },
      { errorKey: "global.quotaExceeded" }
    ]);
    assert.deepEqual(store.getSnapshot().serverErrorsByField, {
      "TaskDraft.title": ["title.tooShort"],
      "TaskDraft.__root__": ["global.quotaExceeded"]
    });
    assert.equal(store.getSnapshot().lastProblemCode, "INVARIANT_VIOLATION");

    unsub();
    store.pushNotification({ level: "info", key: "hello" });
    assert.equal(emissions, 2); // 1 from atomic batch + 1 from recordServerProblem; unsubscribed before pushNotification
  });

  it("synchronizes UrlRouterSyncAdapter bidirectionally (path params, query strings, unmatched 404, and dispose)", async () => {
    const skel = buildFrontendMatrixSkeleton();
    const store = new ReactiveSnapshotStore();
    const machine = new SkeletonMachine(skel, {
      store,
      uow: store,
      effects: { emit: async () => ({ data: [], totalCount: 0 }) },
      context: new DeterministicContextAdapter(),
      extensions: new MapExtensionAdapter()
    });
    const router = new UrlRouterSyncAdapter(machine, store);

    const notFound = await router.navigate("/unknown/route");
    assert.equal(!notFound.ok && notFound.code, "NOT_FOUND");

    const listNav = await router.navigate("/tasks?status=OPEN");
    assert.equal(listNav.ok && listNav.state, "list");
    assert.equal((store.getSnapshot().bundle["NavState"] as JsonObj)["filterStatus"], "OPEN");
    assert.equal(router.getUrl(), "/tasks?status=OPEN");

    // Transitioning state list -> detail updates router.getUrl() automatically!
    await machine.dispatch({ bindingId: "OPEN_TASK", payload: { value: "tsk-77" } });
    assert.equal(router.getUrl(), "/tasks/tsk-77");

    // Direct URL navigation into /tasks/tsk-99 updates state & selectedId
    await router.navigate("/tasks/tsk-99");
    assert.equal((store.getSnapshot().bundle["NavState"] as JsonObj)["selectedId"], "tsk-99");

    router.dispose();
  });

  it("injects If-Match headers, maps RFC-7807 422 problem responses to OpenApiProblemError, and clears pending state in GenericOpenApiFetchAdapter", async () => {
    const skel = buildFrontendMatrixSkeleton();
    const store = new ReactiveSnapshotStore();
    let capturedIfMatch: string | undefined;

    const adapter = new GenericOpenApiFetchAdapter(skel, store, {
      baseUrls: { api: "http://tasks.local" },
      fetchImpl: async (url, init) => {
        const u = String(url);
        const hdrs = init?.headers as Record<string, string>;
        if (u.includes("/tasks") && init?.method === "POST") {
          capturedIfMatch = hdrs["If-Match"];
          return new Response(
            JSON.stringify({
              code: "INVARIANT_VIOLATION",
              detail: "Duplicate title",
              errors: [{ field: "title", errorKey: "task.title.duplicate" }]
            }),
            { status: 422, headers: { "Content-Type": "application/problem+json" } }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });

    // system.notify emits toast
    await adapter.emit(
      "system.notify",
      { level: "success", key: "saved" },
      { moduleId: "m", modelId: "m", aggregateId: "1", version: 1, principalSubject: "u", timestamp: "" }
    );
    assert.equal(store.getSnapshot().notifications[0]?.key, "saved");

    // Unknown port throws
    await assert.rejects(
      () =>
        adapter.emit(
          "api.unknownPort",
          {},
          { moduleId: "m", modelId: "m", aggregateId: "1", version: 1, principalSubject: "u", timestamp: "" }
        ),
      /No HttpCallPlan/
    );

    // 422 response throws OpenApiProblemError, populates serverErrorsByField, and clears pendingPorts
    await assert.rejects(
      () =>
        adapter.emit(
          "api.createTask",
          { title: "Dup", _version: 4 },
          {
            moduleId: "task-board",
            modelId: "TaskDraft",
            aggregateId: "1",
            version: 1,
            principalSubject: "u",
            timestamp: ""
          }
        ),
      (err: unknown) =>
        err instanceof OpenApiProblemError && err.status === 422 && err.code === "INVARIANT_VIOLATION"
    );
    assert.equal(capturedIfMatch, `"4"`);
    assert.deepEqual(store.getSnapshot().pendingPorts, []);
    assert.deepEqual(store.getSnapshot().serverErrorsByField["TaskDraft.title"], ["task.title.duplicate"]);
  });

  it("handles MCP JSON-RPC 2.0 protocol methods (initialize, tools/list, lookup, select_row, and -32601 unknown method)", async () => {
    const skel = buildFrontendMatrixSkeleton();
    const store = new ReactiveSnapshotStore();
    const ctx = new DeterministicContextAdapter();
    const effects = {
      emit: async (portId: string) => {
        if (portId === "api.listTasks") {
          return { data: [{ id: "t-1", title: "Launch Rocket" }], totalCount: 1 };
        }
        if (portId === "api.searchUsers") {
          return { data: [{ id: "u-1", name: "Neil Armstrong" }], totalCount: 1 };
        }
        if (portId === "api.getTask") {
          return { id: "t-1", title: "Launch Rocket" };
        }
        return {};
      }
    };
    const machine = new SkeletonMachine(skel, {
      store,
      uow: store,
      effects,
      context: ctx,
      extensions: new MapExtensionAdapter()
    });
    const router = new UrlRouterSyncAdapter(machine, store);
    const projector = new SurfaceProjector(skel, store, ctx);
    const mcp = new UsmMcpAgentAdapter({
      skeleton: skel,
      machine,
      store,
      router,
      projector,
      effects
    });

    const initRes = await mcp.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.ok(initRes?.result);

    const listRes = await mcp.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (listRes?.result as { tools: { name: string }[] }).tools;
    assert.ok(tools.length >= 5);

    const unknownMethod = await mcp.handleJsonRpc({ jsonrpc: "2.0", id: 3, method: "nope/method" });
    assert.equal(unknownMethod?.error?.code, -32601);

    await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "usm_navigate", arguments: { url: "/tasks" } }
    });

    const inspectRes = await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "usm_inspect_surface", arguments: {} }
    });
    assert.ok(JSON.stringify(inspectRes?.result).includes("Launch Rocket"));

    // Select row via usm_trigger_intent (OPEN_TASK) transitions to detail state!
    await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "usm_trigger_intent",
        arguments: { intent: "OPEN_TASK", payload: { value: "t-1" } }
      }
    });
    assert.equal(store.getSnapshot().state, "detail");

    // Lookup options for TaskDraft.assigneeId via usm_list_lookup_options
    await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "usm_navigate", arguments: { url: "/tasks" } }
    });
    await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "usm_trigger_intent", arguments: { intent: "NEW_TASK" } }
    });
    const lkpRes = await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "usm_list_lookup_options", arguments: { model: "TaskDraft", field: "assigneeId" } }
    });
    assert.ok(JSON.stringify(lkpRes?.result).includes("Neil Armstrong"));

    router.dispose();
  });

  it("reports clear assertion diagnostics in runVerificationSuite on invalid headers, unknown actors/ops, and status mismatches", async () => {
    const dummyTarget = {
      baseUrls: { api: "http://tasks.local" },
      authHeaderForActor: () => ({}),
      fetchImpl: async () => new Response(JSON.stringify({ id: "1" }), { status: 200 })
    };

    await assert.rejects(
      () => runVerificationSuite({ usmVersion: "1.0", kind: "WrongKind" }, {}, dummyTarget),
      /Expected usmVersion='1.0' and kind='VerificationSuite'/
    );

    await assert.rejects(
      () =>
        runVerificationSuite(
          {
            usmVersion: "1.0",
            kind: "VerificationSuite",
            contracts: { api: { openapi: "missing" } }
          },
          {},
          dummyTarget
        ),
      /Missing OpenAPI contract 'api'/
    );

    await assert.rejects(
      () =>
        runVerificationSuite(
          {
            usmVersion: "1.0",
            kind: "VerificationSuite",
            contracts: { api: { openapi: "api" } },
            scenarios: [{ name: "s1", steps: [{ actor: "ghostActor", callOperation: "api.listTasks" }] }]
          },
          { api: FE_CONTRACT },
          dummyTarget
        ),
      /Unknown actor 'ghostActor'/
    );

    await assert.rejects(
      () =>
        runVerificationSuite(
          {
            usmVersion: "1.0",
            kind: "VerificationSuite",
            contracts: { api: { openapi: "api" } },
            scenarios: [
              {
                name: "s1",
                steps: [{ callOperation: "api.listTasks", expectStatus: 201 }]
              }
            ]
          },
          { api: FE_CONTRACT },
          dummyTarget
        ),
      /200|201/
    );
  });

  it("exercises React & Angular bridge interactive callbacks (onTrigger, onPatch, onSelectRow, Shell, patchField)", async () => {
    const skel = buildFrontendMatrixSkeleton();
    const store = new ReactiveSnapshotStore();
    const ctx = new DeterministicContextAdapter();
    const machine = new SkeletonMachine(skel, {
      store,
      uow: store,
      effects: {
        emit: async (portId: string) =>
          portId === "api.listTasks" ? { data: [{ id: "t-42", title: "Moon" }], totalCount: 1 } : {}
      },
      context: ctx,
      extensions: new MapExtensionAdapter()
    });
    const router = new UrlRouterSyncAdapter(machine, store);
    const projector = new SurfaceProjector(skel, store, ctx);
    await router.navigate("/tasks");

    let capturedSelect: ((id: string) => void) | undefined;
    let capturedTriggers = new Map<string, () => void>();
    let capturedPatches = new Map<string, (val: unknown) => void>();

    const mockReact: ReactRuntimeLike<{ kind: string }> = {
      createElement(type, props) {
        if (typeof type === "function") return (type as (p: Record<string, unknown>) => { kind: string })(props ?? {});
        return { kind: String(type) };
      },
      useSyncExternalStore(_sub, getSnap) {
        return getSnap();
      }
    };

    const App = createReactUsmBridge<{ kind: string }>({
      react: mockReact,
      store,
      projector,
      machine,
      slots: {
        Shell: () => ({ kind: "CustomShell" }),
        Workspace: ({ regions }) => {
          void Object.values(regions);
          return { kind: "WS" };
        },
        Dialog: () => ({ kind: "Dlg" }),
        Section: () => ({ kind: "Sec" }),
        Steps: () => ({ kind: "Steps" }),
        Collection: ({ onSelectRow }) => {
          capturedSelect = onSelectRow;
          return { kind: "Coll" };
        },
        ReadView: () => ({ kind: "RV" }),
        Form: () => ({ kind: "Form" }),
        Field: ({ field, onPatch }) => {
          capturedPatches.set(field.name, onPatch);
          return { kind: "Field" };
        },
        ActionBar: () => ({ kind: "AB" }),
        ActionTrigger: ({ trigger, onTrigger }) => {
          capturedTriggers.set(trigger.intent, onTrigger);
          return { kind: "Btn" };
        },
        FeedbackRegion: () => ({ kind: "FB" })
      }
    });

    assert.equal(App().kind, "CustomShell");
    capturedSelect?.("t-42");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(store.getSnapshot().state, "detail");

    await router.navigate("/tasks");
    capturedTriggers.get("NEW_TASK")?.();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(store.getSnapshot().state, "creating");

    App(); // re-render to capture Form Field onPatch callbacks inside active createModal
    capturedPatches.get("title")?.("Apollo 11");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((store.getSnapshot().bundle["TaskDraft"] as JsonObj)["title"], "Apollo 11");

    // Angular Signal bridge patchField
    const ng: AngularSignalRuntimeLike = {
      signal<T>(init: T): WritableSignalLike<T> {
        let cur = init;
        const fn = (() => cur) as WritableSignalLike<T>;
        fn.set = (n) => {
          cur = n;
        };
        return fn;
      },
      computed: (c) => () => c()
    };
    const ngCtrl = createAngularSignalUsmBridge({ ng, store, projector, machine });
    await ngCtrl.patchField("TaskDraft", "title", "Apollo 13");
    assert.equal((ngCtrl.snapshot().bundle["TaskDraft"] as JsonObj)["title"], "Apollo 13");
    assert.equal(ngCtrl.renderedView().state, "creating");
    ngCtrl.destroy();
    router.dispose();
  });

  it("covers InstrumentedMachineDecorator read/search/history, BackendExternalOpenApiAdapter GET & errors, and ServerlessStudio loopback edge cases", async () => {
    const contract: JsonObj = {
      openapi: "3.1.0",
      info: { title: "Ops Edge", version: "1.0.0" },
      paths: {
        "/notes": {
          post: {
            operationId: "createNote",
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } } } } }
            },
            responses: { "201": { description: "Created" } }
          },
          get: {
            operationId: "searchNotes",
            parameters: [{ name: "q", in: "query", schema: { type: "string" } }],
            responses: { "200": { description: "Page" } }
          }
        },
        "/notes/{id}": {
          get: {
            operationId: "getNote",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "OK" } }
          }
        },
        "/notes/{id}/history": {
          get: {
            operationId: "getNoteHistory",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "History" } }
          }
        }
      }
    };

    const beMod: JsonObj = {
      usmVersion: "1.0",
      kind: "BackendModule",
      module: "notes-be",
      contracts: { api: { openapi: "api" } },
      domain: {
        aggregates: {
          Note: {
            schema: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } }
          }
        }
      },
      inbound: {
        openapiBindings: {
          "api.createNote": { aggregate: "Note", kind: "create" },
          "api.getNote": { aggregate: "Note", kind: "read" },
          "api.searchNotes": { aggregate: "Note", kind: "search" },
          "api.getNoteHistory": { aggregate: "Note", kind: "history" }
        }
      },
      outbound: {
        persistence: { Note: { table: "notes" } },
        externalPorts: { upstreamSearch: { operation: "api.searchNotes" } }
      }
    };

    const skel = compileFromMemory({ contracts: { api: contract }, moduleDoc: beMod });
    const hub = new UsmObservabilityHub();
    const machine = new SkeletonMachine(skel, {
      store: new InMemoryStateStoreAdapter(),
      uow: new ImmediateUnitOfWorkAdapter(),
      effects: { emit: async () => ({}) },
      context: new DeterministicContextAdapter(),
      extensions: new MapExtensionAdapter()
    });
    const inst = new InstrumentedMachineDecorator("notes-be", machine, hub);

    const created = await inst.dispatch({ bindingId: "api.createNote", payload: { text: "Lunar checklist" } });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    assert.equal((await inst.read({ bindingId: "api.getNote", targetId: created.id })).ok, true);
    assert.equal((await inst.search({ bindingId: "api.searchNotes" })).ok, true);
    assert.equal((await inst.history({ bindingId: "api.getNoteHistory", targetId: created.id })).ok, true);
    assert.equal(hub.events.length, 4);

    // BackendExternalOpenApiAdapter GET query params + upstream 500 + missing baseUrl + CompositeBackendEffectAdapter unknown port
    const extMissingUrl = new BackendExternalOpenApiAdapter(skel, { baseUrls: {} });
    await assert.rejects(
      () =>
        extMissingUrl.emit(
          "api.searchNotes",
          { q: "moon" },
          { moduleId: "m", modelId: "Note", aggregateId: "1", version: 1, principalSubject: "u", timestamp: "" }
        ),
      /Missing upstream baseUrl/
    );

    const extFail = new BackendExternalOpenApiAdapter(skel, {
      baseUrls: { api: "http://upstream.local" },
      fetchImpl: async (url) => {
        assert.ok(String(url).includes("q=moon"));
        return new Response("upstream down", { status: 503 });
      }
    });
    await assert.rejects(
      () =>
        extFail.emit(
          "api.searchNotes",
          { q: "moon" },
          { moduleId: "m", modelId: "Note", aggregateId: "1", version: 1, principalSubject: "u", timestamp: "" }
        ),
      /HTTP 503/
    );

    const comp = new CompositeBackendEffectAdapter({ emit: async () => ({}) }, extFail);
    await assert.rejects(
      () =>
        comp.emit(
          "unregistered.port",
          {},
          { moduleId: "m", modelId: "Note", aggregateId: "1", version: 1, principalSubject: "u", timestamp: "" }
        ),
      /No EffectOutPort registered/
    );

    // ServerlessStudio loopback read, history, 404, and setPrincipal
    const studio = createServerlessStudioRuntime({
      contracts: { api: contract },
      backendModules: [beMod],
      frontendModule: {
        usmVersion: "1.0",
        kind: "FrontendModule",
        module: "notes-fe",
        contracts: { api: { openapi: "api" } },
        models: {},
        stateMachine: { initial: "idle", states: { idle: {} } },
        surfaces: { root: { archetype: "Workspace" } }
      }
    });
    try {
      studio.setPrincipal({ subject: "houston", roles: ["FLIGHT_DIRECTOR"], claims: {} });
      const cRes = await studio.loopbackFetch("http://usm.studio.local/notes", {
        method: "POST",
        body: JSON.stringify({ text: "Stage 1 nominal" })
      });
      assert.equal(cRes.status, 201);
      const note = (await cRes.json()) as JsonObj;
      const noteId = String(note["id"]);

      assert.equal((await studio.loopbackFetch(`http://usm.studio.local/notes/${noteId}`)).status, 200);
      assert.equal((await studio.loopbackFetch(`http://usm.studio.local/notes/${noteId}/history`)).status, 200);
      assert.equal((await studio.loopbackFetch(`http://usm.studio.local/notes/missing-id`)).status, 404);
      assert.equal((await studio.loopbackFetch(`http://usm.studio.local/no-such-route`)).status, 404);
    } finally {
      studio.dispose();
    }
  });
});
