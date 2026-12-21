import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, normalize, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { NodeBackendContextAdapter } from "./adapters/backend/runtime-context.js";
import { UsmSseLivePushHub } from "./adapters/backend/sse-live-push.js";
import {
  GenericSqliteJsonStoreAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  generateSchemaDdl
} from "./adapters/backend/sqlite-store-and-outbox.js";
import { MapExtensionAdapter } from "./adapters/common/in-memory-adapters.js";
import { USM_WEB_DESIGN_SYSTEM_CSS } from "./adapters/frontend/web-dom-design-system.js";
import type {
  ErrorCode,
  PrincipalContext,
  SearchCriteria,
  SearchFilterPredicate,
  Violation
} from "./kernel/ports.js";
import { SkeletonMachine } from "./kernel/skeleton-machine.js";
import type {
  ApplicationSkeleton,
  CompiledHttpRoutePlan,
  JsonObj
} from "./kernel/skeleton-types.js";
import { generateMermaidDiagrams } from "./linker/diagram-generator.js";
import { compileFromFile } from "./linker/index.js";

export interface WorkbenchServerOptions {
  readonly backendFiles: readonly string[];
  readonly frontendFile: string;
  readonly port?: number;
  readonly host?: string;
  readonly dbPath?: string;
  readonly seedDemoData?: boolean;
}

interface MountedRoute {
  readonly machine: SkeletonMachine;
  readonly plan: CompiledHttpRoutePlan;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
}

const DEFAULT_DE_MESSAGES: Record<string, string> = {
  "common.all": "Alle",
  "common.pleaseSelect": "Bitte wählen",
  "common.emptyCollection": "Noch keine Einträge vorhanden.",
  "common.addItem": "Position hinzufügen",
  "common.error": "Fehler",
  "order-cockpit.transitions.START_CREATE": "+ Neuer Auftrag",
  "order-cockpit.transitions.NEXT": "Weiter zur Prüfung →",
  "order-cockpit.transitions.BACK": "← Zurück",
  "order-cockpit.transitions.CANCEL": "Abbrechen",
  "order-cockpit.transitions.SUBMIT_ORDER": "Auftrag verbindlich absenden",
  "order-cockpit.transitions.OPEN_REJECT": "Auftrag ablehnen",
  "order-cockpit.transitions.CONFIRM_REJECT": "Ablehnung bestätigen",
  "order-cockpit.transitions.CLOSE_DETAIL": "Schliessen",
  "order-cockpit.filter.status.label": "Status-Filter",
  "order-cockpit.OrderView.orderNumber.label": "Auftrags-Nr.",
  "order-cockpit.OrderView.status.label": "Status",
  "order-cockpit.OrderView.customerId.label": "Kunde",
  "order-cockpit.OrderView.totalAmount.label": "Gesamtbetrag",
  "order-cockpit.OrderView.itemCount.label": "Anzahl Positionen",
  "order-cockpit.OrderView.rejectionReason.label": "Ablehnungsgrund",
  "order-cockpit.CreateOrderDraft.customerId.label": "Kunde",
  "order-cockpit.CreateOrderDraft.deliveryType.label": "Versandart",
  "order-cockpit.CreateOrderDraft.currency.label": "Währung",
  "order-cockpit.CreateOrderDraft.items.label": "Auftragspositionen",
  "order-cockpit.CreateOrderDraft.confirmExpressFee.label": "Express-Zuschlagspflicht bestätigt",
  "order-cockpit.RejectCommand.reason.label": "Ablehnungsgrund",
  "governance.justification.tooShortForHighValue":
    "Ab 1'000 CHF ist eine ausführliche Begründung (mind. 20 Zeichen) erforderlich.",
  "order.created": "Auftrag erfolgreich angelegt und in Outbox protokolliert.",
  "order.rejected": "Auftrag abgelehnt (Diff-SQL + Outbox aktualisiert).",
  createWizard: "Neuen Auftrag erfassen (2-Schritte-Wizard)",
  rejectModal: "Auftrag ablehnen",
  stepBasics: "Basisdaten & Positionen",
  stepReview: "Zusammenfassung prüfen"
};

