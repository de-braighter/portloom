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
import { getPathValue } from "../kernel/json-logic.js";
import type {
  ErrorCode,
  PrincipalContext,
  SearchCriteria,
  SearchFilterPredicate
} from "../kernel/ports.js";
import { SkeletonMachine } from "../kernel/skeleton-machine.js";
import type {
  ApplicationSkeleton,
  CompiledHttpDocumentBindingPlan,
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

export interface StudioDocumentRecord {
  readonly blobId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  scanStatus: "PENDING_SCAN" | "CLEAN" | "QUARANTINED";
  readonly uploadedBy: string;
  readonly uploadedAt: string;
  wormLocked?: boolean;
  readonly templateId?: string;
  extractedMeta?: JsonObj;
}

export interface StudioBrowserBlobVault {
  readonly getMetadata: (blobId: string) => StudioDocumentRecord | undefined;
  readonly readBytes: (blobId: string) => Uint8Array | undefined;
  readonly updateScanStatus: (
    blobId: string,
    update: { readonly scanStatus: "CLEAN" | "QUARANTINED"; readonly extractedMeta?: JsonObj }
  ) => StudioDocumentRecord | undefined;
  readonly deleteBlob: (blobId: string) => boolean;
}

export interface ServerlessStudioRuntime {
  readonly backendSkeletons: readonly ApplicationSkeleton[];
  readonly frontendSkeleton: ApplicationSkeleton;
  readonly backendMachines: ReadonlyMap<string, SkeletonMachine>;
  readonly backendEffects: RecordingEffectAdapter;
  readonly blobVault: StudioBrowserBlobVault;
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

  // Browser-safe (0 node:* imports!) Web-Crypto SHA-256 Claim-Check Document Vault for Studio
  let blobCounter = 0;
  const blobEntries = new Map<string, { meta: StudioDocumentRecord; bytes: Uint8Array }>();
  const sha256HexWebCrypto = async (bytes: Uint8Array): Promise<string> => {
    const ab = new Uint8Array(bytes).buffer;
    const digest = await globalThis.crypto.subtle.digest("SHA-256", ab);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  };
  const stageInStudioVault = async (opts: {
    readonly filename: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
    readonly uploadedBy: string;
    readonly scanStatus: "PENDING_SCAN" | "CLEAN" | "QUARANTINED";
    readonly wormLocked?: boolean;
    readonly templateId?: string;
  }): Promise<StudioDocumentRecord> => {
    blobCounter += 1;
    const blobId = `studio-blob-${String(blobCounter).padStart(4, "0")}`;
    const copy = new Uint8Array(opts.bytes);
    const sha256 = await sha256HexWebCrypto(copy);
    const safeName =
      (opts.filename.replace(/\\/g, "/").split("/").pop() ?? "document.bin").replace(
        /[^a-zA-Z0-9._-]/g,
        "_"
      ) || "document.bin";
    const meta: StudioDocumentRecord = {
      blobId,
      filename: safeName,
      mimeType: opts.mimeType.toLowerCase(),
      sizeBytes: copy.byteLength,
      sha256,
      scanStatus: opts.scanStatus,
      uploadedBy: opts.uploadedBy,
      uploadedAt: beContext.now(),
      ...(opts.wormLocked ? { wormLocked: true } : {}),
      ...(opts.templateId ? { templateId: opts.templateId } : {})
    };
    blobEntries.set(blobId, { meta, bytes: copy });
    return { ...meta };
  };

  beEffects.onPort("blob.wormLock", (payload) => {
    const ids = Array.isArray(payload["blobIds"]) ? payload["blobIds"].map(String) : [];
    for (const id of ids) {
      const entry = blobEntries.get(id);
      if (entry) entry.meta.wormLocked = true;
    }
    return { lockedCount: ids.length };
  });

  const blobVault: StudioBrowserBlobVault = {
    getMetadata: (blobId) => {
      const hit = blobEntries.get(blobId);
      return hit ? { ...hit.meta } : undefined;
    },
    readBytes: (blobId) => {
      const hit = blobEntries.get(blobId);
      return hit ? new Uint8Array(hit.bytes) : undefined;
    },
    updateScanStatus: (blobId, upd) => {
      const hit = blobEntries.get(blobId);
      if (!hit) return undefined;
      hit.meta.scanStatus = upd.scanStatus;
      if (upd.extractedMeta) hit.meta.extractedMeta = structuredClone(upd.extractedMeta);
      return { ...hit.meta };
    },
    deleteBlob: (blobId) => {
      const hit = blobEntries.get(blobId);
      if (!hit) return false;
      if (hit.meta.wormLocked) {
        throw new Error(`BLOB_WORM_LOCKED: '${blobId}' cannot be deleted`);
      }
      return blobEntries.delete(blobId);
    }
  };

  const backendMachines = new Map<string, SkeletonMachine>();
  const routeTable: {
    readonly machine: SkeletonMachine;
    readonly plan: CompiledHttpRoutePlan;
    readonly regex: RegExp;
    readonly paramNames: readonly string[];
  }[] = [];
  const docRouteTable: {
    readonly machine: SkeletonMachine;
    readonly plan: CompiledHttpDocumentBindingPlan;
    readonly regex: RegExp;
    readonly paramNames: readonly string[];
  }[] = [];

  for (const skel of backendSkeletons) {
    beStore.registerSkeleton(skel);
    for (const tpl of Object.values(skel.adapterPlans.documentTemplates ?? {})) {
      beEffects.onPort(tpl.portId, async (payload, meta) => {
        const interp = (pattern: string) =>
          pattern.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, p: string) => {
            const v = getPathValue({ ...payload, id: payload["id"] ?? meta.aggregateId }, p);
            return v === undefined || v === null ? "" : String(v);
          });
        const filename = interp(tpl.filenamePattern);
        const textBody = tpl.templateBody
          ? interp(tpl.templateBody)
          : `%PDF-1.4\n% Generated ${tpl.templateId} for ${meta.aggregateId}\n${JSON.stringify(payload)}\n%%EOF`;
        const bytes = new TextEncoder().encode(textBody);
        return stageInStudioVault({
          filename,
          mimeType: tpl.mimeType,
          bytes,
          uploadedBy: `system:docgen:${tpl.templateId}`,
          scanStatus: "CLEAN",
          wormLocked: tpl.wormLock,
          templateId: tpl.templateId
        });
      });
    }

    const machine = new SkeletonMachine(skel, {
      store: beStore,
      uow: beUow,
      effects: beEffects,
      context: beContext,
      extensions: new MapExtensionAdapter()
    });
    backendMachines.set(skel.moduleId, machine);

    for (const dPlan of skel.adapterPlans.httpDocumentRoutes ?? []) {
      const paramNames: string[] = [];
      const pattern = dPlan.pathTemplate.replace(/\{([^}]+)\}/g, (_, name: string) => {
        paramNames.push(name);
        return "([^/]+)";
      });
      docRouteTable.push({
        machine,
        plan: dPlan,
        regex: new RegExp(`^${pattern}$`),
        paramNames
      });
    }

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

    for (const dEntry of docRouteTable) {
      if (dEntry.plan.method !== method) continue;
      const dExec = dEntry.regex.exec(parsed.pathname);
      if (!dExec) continue;
      const pathParams: Record<string, string> = {};
      for (let i = 0; i < dEntry.paramNames.length; i++) {
        pathParams[dEntry.paramNames[i]!] = decodeURIComponent(dExec[i + 1] ?? "");
      }

      if (dEntry.plan.kind === "upload") {
        const hdrs = normalizeHeaders(init?.headers);
        const mime = (hdrs["content-type"] ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
        const filename = hdrs["x-document-filename"]
          ? decodeURIComponent(hdrs["x-document-filename"])
          : (parsed.searchParams.get("filename") ?? "upload.bin");
        const rawBody = init?.body;
        const bytes =
          rawBody instanceof Uint8Array
            ? rawBody
            : typeof rawBody === "string"
              ? new TextEncoder().encode(rawBody)
              : new Uint8Array(0);
        if (dEntry.plan.maxBytes !== undefined && bytes.byteLength > dEntry.plan.maxBytes) {
          return new Response(
            JSON.stringify({ code: "BLOB_TOO_LARGE", status: 413, detail: "File too large" }),
            { status: 413, headers: { "Content-Type": "application/problem+json" } }
          );
        }
        if (
          dEntry.plan.allowedMimeTypes &&
          !dEntry.plan.allowedMimeTypes.map((m) => m.toLowerCase()).includes(mime)
        ) {
          return new Response(
            JSON.stringify({ code: "BLOB_MIME_FORBIDDEN", status: 415, detail: "MIME forbidden" }),
            { status: 415, headers: { "Content-Type": "application/problem+json" } }
          );
        }
        const staged = await stageInStudioVault({
          filename,
          mimeType: mime,
          bytes,
          uploadedBy: beContext.principal().subject,
          scanStatus: dEntry.plan.requireScan ? "PENDING_SCAN" : "CLEAN"
        });
        return buildJsonResponse(dEntry.plan.successStatus, staged);
      }

      // Download route in Studio
      const blobId = dEntry.plan.blobIdParam ? (pathParams[dEntry.plan.blobIdParam] ?? "") : "";
      if (dEntry.plan.readBindingId && dEntry.plan.targetIdParam) {
        const targetId = pathParams[dEntry.plan.targetIdParam] ?? "";
        const readRes = await dEntry.machine.read({
          bindingId: dEntry.plan.readBindingId,
          targetId
        });
        if (!readRes.ok) return buildProblemResponse(readRes.code, readRes.message);
      }
      const stored = blobEntries.get(blobId);
      if (!stored) return buildProblemResponse("NOT_FOUND", `Blob '${blobId}' not found`);
      if (stored.meta.scanStatus === "QUARANTINED") {
        return new Response(
          JSON.stringify({ code: "BLOB_QUARANTINED", status: 423, detail: "Quarantined" }),
          { status: 423, headers: { "Content-Type": "application/problem+json" } }
        );
      }
      if (stored.meta.scanStatus === "PENDING_SCAN" && !dEntry.plan.allowPendingDownload) {
        return new Response(
          JSON.stringify({ code: "BLOB_SCAN_PENDING", status: 409, detail: "Scan pending" }),
          { status: 409, headers: { "Content-Type": "application/problem+json" } }
        );
      }
      return new Response(new Uint8Array(stored.bytes), {
        status: 200,
        headers: {
          "Content-Type": stored.meta.mimeType,
          ETag: `"${stored.meta.sha256}"`
        }
      });
    }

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
    blobVault,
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
