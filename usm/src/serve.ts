import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, normalize, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  BackendDocumentEffectAdapter,
  InMemoryBlobClaimCheckAdapter,
  type BlobClaimCheckPort
} from "./adapters/backend/blob-claim-check.js";
import { SqliteBackendLifecycleEffectAdapter } from "./adapters/backend/event-and-timer-worker.js";
import { GenericOpenApiHttpAdapter } from "./adapters/backend/openapi-http-server.js";
import {
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  InMemoryKafkaBroker
} from "./adapters/backend/openapi-kafka-adapter.js";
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
import type { PrincipalContext, Violation } from "./kernel/ports.js";
import { SkeletonMachine } from "./kernel/skeleton-machine.js";
import type { ApplicationSkeleton, JsonObj } from "./kernel/skeleton-types.js";
import { generateMermaidDiagrams } from "./linker/diagram-generator.js";
import { compileFromFile, verifyI18nCatalogFile } from "./linker/index.js";

export interface WorkbenchPersonaOption {
  readonly label: string;
  readonly subject: string;
  readonly roles: readonly string[];
  readonly tenantId?: string;
  readonly claims?: JsonObj;
  readonly homeRoute?: string;
}

export interface WorkbenchServerOptions {
  readonly backendFiles: readonly string[];
  readonly frontendFile: string;
  readonly port?: number;
  readonly host?: string;
  readonly dbPath?: string;
  readonly seedDemoData?: boolean;
  readonly defaultPrincipal?: PrincipalContext;
  readonly personas?: readonly WorkbenchPersonaOption[];
  readonly messages?: Readonly<Record<string, string>>;
  readonly i18nFile?: string;
  readonly i18nCatalogs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly defaultLocale?: string;
  readonly blobStore?: BlobClaimCheckPort;
  readonly kafkaBroker?: InMemoryKafkaBroker;
  readonly maxBodyBytes?: number;
}