export async function startUsmWorkbenchServer(opts: WorkbenchServerOptions): Promise<{
  readonly port: number;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const frontendSkeleton = compileFromFile(opts.frontendFile);
  const backendSkeletons = opts.backendFiles.map((f) => compileFromFile(f));

  const db = new DatabaseSync(opts.dbPath ?? ":memory:");
  for (const skel of backendSkeletons) {
    for (const ddl of generateSchemaDdl(skel)) {
      db.exec(ddl);
    }
  }

  const contextAdapter = new NodeBackendContextAdapter({
    subject: "clara-creator",
    roles: ["ORDER_CREATOR", "ORDER_APPROVER"],
    claims: {}
  });
  const uow = new SqliteUnitOfWorkAdapter(db);
  const outbox = new TransactionalOutboxEffectAdapter(db);
  const sseHub = new UsmSseLivePushHub();
  const sqlLogs: string[] = [];

  const mountedRoutes: MountedRoute[] = [];
  const machinesByModule = new Map<string, SkeletonMachine>();

  for (const skel of backendSkeletons) {
    const store = new GenericSqliteJsonStoreAdapter(db, skel);
    // Share SQL log pointer for live inspector
    const origSave = store.save.bind(store);
    store.save = async (...args) => {
      const ver = await origSave(...args);
      sqlLogs.push(...store.executedSqlLog.splice(0));
      return ver;
    };

    const machine = new SkeletonMachine(skel, {
      store,
      uow,
      effects: outbox,
      context: contextAdapter,
      extensions: new MapExtensionAdapter()
    });
    machinesByModule.set(skel.moduleId, machine);

    for (const routePlan of skel.adapterPlans.httpRoutes ?? []) {
      const paramNames: string[] = [];
      const pattern = routePlan.pathTemplate.replace(/\{([^}]+)\}/g, (_, pName: string) => {
        paramNames.push(pName);
        return "([^/]+)";
      });
      mountedRoutes.push({
        machine,
        plan: routePlan,
        regex: new RegExp(`^${pattern}$`),
        paramNames
      });
    }
  }

  if (opts.seedDemoData !== false) {
    await seedInitialDemoRecords(machinesByModule, contextAdapter);
  }

  const distSrcRoot = resolve(fileURLToPath(new URL(".", import.meta.url)));
  const studioInitialBundle = buildStudioInitialBundle(opts.backendFiles, opts.frontendFile);

  const server = createServer((req, res) => {
    void handleHttp(req, res, {
      frontendSkeleton,
      studioInitialBundle,
      mountedRoutes,
      contextAdapter,
      outbox,
      sseHub,
      sqlLogs,
      distSrcRoot
    });
  });

  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 4321;
  await new Promise<void>((resPromise, rejPromise) => {
    server.once("error", rejPromise);
    server.listen(requestedPort, host, () => resPromise());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : requestedPort;

  return {
    port,
    baseUrl: `http://${host}:${port}`,
    close: async () => {
      sseHub.closeAll();
      server.closeAllConnections();
      await new Promise<void>((resP, rejP) =>
        server.close((err) => (err ? rejP(err) : resP()))
      );
      db.close();
    }
  };
}

async function seedInitialDemoRecords(
  machines: ReadonlyMap<string, SkeletonMachine>,
  contextAdapter: NodeBackendContextAdapter
): Promise<void> {
  const customerMachine = machines.get("customer-directory");
  const orderMachine = machines.get("order-service");
  let firstCustomerId = "11111111-1111-7111-8111-111111111111";

  if (customerMachine) {
    for (const name of ["Post Logistics AG", "SBB Cargo AG", "Swisscom Enterprise"]) {
      const created = await customerMachine.dispatch({
        bindingId: "customersApi.createCustomer",
        payload: { displayName: name }
      });
      if (created.ok && name === "Post Logistics AG") {
        firstCustomerId = created.id;
      }
    }
  }

  if (orderMachine) {
    await contextAdapter.runWithPrincipal(
      { subject: "clara-creator", roles: ["ORDER_CREATOR"], claims: {} },
      async () => {
        await orderMachine.dispatch({
          bindingId: "ordersApi.createOrder",
          payload: {
            customerId: firstCustomerId,
            deliveryType: "EXPRESS",
            currency: "CHF",
            items: [
              { sku: "CORE-ROUTER-X", quantity: 2, unitPrice: 5400 },
              { sku: "FIBER-SFP-25G", quantity: 4, unitPrice: 350 }
            ]
          }
        });
      }
    );
  }
}

async function handleHttp(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    readonly frontendSkeleton: ApplicationSkeleton;
    readonly studioInitialBundle: JsonObj;
    readonly mountedRoutes: readonly MountedRoute[];
    readonly contextAdapter: NodeBackendContextAdapter;
    readonly outbox: TransactionalOutboxEffectAdapter;
    readonly sseHub: UsmSseLivePushHub;
    readonly sqlLogs: readonly string[];
    readonly distSrcRoot: string;
  }
): Promise<void> {
  try {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://localhost");

    if (method === "GET" && url.pathname === "/__usm/events") {
      ctx.sseHub.handleSseSubscribe(req, res);
      return;
    }

    if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildHostHtml(ctx.frontendSkeleton.moduleId));
      return;
    }

    if (method === "GET" && url.pathname === "/studio") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildStudioHtml());
      return;
    }

    if (method === "GET" && url.pathname === "/__usm/studio-bundle.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(ctx.studioInitialBundle));
      return;
    }

    if (method === "GET" && url.pathname === "/__usm/skeleton.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(ctx.frontendSkeleton));
      return;
    }

    if (method === "GET" && url.pathname === "/__usm/diagrams.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          frontend: generateMermaidDiagrams(ctx.frontendSkeleton),
          backends: [...new Set(ctx.mountedRoutes.map((r) => r.machine.skeleton))].map((s) =>
            generateMermaidDiagrams(s)
          )
        })
      );
      return;
    }

    if (method === "GET" && url.pathname === "/__usm/inspector.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          outbox: ctx.outbox.readPendingOutbox(),
          recentSql: ctx.sqlLogs.slice(-12)
        })
      );
      return;
    }

    if (method === "GET" && url.pathname.startsWith("/__usm/js/")) {
      const rel = normalize(url.pathname.slice("/__usm/js/".length)).replace(/^(\.\.(\/|\\|$))+/, "");
      const targetFile = resolve(ctx.distSrcRoot, rel);
      const allowedPrefix = (ctx.distSrcRoot.endsWith(sep) ? ctx.distSrcRoot : ctx.distSrcRoot + sep).toLowerCase();
      if (!targetFile.toLowerCase().startsWith(allowedPrefix) || extname(targetFile) !== ".js") {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const code = readFileSync(targetFile, "utf8");
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(code);
      return;
    }

    // Match mounted OpenAPI Backend routes
    for (const m of ctx.mountedRoutes) {
      if (m.plan.method !== method) continue;
      const exec = m.regex.exec(url.pathname);
      if (!exec) continue;

      const pathParams: Record<string, string> = {};
      for (let i = 0; i < m.paramNames.length; i++) {
        pathParams[m.paramNames[i]!] = decodeURIComponent(exec[i + 1] ?? "");
      }

      const principal = extractPrincipal(req);
      await ctx.contextAdapter.runWithPrincipal(principal, async () => {
        const binding = m.machine.skeleton.bindings[m.plan.bindingId]!;
        if (binding.kind === "history") {
          const targetId = m.plan.targetIdParam ? pathParams[m.plan.targetIdParam] : "";
          const out = await m.machine.history({ bindingId: m.plan.bindingId, targetId: targetId ?? "" });
          if (!out.ok) {
            sendProblem(res, mapStatus(out.code), out.code, out.message);
            return;
          }
          sendJson(res, m.plan.successStatus, { id: out.id, entries: out.entries });
          return;
        }
        if (binding.kind === "read") {
          const targetId = m.plan.targetIdParam ? pathParams[m.plan.targetIdParam] : "";
          const out = await m.machine.read({ bindingId: m.plan.bindingId, targetId: targetId ?? "" });
          if (!out.ok) {
            sendProblem(res, mapStatus(out.code), out.code, out.message);
            return;
          }
          sendJson(res, m.plan.successStatus, out.data, out.version);
          return;
        }
        if (binding.kind === "search") {
          const out = await m.machine.search({
            bindingId: m.plan.bindingId,
            criteria: parseQueryCriteria(url.searchParams)
          });
          if (!out.ok) {
            sendProblem(res, mapStatus(out.code), out.code, out.message);
            return;
          }
          sendJson(res, m.plan.successStatus, out.page);
          return;
        }

        const body = await readBody(req);
        const expectedVersion = parseIfMatch(req.headers["if-match"]);
        const targetId = m.plan.targetIdParam ? pathParams[m.plan.targetIdParam] : undefined;
        const out = await m.machine.dispatch({
          bindingId: m.plan.bindingId,
          targetId,
          expectedVersion,
          payload: body
        });
        if (!out.ok) {
          sendProblem(res, mapStatus(out.code), out.code, out.message, out.violations);
          return;
        }
        const machinePlan = m.machine.skeleton.machines[binding.machineId];
        const stateField = machinePlan?.stateField;
        const nextState =
          stateField && typeof out.data[stateField] === "string"
            ? String(out.data[stateField])
            : undefined;
        ctx.sseHub.broadcastMutation({
          moduleId: m.machine.skeleton.moduleId,
          bindingId: m.plan.bindingId,
          modelId: binding.modelId,
          aggregateId: out.id,
          version: out.version,
          state: nextState,
          source: "http"
        });
        sendJson(res, m.plan.successStatus, out.data, out.version);
      });
      return;
    }

    sendProblem(res, 404, "NOT_FOUND", `No route matched ${method} ${url.pathname}`);
  } catch (err) {
    sendProblem(res, 500, "INTERNAL_ERROR", err instanceof Error ? err.message : "Server error");
  }
}

