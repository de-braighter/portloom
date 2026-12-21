import {
  DeterministicContextAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  RecordingEffectAdapter
} from "../adapters/common/in-memory-adapters.js";
import { UsmMcpAgentAdapter } from "../adapters/frontend/mcp-agent-adapter.js";
import { GenericOpenApiFetchAdapter } from "../adapters/frontend/openapi-fetch-adapter.js";
import { ReactiveSnapshotStore } from "../adapters/frontend/reactive-snapshot-store.js";
import { SurfaceProjector } from "../adapters/frontend/surface-projector.js";
import { UrlRouterSyncAdapter } from "../adapters/frontend/url-router-adapter.js";
import type {
  ErrorCode,
  PrincipalContext,
  SearchCriteria,
  SearchFilterPredicate
} from "../kernel/ports.js";
import { SkeletonMachine } from "../kernel/skeleton-machine.js";
import type {
  ApplicationSkeleton,
  CompiledHttpRoutePlan,
  JsonObj
} from "../kernel/skeleton-types.js";
import {
  compileFromMemory,
  generateMermaidDiagrams,
  type GeneratedModuleDiagrams
} from "../linker/browser-compiler.js";

export interface ServerlessStudioWorkspaceInput {
  readonly contracts: Readonly<Record<string, JsonObj>>;
  readonly ruleLibraries?: Readonly<Record<string, JsonObj>>;
  readonly backendModules: readonly JsonObj[];
  readonly frontendModule: JsonObj;
  readonly initialPrincipal?: PrincipalContext;
}

export interface ServerlessStudioRuntime {
  readonly backendSkeletons: readonly ApplicationSkeleton[];
  readonly frontendSkeleton: ApplicationSkeleton;
  readonly backendMachines: ReadonlyMap<string, SkeletonMachine>;
  readonly backendEffects: RecordingEffectAdapter;
  readonly frontendMachine: SkeletonMachine;
  readonly frontendStore: ReactiveSnapshotStore;
  readonly frontendEffects: GenericOpenApiFetchAdapter;
  readonly router: UrlRouterSyncAdapter;
  readonly projector: SurfaceProjector;
  readonly mcpAgent: UsmMcpAgentAdapter;
  readonly diagrams: {
    readonly frontend: GeneratedModuleDiagrams;
    readonly backends: readonly GeneratedModuleDiagrams[];
  };
  readonly setPrincipal: (principal: PrincipalContext) => void;
  readonly loopbackFetch: typeof globalThis.fetch;
  readonly dispose: () => void;
}