const DEFAULT_DE_MESSAGES: Record<string, string> = {
  "common.all": "Alle",
  "common.pleaseSelect": "Bitte wählen",
  "common.emptyCollection": "Noch keine Einträge vorhanden.",
  "common.addItem": "Position hinzufügen",
  "common.error": "Fehler",
  "customs-mission-cockpit.transitions.START_CREATE": "+ Neues Zolldossier",
  "customs-mission-cockpit.transitions.NEXT": "Weiter zu Dokumenten →",
  "customs-mission-cockpit.transitions.BACK": "← Zurück",
  "customs-mission-cockpit.transitions.CANCEL": "Abbrechen",
  "customs-mission-cockpit.transitions.SUBMIT_DOSSIER": "Zolldossier einreichen",
  "customs-mission-cockpit.transitions.REFRESH_DOSSIER": "Aktualisieren",
  "customs-mission-cockpit.transitions.EVALUATE_RISK": "DMN-Risikorouting ausführen",
  "customs-mission-cockpit.transitions.APPROVE_CLEARANCE": "Zollfreigabe & WORM-PDF erteilen",
  "customs-mission-cockpit.transitions.OPEN_REJECT": "Dossier ablehnen",
  "customs-mission-cockpit.transitions.CONFIRM_REJECT": "Ablehnung bestätigen",
  "customs-mission-cockpit.transitions.CLOSE_DETAIL": "Schliessen",
  "customs.dossier.created": "Zolldossier angelegt und Dokumente im Claim-Check-Tresor registriert.",
  "customs.dossier.cleared": "Zollfreigabe erteilt — PDF-1.4 generiert und WORM-gesperrt!",
  "customs.dossier.rejected": "Zolldossier abgelehnt.",
  createDossierWizard: "Neues Zolldossier erfassen (Stammdaten-Kaskade & Claim-Check-Upload)",
  rejectDossierModal: "Zolldossier ablehnen",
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
  readonly kafkaBroker: InMemoryKafkaBroker;
  readonly blobStore: BlobClaimCheckPort;
  readonly outbox: TransactionalOutboxEffectAdapter;
  readonly machines: ReadonlyMap<string, SkeletonMachine>;
  readonly contextAdapter: NodeBackendContextAdapter;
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

  const isGoldenMission = backendSkeletons.some((s) => s.moduleId === "customs-mission-service");
  const contextAdapter = new NodeBackendContextAdapter(
    opts.defaultPrincipal ??
      (isGoldenMission
        ? {
            subject: "lead-bern",
            roles: ["TEAM_LEAD", "AUDITOR"],
            claims: { teamId: "TEAM-BERN" }
          }
        : {
            subject: "clara-creator",
            roles: ["ORDER_CREATOR", "ORDER_APPROVER"],
            claims: {}
          })
  );
  const uow = new SqliteUnitOfWorkAdapter(db);
  const outbox = new TransactionalOutboxEffectAdapter(db);
  const sseHub = new UsmSseLivePushHub();
  const blobStore =
    opts.blobStore ??
    new InMemoryBlobClaimCheckAdapter({
      signingSecret: "usm-workbench-live-signing-secret-2026"
    });
  const kafkaBroker = opts.kafkaBroker ?? new InMemoryKafkaBroker(2);
  const sqlLogs: string[] = [];

  const httpAdapters: GenericOpenApiHttpAdapter[] = [];
  const kafkaConsumers: GenericOpenApiKafkaConsumerAdapter[] = [];
  const outboxProducers: GenericOpenApiKafkaOutboxProducerAdapter[] = [];
  const machinesByModule = new Map<string, SkeletonMachine>();
  uow.addAfterCommitHook(async () => {
    for (const prod of outboxProducers) {
      await prod.publishPendingOutbox(new Date().toISOString(), (topic) =>
        kafkaBroker.hasSubscribersForTopic(topic)
      );
    }
  });

  for (const skel of backendSkeletons) {
    const store = new GenericSqliteJsonStoreAdapter(db, skel);
    // Share SQL log pointer for live inspector
    const origSave = store.save.bind(store);
    store.save = async (...args) => {
      const ver = await origSave(...args);
      sqlLogs.push(...store.executedSqlLog.splice(0));
      return ver;
    };

    const docEffects = new BackendDocumentEffectAdapter(skel, blobStore);
    const lifecycleEffects = new SqliteBackendLifecycleEffectAdapter(
      db,
      outbox,
      undefined,
      docEffects
    );

    const machine = new SkeletonMachine(skel, {
      store,
      uow,
      effects: lifecycleEffects,
      context: contextAdapter,
      extensions: new MapExtensionAdapter()
    });
    machinesByModule.set(skel.moduleId, machine);

    if (Object.keys(skel.adapterPlans.kafkaProducers ?? {}).length > 0) {
      outboxProducers.push(new GenericOpenApiKafkaOutboxProducerAdapter(db, skel, kafkaBroker));
    }
    if ((skel.adapterPlans.kafkaConsumers?.length ?? 0) > 0) {
      const consumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, contextAdapter, {
        dltProducer: kafkaBroker,
        sseHub
      });
      await consumer.start(kafkaBroker);
      kafkaConsumers.push(consumer);
    }

    const httpAdapter = new GenericOpenApiHttpAdapter(machine, contextAdapter, {
      sseHub,
      blobStore,
      maxBodyBytes: opts.maxBodyBytes ?? 16 * 1024 * 1024,
      // Auto-mark newly uploaded non-EICAR documents CLEAN in workbench mode so interactive browser uploads are immediately usable
      onDocumentStaged: async (ref, rawBytes) => {
        if (ref.scanStatus !== "PENDING_SCAN" || !blobStore.updateScanStatus) return;
        const textSample = Buffer.from(rawBytes.slice(0, 512)).toString("utf8");
        const isEicar = textSample.includes("EICAR");
        await blobStore.updateScanStatus(ref.blobId, {
          scanStatus: isEicar ? "QUARANTINED" : "CLEAN",
          ...(isEicar ? {} : { extractedMeta: { scanner: "usm-workbench-av", verified: true } })
        });
      }
    });
    httpAdapters.push(httpAdapter);
  }

  if (opts.seedDemoData !== false) {
    await seedInitialDemoRecords(machinesByModule, contextAdapter, kafkaBroker, blobStore);
  }

  const distSrcRoot = resolve(fileURLToPath(new URL(".", import.meta.url)));
  const yamlBrowserRoot = resolve(distSrcRoot, "../../node_modules/yaml/browser");
  const studioInitialBundle = buildStudioInitialBundle(opts.backendFiles, opts.frontendFile);
  const initialRoutePath =
    frontendSkeleton.adapterPlans.urlRoutes?.[0]?.pathTemplate ?? "/orders";

  const loadedI18n = opts.i18nFile ? verifyI18nCatalogFile(opts.i18nFile) : undefined;
  const effectiveI18nCatalogs = opts.i18nCatalogs ?? loadedI18n?.messages;
  const effectiveDefaultLocale = opts.defaultLocale ?? loadedI18n?.defaultLocale ?? "de";

  const server = createServer((req, res) => {
    void handleHttp(req, res, {
      frontendSkeleton,
      backendSkeletons,
      studioInitialBundle,
      initialRoutePath,
      isGoldenMission,
      personas: opts.personas,
      messages: opts.messages,
      i18nCatalogs: effectiveI18nCatalogs,
      defaultLocale: effectiveDefaultLocale,
      httpAdapters,
      outbox,
      sseHub,
      sqlLogs,
      distSrcRoot,
      yamlBrowserRoot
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
    kafkaBroker,
    blobStore,
    outbox,
    machines: machinesByModule,
    contextAdapter,
    close: async () => {
      for (const c of kafkaConsumers) {
        await c.stop();
      }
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
  contextAdapter: NodeBackendContextAdapter,
  kafkaBroker: InMemoryKafkaBroker,
  blobStore: BlobClaimCheckPort
): Promise<void> {
  const customsMachine = machines.get("customs-mission-service");
  if (customsMachine) {
    await kafkaBroker.sendBatch([
      {
        topic: "mdm.orgunits.v1",
        key: "ORG-CH",
        value: JSON.stringify({
          id: "ORG-CH",
          name: "BAZG Zoll Schweiz",
          regionCode: "CH",
          sourceVersion: 1
        }),
        headers: {}
      },
      {
        topic: "mdm.orgunits.v1",
        key: "ORG-MITTE",
        value: JSON.stringify({
          id: "ORG-MITTE",
          name: "Zollkreis Mitte",
          parentOrgId: "ORG-CH",
          regionCode: "CH-MITTE",
          sourceVersion: 1
        }),
        headers: {}
      },
      {
        topic: "mdm.teams.v1",
        key: "TEAM-BERN",
        value: JSON.stringify({
          id: "TEAM-BERN",
          name: "Zollteam Bern-Fracht",
          orgUnitId: "ORG-MITTE",
          sourceVersion: 1
        }),
        headers: {}
      },
      {
        topic: "mdm.teams.v1",
        key: "TEAM-BASEL",
        value: JSON.stringify({
          id: "TEAM-BASEL",
          name: "Zollteam Basel-Rheinhafen",
          orgUnitId: "ORG-MITTE",
          sourceVersion: 1
        }),
        headers: {}
      },
      {
        topic: "mdm.officers.v1",
        key: "OFF-BERN-1",
        value: JSON.stringify({
          id: "OFF-BERN-1",
          teamId: "TEAM-BERN",
          displayName: "Nora Keller (Bern)",
          badgeCode: "BAZG-BE-401",
          active: true,
          sourceVersion: 1
        }),
        headers: {}
      },
      {
        topic: "mdm.officers.v1",
        key: "OFF-BASEL-1",
        value: JSON.stringify({
          id: "OFF-BASEL-1",
          teamId: "TEAM-BASEL",
          displayName: "Lukas Steiner (Basel)",
          badgeCode: "BAZG-BS-209",
          active: true,
          sourceVersion: 1
        }),
        headers: {}
      },
      {
        topic: "mdm.tariffs.v1",
        key: "TAR-8471-2025",
        value: JSON.stringify({
          id: "TAR-8471-2025",
          tariffCode: "8471.30",
          description: "8471.30 — Industrielle Server & Recheneinheiten",
          dutyRatePct: 2.5,
          validFrom: "2025-01-01",
          validTo: "2026-01-01",
          sourceVersion: 1
        }),
        headers: {}
      },
      {
        topic: "mdm.tariffs.v1",
        key: "TAR-8471-2026",
        value: JSON.stringify({
          id: "TAR-8471-2026",
          tariffCode: "8471.30",
          description: "8471.30 — Industrielle Server & Recheneinheiten (2026+)",
          dutyRatePct: 3.8,
          validFrom: "2026-01-01",
          sourceVersion: 2
        }),
        headers: {}
      }
    ]);

    const stagedDoc = await blobStore.stageUpload({
      filename: "handelsrechnung-bern-001.pdf",
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode("%PDF-1.4\nTARIFF:8471.30\nVALUE:12400 CHF\n%%EOF"),
      uploadedBy: "lead-bern",
      initialScanStatus: "CLEAN"
    });

    await contextAdapter.runWithPrincipal(
      { subject: "lead-bern", roles: ["TEAM_LEAD"], claims: { teamId: "TEAM-BERN" } },
      async () => {
        await customsMachine.dispatch({
          bindingId: "customsApi.createDossier",
          payload: {
            title: "Praezisionsoptik Genf -> Bern",
            orgUnitId: "ORG-MITTE",
            teamId: "TEAM-BERN",
            officerId: "OFF-BERN-1",
            tariffCode: "8471.30",
            declaredDate: "2026-06-15",
            declaredValueChf: 12400,
            hazardClass: "NONE",
            confidentialInspectorNote: "Interne Revisionsnotiz: Stichprobe unauffaellig",
            declarations: [stagedDoc]
          }
        });
      }
    );
    return;
  }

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
    readonly backendSkeletons: readonly ApplicationSkeleton[];
    readonly studioInitialBundle: JsonObj;
    readonly initialRoutePath: string;
    readonly isGoldenMission: boolean;
    readonly personas?: readonly WorkbenchPersonaOption[];
    readonly messages?: Readonly<Record<string, string>>;
    readonly i18nCatalogs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
    readonly defaultLocale?: string;
    readonly httpAdapters: readonly GenericOpenApiHttpAdapter[];
    readonly outbox: TransactionalOutboxEffectAdapter;
    readonly sseHub: UsmSseLivePushHub;
    readonly sqlLogs: readonly string[];
    readonly distSrcRoot: string;
    readonly yamlBrowserRoot: string;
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
      res.end(
        buildHostHtml(
          ctx.frontendSkeleton.moduleId,
          ctx.isGoldenMission,
          ctx.personas,
          ctx.messages,
          ctx.i18nCatalogs,
          ctx.defaultLocale,
          Boolean(ctx.frontendSkeleton.adapterPlans.surfaces?.shell)
        )
      );
      return;
    }

    if (method === "GET" && url.pathname === "/studio") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildStudioHtml(ctx.initialRoutePath));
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
          backends: ctx.backendSkeletons.map((s) => generateMermaidDiagrams(s))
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

    if (method === "GET" && url.pathname.startsWith("/__usm/vendor/yaml/")) {
      const rel = normalize(url.pathname.slice("/__usm/vendor/yaml/".length)).replace(
        /^(\.\.(\/|\\|$))+/,
        ""
      );
      const targetFile = resolve(ctx.yamlBrowserRoot, rel);
      const allowedPrefix = (
        ctx.yamlBrowserRoot.endsWith(sep) ? ctx.yamlBrowserRoot : ctx.yamlBrowserRoot + sep
      ).toLowerCase();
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

    // Delegate OpenAPI REST & Document Claim-Check routes to GenericOpenApiHttpAdapter
    for (const adapter of ctx.httpAdapters) {
      if (adapter.canHandleRoute(method, url.pathname)) {
        await adapter.handleRequest(req, res);
        return;
      }
    }

    sendProblem(res, 404, "NOT_FOUND", `No route matched ${method} ${url.pathname}`);
  } catch (err) {
    sendProblem(res, 500, "INTERNAL_ERROR", err instanceof Error ? err.message : "Server error");
  }
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/'/g, "&#39;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildHostHtml(
  moduleId: string,
  isGoldenMission = false,
  personas?: readonly WorkbenchPersonaOption[],
  customMessages?: Readonly<Record<string, string>>,
  i18nCatalogs?: Readonly<Record<string, Readonly<Record<string, string>>>>,
  defaultLocale = "de",
  hasAppShell = false
): string {
  const personaOptions =
    personas && personas.length > 0
      ? personas
          .map((p) => {
            const val = `${p.subject}|${p.roles.join(",")}|${JSON.stringify(p.claims ?? {})}|${p.homeRoute ?? ""}`;
            return `<option value='${escapeHtmlAttr(val)}'>${escapeHtmlAttr(p.label)}</option>`;
          })
          .join("\n        ")
      : isGoldenMission
        ? [
            `<option value='lead-bern|TEAM_LEAD|{"teamId":"TEAM-BERN"}|'>Nora Keller — TEAM_LEAD (Zollteam Bern, RLS: TEAM-BERN)</option>`,
            `<option value='auditor-ch|AUDITOR|{}|'>Dr. Beat Wyss — AUDITOR (Revision CH, RLS-Bypass &amp; Eskalationsfreigabe)</option>`,
            `<option value='lead-basel|TEAM_LEAD|{"teamId":"TEAM-BASEL"}|'>Lukas Steiner — TEAM_LEAD (Zollteam Basel, RLS: TEAM-BASEL)</option>`
          ].join("\n        ")
        : [
            `<option value="clara-creator|ORDER_CREATOR,ORDER_APPROVER|{}|">Clara &amp; Martin (Creator + Approver)</option>`,
            `<option value="clara-creator|ORDER_CREATOR|{}|">Nur ORDER_CREATOR (Storno gesperrt)</option>`,
            `<option value="martin-approver|ORDER_APPROVER|{}|">Nur ORDER_APPROVER (Storno aktiv)</option>`
          ].join("\n        ");

  const mergedMessages = customMessages
    ? { ...DEFAULT_DE_MESSAGES, ...customMessages }
    : DEFAULT_DE_MESSAGES;

  const locales = i18nCatalogs ? Object.keys(i18nCatalogs) : [];
  const localeSwitcherHtml =
    locales.length > 1
      ? `${hasAppShell ? "" : '<label for="locale-select">Sprache:</label>'}
      <select id="locale-select" aria-label="Sprache">
        ${locales
          .map(
            (loc) =>
              `<option value="${escapeHtmlAttr(loc)}"${loc === defaultLocale ? " selected" : ""}>${escapeHtmlAttr(loc.toUpperCase())}</option>`
          )
          .join("\n        ")}
      </select>`
      : "";

  const topChromeHtml = hasAppShell
    ? `<div id="usm-shell-controls" class="usm-shell-ctx">
      ${localeSwitcherHtml}
      <select id="persona-select" aria-label="Angemeldete Person">
        ${personaOptions}
      </select>
      <span id="persona-avatar" class="usm-shell-avatar" aria-hidden="true">U</span>
      <button id="toggle-inspector" type="button" title="SQL &amp; Outbox Inspector">SQL</button>
      <a href="/studio" class="usm-shell-studio-link" title="Live YAML Studio">Studio</a>
    </div>`
    : `<div class="usm-devbar">
    <div>
      <strong>Portloom USM Runtime</strong> · Modul: <code>${moduleId}</code>
      <span style="color:#94a3b8;margin-left:8px">(100 % deklarativ aus YAML + OpenAPI + JSONLogic)</span>
    </div>
    <div style="display:flex;gap:10px;align-items:center">
      ${localeSwitcherHtml}
      <label for="persona-select">Rolle &amp; RLS (HATEOAS-light <code>_actions</code>):</label>
      <select id="persona-select">
        ${personaOptions}
      </select>
      <button id="toggle-inspector" type="button">SQL &amp; Outbox Inspector</button>
      <a href="/studio" style="color:#38bdf8;text-decoration:none;font-weight:600"> Serverless Live-Studio →</a>
    </div>
  </div>`;

  return `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Portloom USM · ${moduleId}</title>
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
.usm-shell-ctx {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
}
.usm-shell-ctx select, .usm-shell-ctx button, .usm-shell-studio-link {
  background: rgba(250, 250, 249, 0.1);
  color: #fafaf9;
  border: 1px solid rgba(250, 250, 249, 0.22);
  border-radius: 6px;
  height: 30px;
  padding: 0 8px;
  font-size: 0.78rem;
  font-family: inherit;
  cursor: pointer;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
}
.usm-shell-ctx select option {
  background: #1c1917;
  color: #fafaf9;
}
.usm-shell-ctx select#persona-select {
  max-width: 135px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.usm-shell-avatar {
  width: 34px;
  height: 34px;
  border-radius: 999px;
  background: #fafaf9;
  color: #1c1917;
  font-size: 0.8rem;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.usm-inspector {
  max-width: 1536px;
  margin: 0 auto 24px;
  padding: 0 24px;
}
.usm-inspector pre {
  background: #1c1917;
  color: #e7e5e4;
  padding: 14px;
  border-radius: 8px;
  font-size: 0.78rem;
  overflow-x: auto;
}
  </style>
</head>
<body>
  ${topChromeHtml}

  <div id="usm-app"></div>

  <div id="inspector-panel" class="usm-inspector" hidden>
    <pre id="inspector-json">Lade Inspector…</pre>
  </div>

  <script type="module">
    import { bootBrowserFrontendApp } from "/__usm/js/adapters/frontend/browser-client.js";
    import { stringify as stringifyYaml } from "/__usm/vendor/yaml/index.js";

    const MESSAGES = ${JSON.stringify(mergedMessages)};
    const I18N_CATALOGS = ${JSON.stringify(i18nCatalogs ?? null)};
    const DEFAULT_LOCALE = ${JSON.stringify(defaultLocale)};
    const HAS_APP_SHELL = ${JSON.stringify(hasAppShell)};
    const localeSelect = document.getElementById("locale-select");
    const personaSelect = document.getElementById("persona-select");
    const personaAvatar = document.getElementById("persona-avatar");
    const shellControls = document.getElementById("usm-shell-controls");
    const inspectorPanel = document.getElementById("inspector-panel");
    const inspectorPre = document.getElementById("inspector-json");

    function updateAvatar() {
      if (!personaAvatar || !personaSelect) return;
      const txt = personaSelect.options[personaSelect.selectedIndex]?.text || "";
      const namePart = txt.split("—")[0]?.trim() || "U";
      const initials = namePart.split(/\\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() || "").join("");
      personaAvatar.textContent = initials || "U";
    }

    function parseSelectedPrincipal() {
      const [subject, rolesStr, claimsJson, homeRoute] = personaSelect.value.split("|");
      const roles = rolesStr ? rolesStr.split(",").filter(Boolean) : [];
      let claims = {};
      try { claims = claimsJson ? JSON.parse(claimsJson) : {}; } catch {}
      return { subject, roles, claims, rawRoles: rolesStr || "", rawClaims: claimsJson || "", homeRoute: homeRoute || "" };
    }

    function getPersonaHeaders() {
      const p = parseSelectedPrincipal();
      return {
        "x-usm-subject": p.subject,
        "x-usm-roles": p.rawRoles,
        ...(p.rawClaims ? { "x-usm-claims": p.rawClaims } : {})
      };
    }

    updateAvatar();
    const initialP = parseSelectedPrincipal();
    const app = await bootBrowserFrontendApp({
      mountElement: document.getElementById("usm-app"),
      initialPrincipal: { subject: initialP.subject, roles: initialP.roles, claims: initialP.claims },
      ...(initialP.homeRoute && !window.location.hash ? { initialRoute: initialP.homeRoute } : {}),
      getHeaders: getPersonaHeaders,
      locale: localeSelect ? localeSelect.value : DEFAULT_LOCALE,
      ...(I18N_CATALOGS ? { i18nCatalogs: I18N_CATALOGS } : {}),
      ...(HAS_APP_SHELL && shellControls ? { shellHeaderControls: shellControls } : {}),
      messages: MESSAGES
    });

    if (localeSelect) {
      document.documentElement.lang = localeSelect.value;
      localeSelect.addEventListener("change", () => {
        document.documentElement.lang = localeSelect.value;
        app.setLocale(localeSelect.value);
      });
    }

    async function refreshInspector() {
      if (inspectorPanel.hidden) return;
      const r = await fetch("/__usm/inspector.json");
      const data = await r.json();
      inspectorPre.textContent = stringifyYaml(
        { uiState: app.store.getSnapshot().state, ...data },
        { indent: 2, lineWidth: 110 }
      );
    }

    app.store.subscribe(() => { refreshInspector(); });
    personaSelect.addEventListener("change", async () => {
      updateAvatar();
      const nextP = parseSelectedPrincipal();
      app.setPrincipal({ subject: nextP.subject, roles: nextP.roles, claims: nextP.claims });
      if (nextP.homeRoute) {
        await app.router.navigate(nextP.homeRoute);
      } else {
        await app.reloadCurrentRoute();
      }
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

function buildStudioHtml(initialRoutePath = "/orders"): string {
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
.studio-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.studio-tab {
  background: #1e293b;
  color: #cbd5e1;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}
.studio-tab.active {
  background: #0284c7;
  color: #f8fafc;
  border-color: #38bdf8;
}
  </style>
</head>
<body>
  <div class="usm-devbar" style="background:#0f172a;color:#f8fafc;padding:10px 20px;display:flex;justify-content:space-between;align-items:center">
    <div><strong>Portloom USM Serverless Live-Studio</strong> · 100 % YAML In-Browser Linker + Loopback Backend + 12-Slot UI + MCP</div>
    <a href="/" style="color:#38bdf8;text-decoration:none;font-weight:600">← Zur SQLite/HTTP Workbench</a>
  </div>
  <div class="studio-grid">
    <div class="studio-editor-pane">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <strong>Live USM YAML-Editor (Frontend · Backend · Rules · OpenAPI)</strong>
        <button id="recompile-btn" class="usm-btn usm-btn-primary" type="button">YAML kompilieren &amp; Beweisen</button>
      </div>
      <div id="studio-tabs" class="studio-tabs"></div>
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
    import { parse as parseYaml, stringify as stringifyYaml } from "/__usm/vendor/yaml/index.js";

    const editor = document.getElementById("bundle-editor");
    const tabsEl = document.getElementById("studio-tabs");
    const statusEl = document.getElementById("compile-status");
    const mermaidOut = document.getElementById("mermaid-out");
    const mountEl = document.getElementById("studio-mount");

    const bundleState = await (await fetch("/__usm/studio-bundle.json")).json();

    const sections = [
      {
        id: "frontend",
        label: "Frontend (.yaml)",
        read: () => bundleState.frontendModule,
        write: (val) => { bundleState.frontendModule = val; }
      },
      ...bundleState.backendModules.map((bm, idx) => ({
        id: "backend-" + idx,
        label: "Backend: " + (bm.module ?? idx) + " (.yaml)",
        read: () => bundleState.backendModules[idx],
        write: (val) => { bundleState.backendModules[idx] = val; }
      })),
      ...Object.keys(bundleState.ruleLibraries ?? {}).map((alias) => ({
        id: "rules-" + alias,
        label: "Rules: " + alias + " (.yaml)",
        read: () => bundleState.ruleLibraries[alias],
        write: (val) => { bundleState.ruleLibraries[alias] = val; }
      })),
      ...Object.keys(bundleState.contracts ?? {}).map((alias) => ({
        id: "openapi-" + alias,
        label: "OpenAPI: " + alias + " (.yaml)",
        read: () => bundleState.contracts[alias],
        write: (val) => { bundleState.contracts[alias] = val; }
      })),
      {
        id: "all",
        label: "Gesamt-Bundle (.yaml)",
        read: () => bundleState,
        write: (val) => {
          if (val && typeof val === "object") {
            if (val.frontendModule) bundleState.frontendModule = val.frontendModule;
            if (Array.isArray(val.backendModules)) bundleState.backendModules = val.backendModules;
            if (val.ruleLibraries) bundleState.ruleLibraries = val.ruleLibraries;
            if (val.contracts) bundleState.contracts = val.contracts;
          }
        }
      }
    ];

    let activeSection = sections[0];

    function renderTabs() {
      tabsEl.innerHTML = "";
      for (const sec of sections) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "studio-tab" + (sec.id === activeSection.id ? " active" : "");
        btn.textContent = sec.label;
        btn.addEventListener("click", () => {
          try {
            activeSection.write(parseYaml(editor.value));
          } catch (err) {
            statusEl.className = "studio-status err";
            statusEl.textContent = "YAML-Syntaxfehler im aktuellen Tab: " + (err instanceof Error ? err.message : String(err));
            return;
          }
          activeSection = sec;
          editor.value = stringifyYaml(activeSection.read(), { indent: 2, lineWidth: 105 });
          renderTabs();
        });
        tabsEl.appendChild(btn);
      }
    }

    renderTabs();
    editor.value = stringifyYaml(activeSection.read(), { indent: 2, lineWidth: 105 });

    let activeRuntime = null;
    let unmountDom = null;

    async function bootFromEditor() {
      const t0 = performance.now();
      try {
        activeSection.write(parseYaml(editor.value));
        const rt = createServerlessStudioRuntime(bundleState);
        unmountDom?.();
        activeRuntime?.dispose();
        activeRuntime = rt;

        const domAdapter = new WebDomDesignSystemAdapter({
          machine: rt.frontendMachine,
          store: rt.frontendStore,
          projector: rt.projector,
          effects: rt.frontendEffects
        });
        unmountDom = domAdapter.mount(mountEl);
        await rt.router.navigate(${JSON.stringify(initialRoutePath)});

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
  const useMission = process.argv.includes("--mission");
  const portArgIdx = process.argv.indexOf("--port");
  const port = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : 4321;
  const missionDir = resolve(examplesDir, "golden-mission");

  startUsmWorkbenchServer({
    backendFiles: useMission
      ? [resolve(missionDir, "customs-mission.backend.yaml")]
      : [
          resolve(examplesDir, "customer.backend.yaml"),
          resolve(examplesDir, "order.backend.yaml")
        ],
    frontendFile: useMission
      ? resolve(missionDir, "customs-cockpit.frontend.yaml")
      : resolve(examplesDir, "order-cockpit.frontend.yaml"),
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