function buildHostHtml(moduleId: string): string {
  return `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>USM Live Runtime — ${moduleId}</title>
  <style>
${USM_WEB_DESIGN_SYSTEM_CSS}
.usm-devbar {
  background: #0f172a;
  color: #f8fafc;
  padding: 10px 24px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  font-size: 0.85rem;
}
.usm-devbar select, .usm-devbar button {
  background: #1e293b;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 5px;
  padding: 5px 10px;
  font-size: 0.83rem;
  cursor: pointer;
}
.usm-inspector {
  max-width: 1320px;
  margin: 0 auto 24px;
  padding: 0 24px;
}
.usm-inspector pre {
  background: #0f172a;
  color: #e2e8f0;
  padding: 14px;
  border-radius: 8px;
  font-size: 0.78rem;
  overflow-x: auto;
}
  </style>
</head>
<body>
  <div class="usm-devbar">
    <div>
      <strong>Portloom USM Runtime</strong> · Modul: <code>${moduleId}</code>
      <span style="color:#94a3b8;margin-left:8px">(100 % deklarativ aus YAML + OpenAPI + JSONLogic)</span>
    </div>
    <div style="display:flex;gap:10px;align-items:center">
      <label for="persona-select">Rolle (HATEOAS-light <code>_actions</code>):</label>
      <select id="persona-select">
        <option value="clara-creator|ORDER_CREATOR,ORDER_APPROVER">Clara &amp; Martin (Creator + Approver)</option>
        <option value="clara-creator|ORDER_CREATOR">Nur ORDER_CREATOR (Storno gesperrt)</option>
        <option value="martin-approver|ORDER_APPROVER">Nur ORDER_APPROVER (Storno aktiv)</option>
      </select>
      <button id="toggle-inspector" type="button">SQL &amp; Outbox Inspector</button>
      <a href="/studio" style="color:#38bdf8;text-decoration:none;font-weight:600"> Serverless Live-Studio →</a>
    </div>
  </div>

  <div id="usm-app"></div>

  <div id="inspector-panel" class="usm-inspector" hidden>
    <pre id="inspector-json">Lade Inspector…</pre>
  </div>

  <script type="module">
    import { bootBrowserFrontendApp } from "/__usm/js/adapters/frontend/browser-client.js";

    const MESSAGES = ${JSON.stringify(DEFAULT_DE_MESSAGES)};
    const personaSelect = document.getElementById("persona-select");
    const inspectorPanel = document.getElementById("inspector-panel");
    const inspectorPre = document.getElementById("inspector-json");

    function getPersonaHeaders() {
      const [subject, roles] = personaSelect.value.split("|");
      return { "x-usm-subject": subject, "x-usm-roles": roles };
    }

    const app = await bootBrowserFrontendApp({
      mountElement: document.getElementById("usm-app"),
      getHeaders: getPersonaHeaders,
      messages: MESSAGES
    });

    async function refreshInspector() {
      if (inspectorPanel.hidden) return;
      const r = await fetch("/__usm/inspector.json");
      const data = await r.json();
      inspectorPre.textContent = JSON.stringify(
        { uiState: app.store.getSnapshot().state, ...data },
        null,
        2
      );
    }

    app.store.subscribe(() => { refreshInspector(); });
    personaSelect.addEventListener("change", async () => {
      await app.reloadCurrentRoute();
      await refreshInspector();
    });
    document.getElementById("toggle-inspector").addEventListener("click", async () => {
      inspectorPanel.hidden = !inspectorPanel.hidden;
      await refreshInspector();
    });
  </script>
</body>
</html>`;
}