// Pure browser-runnable full-stack USM runtime (0 Node imports, 0 network sockets required!)
export function createServerlessStudioRuntime(
  input: ServerlessStudioWorkspaceInput
): ServerlessStudioRuntime {
  const backendSkeletons = input.backendModules.map((moduleDoc) =>
    compileFromMemory({
      moduleDoc,
      contracts: input.contracts,
      ruleLibraries: input.ruleLibraries
    })
  );

  const frontendSkeleton = compileFromMemory({
    moduleDoc: input.frontendModule,
    contracts: input.contracts,
    ruleLibraries: input.ruleLibraries
  });

  const beContext = new DeterministicContextAdapter({
    principal: input.initialPrincipal ?? {
      subject: "studio-user",
      roles: ["ORDER_CREATOR", "ORDER_APPROVER"],
      claims: { tenantId: "studio-tenant" },
      tenantId: "studio-tenant"
    }
  });
  const beStore = new InMemoryStateStoreAdapter();
  const beUow = new ImmediateUnitOfWorkAdapter();
  const beEffects = new RecordingEffectAdapter();

  const backendMachines = new Map<string, SkeletonMachine>();
  const routeTable: {
    readonly machine: SkeletonMachine;
    readonly plan: CompiledHttpRoutePlan;
    readonly regex: RegExp;
    readonly paramNames: readonly string[];
  }[] = [];

  for (const skel of backendSkeletons) {
    beStore.registerSkeleton(skel);
    const machine = new SkeletonMachine(skel, {
      store: beStore,
      uow: beUow,
      effects: beEffects,
      context: beContext,
      extensions: new MapExtensionAdapter()
    });
    backendMachines.set(skel.moduleId, machine);

    for (const plan of skel.adapterPlans.httpRoutes ?? []) {
      const paramNames: string[] = [];
      const pattern = plan.pathTemplate.replace(/\{([^}]+)\}/g, (_, name: string) => {
        paramNames.push(name);
        return "([^/]+)";
      });
      routeTable.push({
        machine,
        plan,
        regex: new RegExp(`^${pattern}$`),
        paramNames
      });
    }
  }

  const loopbackFetch: typeof globalThis.fetch = async (inputUrl, init) => {
    const urlStr = typeof inputUrl === "string" ? inputUrl : inputUrl.toString();
    const parsed = new URL(urlStr, "http://usm.studio.local");
    const method = (init?.method ?? "GET").toUpperCase();

    for (const entry of routeTable) {
      if (entry.plan.method !== method) continue;
      const exec = entry.regex.exec(parsed.pathname);
      if (!exec) continue;

      const pathParams: Record<string, string> = {};
      for (let i = 0; i < entry.paramNames.length; i++) {
        pathParams[entry.paramNames[i]!] = decodeURIComponent(exec[i + 1] ?? "");
      }

      const binding = entry.machine.skeleton.bindings[entry.plan.bindingId]!;
      const targetId = entry.plan.targetIdParam ? pathParams[entry.plan.targetIdParam] : undefined;

      if (binding.kind === "read") {
        const res = await entry.machine.read({
          bindingId: entry.plan.bindingId,
          targetId: targetId ?? ""
        });
        if (!res.ok) return buildProblemResponse(res.code, res.message);
        return buildJsonResponse(entry.plan.successStatus, res.data, res.version);
      }

      if (binding.kind === "history") {
        const res = await entry.machine.history({
          bindingId: entry.plan.bindingId,
          targetId: targetId ?? ""
        });
        if (!res.ok) return buildProblemResponse(res.code, res.message);
        return buildJsonResponse(entry.plan.successStatus, { id: res.id, entries: res.entries });
      }

      if (binding.kind === "search") {
        const res = await entry.machine.search({
          bindingId: entry.plan.bindingId,
          criteria: parseSearchParams(parsed.searchParams)
        });
        if (!res.ok) return buildProblemResponse(res.code, res.message);
        return buildJsonResponse(entry.plan.successStatus, res.page);
      }

      const bodyObj =
        typeof init?.body === "string" && init.body.trim().length > 0
          ? (JSON.parse(init.body) as JsonObj)
          : {};
      const headersRecord = normalizeHeaders(init?.headers);
      const ifMatch = headersRecord["if-match"];
      const expectedVersion = ifMatch
        ? Number(ifMatch.replace(/^W\//, "").replace(/^"|"$/g, ""))
        : undefined;

      const res = await entry.machine.dispatch({
        bindingId: entry.plan.bindingId,
        targetId,
        expectedVersion: Number.isInteger(expectedVersion) ? expectedVersion : undefined,
        payload: bodyObj
      });
      if (!res.ok) return buildProblemResponse(res.code, res.message, res.violations);
      return buildJsonResponse(entry.plan.successStatus, res.data, res.version);
    }

    return buildProblemResponse("NOT_FOUND", `No loopback route matched ${method} ${parsed.pathname}`);
  };

  const baseUrls: Record<string, string> = {};
  for (const alias of Object.keys(input.contracts)) {
    baseUrls[alias] = "http://usm.studio.local";
  }

  const feStore = new ReactiveSnapshotStore();
  const feContext = new DeterministicContextAdapter({
    principal: beContext.principal()
  });
  const feExtensions = new MapExtensionAdapter();
  const fetchAdapter = new GenericOpenApiFetchAdapter(frontendSkeleton, feStore, {
    baseUrls,
    fetchImpl: loopbackFetch
  });

  const frontendMachine = new SkeletonMachine(frontendSkeleton, {
    store: feStore,
    uow: feStore,
    effects: fetchAdapter,
    context: feContext,
    extensions: feExtensions
  });

  const router = new UrlRouterSyncAdapter(frontendMachine, feStore);
  const projector = new SurfaceProjector(frontendSkeleton, feStore, feContext, feExtensions);
  const mcpAgent = new UsmMcpAgentAdapter({
    skeleton: frontendSkeleton,
    machine: frontendMachine,
    store: feStore,
    router,
    projector,
    effects: fetchAdapter
  });

  return {
    backendSkeletons,
    frontendSkeleton,
    backendMachines,
    backendEffects: beEffects,
    frontendMachine,
    frontendStore: feStore,
    frontendEffects: fetchAdapter,
    router,
    projector,
    mcpAgent,
    diagrams: {
      frontend: generateMermaidDiagrams(frontendSkeleton),
      backends: backendSkeletons.map((s) => generateMermaidDiagrams(s))
    },
    setPrincipal: (principal) => {
      beContext.setPrincipal(principal);
      feContext.setPrincipal(principal);
    },
    loopbackFetch,
    dispose: () => {
      router.dispose();
    }
  };
}

function normalizeHeaders(hdrs: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!hdrs) return out;
  if (hdrs instanceof Headers) {
    hdrs.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
  } else if (Array.isArray(hdrs)) {
    for (const [k, v] of hdrs) out[k.toLowerCase()] = v;
  } else {
    for (const [k, v] of Object.entries(hdrs)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

const STUDIO_QUERY_OP_SUFFIXES = new Set([
  "eq",
  "neq",
  "in",
  "like",
  "gt",
  "gte",
  "lt",
  "lte",
  "subtreeOf"
]);

function parseSearchParams(params: URLSearchParams): SearchCriteria {
  const reserved = new Set(["pageNumber", "pageSize", "sortBy", "sortDirection", "asOf"]);
  const filters: SearchFilterPredicate[] = [];
  for (const [rawKey, v] of params.entries()) {
    if (reserved.has(rawKey) || v === "") continue;
    let field = rawKey;
    let op: SearchFilterPredicate["op"] = "eq";
    const colonIdx = rawKey.lastIndexOf(":");
    const dunderIdx = rawKey.lastIndexOf("__");
    if (colonIdx > 0 && STUDIO_QUERY_OP_SUFFIXES.has(rawKey.slice(colonIdx + 1))) {
      field = rawKey.slice(0, colonIdx);
      op = rawKey.slice(colonIdx + 1) as SearchFilterPredicate["op"];
    } else if (dunderIdx > 0 && STUDIO_QUERY_OP_SUFFIXES.has(rawKey.slice(dunderIdx + 2))) {
      field = rawKey.slice(0, dunderIdx);
      op = rawKey.slice(dunderIdx + 2) as SearchFilterPredicate["op"];
    }
    const parsedVal: unknown =
      op === "in" ? v.split(",").map((s) => s.trim()).filter(Boolean) : v;
    filters.push({ field, op, value: parsedVal });
  }
  return {
    pageNumber: params.has("pageNumber") ? Number(params.get("pageNumber")) : 0,
    pageSize: params.has("pageSize") ? Number(params.get("pageSize")) : 20,
    sortBy: params.get("sortBy") ?? undefined,
    sortDirection: params.get("sortDirection") === "DESC" ? "DESC" : "ASC",
    ...(params.get("asOf") ? { asOf: params.get("asOf")! } : {}),
    filters
  };
}

function buildJsonResponse(status: number, body: unknown, ver?: number): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ver !== undefined) headers["ETag"] = `"${ver}"`;
  return new Response(JSON.stringify(body), { status, headers });
}

function buildProblemResponse(code: ErrorCode, detail: string, violations?: unknown): Response {
  const status =
    code === "NOT_FOUND"
      ? 404
      : code === "FORBIDDEN"
        ? 403
        : code === "INVARIANT_VIOLATION"
          ? 422
          : 409;
  return new Response(
    JSON.stringify({
      type: `https://portloom.de-braighter.cloud/problems/${code.toLowerCase()}`,
      title: code,
      status,
      detail,
      code,
      ...(violations ? { errors: violations } : {})
    }),
    {
      status,
      headers: { "Content-Type": "application/problem+json" }
    }
  );
}