function extractPrincipal(req: IncomingMessage): PrincipalContext {
  const subject =
    typeof req.headers["x-usm-subject"] === "string"
      ? req.headers["x-usm-subject"]
      : "demo-user";
  const rolesStr =
    typeof req.headers["x-usm-roles"] === "string"
      ? req.headers["x-usm-roles"]
      : "ORDER_CREATOR,ORDER_APPROVER";
  return {
    subject,
    roles: rolesStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    claims: {}
  };
}

function parseIfMatch(hdr: string | string[] | undefined): number | undefined {
  if (typeof hdr !== "string") return undefined;
  const n = Number(hdr.replace(/^W\//, "").replace(/^"|"$/g, ""));
  return Number.isInteger(n) ? n : undefined;
}

const SERVE_QUERY_OP_SUFFIXES = new Set([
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

function parseQueryCriteria(params: URLSearchParams): SearchCriteria {
  const reserved = new Set(["pageNumber", "pageSize", "sortBy", "sortDirection", "asOf"]);
  const filters: SearchFilterPredicate[] = [];
  for (const [rawKey, v] of params.entries()) {
    if (reserved.has(rawKey) || v === "") continue;
    let field = rawKey;
    let op: SearchFilterPredicate["op"] = "eq";
    const colonIdx = rawKey.lastIndexOf(":");
    const dunderIdx = rawKey.lastIndexOf("__");
    if (colonIdx > 0 && SERVE_QUERY_OP_SUFFIXES.has(rawKey.slice(colonIdx + 1))) {
      field = rawKey.slice(0, colonIdx);
      op = rawKey.slice(colonIdx + 1) as SearchFilterPredicate["op"];
    } else if (dunderIdx > 0 && SERVE_QUERY_OP_SUFFIXES.has(rawKey.slice(dunderIdx + 2))) {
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

function mapStatus(code: ErrorCode): number {
  switch (code) {
    case "NOT_FOUND":
      return 404;
    case "FORBIDDEN":
      return 403;
    case "STATE_CONFLICT":
    case "VERSION_CONFLICT":
      return 409;
    case "INVARIANT_VIOLATION":
      return 422;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, ver?: number): void {
  const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
  if (ver !== undefined) headers["ETag"] = `"${ver}"`;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function sendProblem(
  res: ServerResponse,
  status: number,
  code: string,
  detail: string,
  violations?: readonly Violation[]
): void {
  res.writeHead(status, { "Content-Type": "application/problem+json; charset=utf-8" });
  res.end(
    JSON.stringify({
      type: `https://portloom.de-braighter.cloud/problems/${code.toLowerCase()}`,
      title: code,
      status,
      detail,
      code,
      ...(violations ? { errors: violations } : {})
    })
  );
}

async function readBody(req: IncomingMessage): Promise<JsonObj> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const txt = Buffer.concat(chunks).toString("utf8").trim();
  return txt ? (JSON.parse(txt) as JsonObj) : {};
}

function buildStudioInitialBundle(
  backendFiles: readonly string[],
  frontendFile: string
): JsonObj {
  const feAbs = resolve(frontendFile);
  const feDir = dirname(feAbs);
  const frontendModule = parseYaml(readFileSync(feAbs, "utf8")) as JsonObj;
  const backendModules = backendFiles.map((f) => parseYaml(readFileSync(resolve(f), "utf8")) as JsonObj);

  const contracts: Record<string, JsonObj> = {};
  const ruleLibraries: Record<string, JsonObj> = {};

  for (const mod of [frontendModule, ...backendModules]) {
    const rawC = (mod["contracts"] as JsonObj | undefined) ?? {};
    for (const [alias, cVal] of Object.entries(rawC)) {
      if (!contracts[alias]) {
        const rel = String((cVal as JsonObj)["openapi"]);
        contracts[alias] = parseYaml(readFileSync(resolve(feDir, rel), "utf8")) as JsonObj;
      }
    }
    const rawL = (mod["ruleLibraries"] as JsonObj | undefined) ?? {};
    for (const [alias, lVal] of Object.entries(rawL)) {
      if (!ruleLibraries[alias]) {
        const rel = String((lVal as JsonObj)["source"]);
        ruleLibraries[alias] = parseYaml(readFileSync(resolve(feDir, rel), "utf8")) as JsonObj;
      }
    }
  }

  return { contracts, ruleLibraries, backendModules, frontendModule };
}

function buildStudioHtml(): string {
  return `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Portloom USM Serverless In-Browser Studio</title>
  <style>
${USM_WEB_DESIGN_SYSTEM_CSS}
.studio-grid {
  display: grid;
  grid-template-columns: minmax(400px, 0.95fr) minmax(440px, 1.05fr);
  min-height: calc(100vh - 48px);
}
.studio-editor-pane {
  background: #0f172a;
  color: #e2e8f0;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  border-right: 1px solid #334155;
}
.studio-editor-pane textarea {
  flex: 1;
  min-height: 360px;
  background: #020617;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 12px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 0.82rem;
}
.studio-status {
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 0.82rem;
  font-weight: 600;
}
.studio-status.ok { background: #064e3b; color: #a7f3d0; }
.studio-status.err { background: #7f1d1d; color: #fecaca; }
  </style>
</head>
<body>
  <div class="usm-devbar" style="background:#0f172a;color:#f8fafc;padding:10px 20px;display:flex;justify-content:space-between;align-items:center">
    <div><strong>Portloom USM Serverless Live-Studio</strong> · 100 % In-Browser Linker + Loopback Backend + 12-Slot UI + MCP</div>
    <a href="/" style="color:#38bdf8;text-decoration:none;font-weight:600">← Zur SQLite/HTTP Workbench</a>
  </div>
  <div class="studio-grid">
    <div class="studio-editor-pane">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>Live Bundle JSON (Rules + OpenAPI + Backend + Frontend)</strong>
        <button id="recompile-btn" class="usm-btn usm-btn-primary" type="button">Neu kompilieren &amp; Beweisen</button>
      </div>
      <div id="compile-status" class="studio-status ok">Initialisiere Browser-Compiler…</div>
      <textarea id="bundle-editor" spellcheck="false"></textarea>
      <details>
        <summary style="cursor:pointer;font-size:0.83rem;font-weight:600">Generierte Mermaid-Diagramme &amp; MCP-Snapshot</summary>
        <pre id="mermaid-out" style="max-height:220px;overflow:auto;background:#020617;padding:10px;border-radius:6px;font-size:0.76rem"></pre>
      </details>
    </div>
    <div style="overflow:auto">
      <div id="studio-mount"></div>
    </div>
  </div>
  <script type="module">
    import { createServerlessStudioRuntime } from "/__usm/js/studio/in-browser-runtime.js";
    import { WebDomDesignSystemAdapter } from "/__usm/js/adapters/frontend/web-dom-design-system.js";

    const editor = document.getElementById("bundle-editor");
    const statusEl = document.getElementById("compile-status");
    const mermaidOut = document.getElementById("mermaid-out");
    const mountEl = document.getElementById("studio-mount");

    const initialBundle = await (await fetch("/__usm/studio-bundle.json")).json();
    editor.value = JSON.stringify(initialBundle, null, 2);

    let activeRuntime = null;
    let unmountDom = null;

    async function bootFromEditor() {
      const t0 = performance.now();
      try {
        const parsed = JSON.parse(editor.value);
        const rt = createServerlessStudioRuntime(parsed);
        unmountDom?.();
        activeRuntime?.dispose();
        activeRuntime = rt;

        const domAdapter = new WebDomDesignSystemAdapter({
          machine: rt.frontendMachine,
          store: rt.frontendStore,
          projector: rt.projector,
          effects: {
            emit: (portId, payload) =>
              rt.loopbackFetch("http://usm.studio.local/api/customers").then((r) => r.json())
          }
        });
        unmountDom = domAdapter.mount(mountEl);
        await rt.router.navigate("/orders");

        const ms = (performance.now() - t0).toFixed(1);
        statusEl.className = "studio-status ok";
        statusEl.textContent = "PASS: Alle 7 Compiler-Garantien bewiesen & In-Browser Runtime gestartet (" + ms + " ms)";
        mermaidOut.textContent = rt.diagrams.frontend.markdownReport;
      } catch (err) {
        statusEl.className = "studio-status err";
        statusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }

    document.getElementById("recompile-btn").addEventListener("click", bootFromEditor);
    await bootFromEditor();
  </script>
</body>
</html>`;
}

// CLI execution when invoked directly via `node dist/src/serve.js`
const isDirectMain =
  process.argv[1] &&
  normalize(resolve(process.argv[1])) === normalize(fileURLToPath(import.meta.url));

if (isDirectMain) {
  const examplesDir = resolve(
    fileURLToPath(new URL(".", import.meta.url)),
    "../../../docs/usm-architecture/examples"
  );
  const portArgIdx = process.argv.indexOf("--port");
  const port = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : 4321;

  startUsmWorkbenchServer({
    backendFiles: [
      resolve(examplesDir, "customer.backend.yaml"),
      resolve(examplesDir, "order.backend.yaml")
    ],
    frontendFile: resolve(examplesDir, "order-cockpit.frontend.yaml"),
    port
  })
    .then((srv) => {
      console.log(`USM Live Workbench running at ${srv.baseUrl}`);
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
