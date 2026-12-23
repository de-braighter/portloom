import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Kafka, logLevel } from "kafkajs";
import pg from "pg";
import { parse as parseYaml } from "yaml";
import {
  BackendDocumentEffectAdapter,
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  GenericPostgresJsonbStoreAdapter,
  KafkaJsTransportBridgeAdapter,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  PostgresBackendLifecycleEffectAdapter,
  PostgresIdempotencyStore,
  PostgresOperationalLedger,
  PostgresTransactionalOutboxAdapter,
  PostgresUnitOfWorkAdapter,
  S3CompatibleBlobClaimCheckAdapter,
  SkeletonMachine,
  USM_WEB_DESIGN_SYSTEM_CSS,
  UsmEventAndTimerOrchestrator,
  UsmObservabilityHub,
  UsmProductionHost,
  UsmSseLivePushHub,
  compileFromFile,
  generateMermaidDiagrams,
  generatePostgresDdl
} from "../dist/src/index.js";

const { Pool } = pg;

const __dirname = dirname(fileURLToPath(import.meta.url));
const USM_ROOT = resolve(__dirname, "..");
const DIST_SRC_ROOT = resolve(USM_ROOT, "dist/src");
const YAML_BROWSER_ROOT = resolve(USM_ROOT, "node_modules/yaml/browser");
const MISSION_DIR = resolve(
  USM_ROOT,
  "../docs/usm-architecture/examples/golden-mission"
);

const PORT = Number(process.env.PORT ?? "4321");
const INTERNAL_BACKEND_PORT = Number(process.env.INTERNAL_BACKEND_PORT ?? "8080");
const PG_URL =
  process.env.DATABASE_URL ??
  "postgresql://usm:usm_launchpad_2026@postgres:5432/usm_mission";
const KAFKA_BROKERS = (process.env.KAFKA_BROKERS ?? "redpanda:9092")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://s3:5000";
const S3_REGION = process.env.S3_REGION ?? "eu-central-1";
const S3_BUCKET = process.env.S3_BUCKET ?? "portloom-customs-vault";
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY ?? "AKIAUSMLAUNCHPAD2026";
const S3_SECRET_KEY = process.env.S3_SECRET_KEY ?? "usm_launchpad_s3_secret_key_2026_rocket";
const S3_SIGNING_SECRET =
  process.env.S3_SIGNING_SECRET ?? "usm-docker-launchpad-hmac-signing-secret-2026";
const S3_OBJECT_LOCK_MODE =
  process.env.S3_OBJECT_LOCK_MODE === "COMPLIANCE" ||
  process.env.S3_OBJECT_LOCK_MODE === "GOVERNANCE"
    ? process.env.S3_OBJECT_LOCK_MODE
    : "GOVERNANCE";

const UI_MESSAGES_DE = {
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
  "customs.dossier.created":
    "Zolldossier in PostgreSQL 17 angelegt & PDF in MinIO S3 registriert (AV-Scan über Kafka läuft…).",
  "customs.dossier.cleared":
    "Zollfreigabe erteilt — PDF-1.4 in MinIO S3 generiert, WORM-gesperrt & Outbox->Kafka publiziert!",
  "customs.dossier.rejected": "Zolldossier abgelehnt.",
  createDossierWizard: "Neues Zolldossier erfassen (Kafka-Stammdaten-Kaskade & MinIO S3 Upload)",
  rejectDossierModal: "Zolldossier ablehnen"
};

const REQUIRED_KAFKA_TOPICS = [
  "mdm.orgunits.v1",
  "mdm.teams.v1",
  "mdm.officers.v1",
  "mdm.tariffs.v1",
  "dms.scan-results.v1",
  "customs.dossiers.cleared.v1"
];

async function ensureS3ObjectLockBucket({
  endpoint,
  region,
  bucket,
  accessKeyId,
  secretAccessKey
}) {
  const url = new URL(`${endpoint.replace(/\/+$/, "")}/${bucket}`);
  const iso = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const amzDate = iso;
  const dateStamp = iso.slice(0, 8);
  const bodyXml =
    region === "us-east-1"
      ? ""
      : `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${region}</LocationConstraint></CreateBucketConfiguration>`;
  const payloadHash = createHash("sha256").update(bodyXml, "utf8").digest("hex");
  const canonicalHeaders =
    `host:${url.host}\n` +
    `x-amz-bucket-object-lock-enabled:true\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-bucket-object-lock-enabled;x-amz-content-sha256;x-amz-date";
  const canonicalReq = [
    "PUT",
    url.pathname,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalReq, "utf8").digest("hex")
  ].join("\n");
  const hmac = (k, d) => createHmac("sha256", k).update(d, "utf8").digest();
  const sigKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), "s3"), "aws4_request");
  const signature = createHmac("sha256", sigKey).update(stringToSign, "utf8").digest("hex");

  const res = await fetch(url.toString(), {
    method: "PUT",
    headers: {
      "x-amz-bucket-object-lock-enabled": "true",
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...(bodyXml ? { "content-type": "application/xml" } : {}),
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    },
    ...(bodyXml ? { body: bodyXml } : {})
  });
  if (!res.ok && res.status !== 409) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Failed to initialize S3 bucket '${bucket}' (HTTP ${res.status}): ${txt}`);
  }
}

async function ensureTopicsAndSeedMasterData(kafka, kafkaBridge) {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = REQUIRED_KAFKA_TOPICS.filter((t) => !existing.has(t));
    if (missing.length > 0) {
      await admin.createTopics({
        waitForLeaders: true,
        topics: missing.map((topic) => ({
          topic,
          numPartitions: 2,
          replicationFactor: 1
        }))
      });
    }

    // Check if master-data topics are empty; if so, publish initial Swiss Customs hierarchy BEFORE consumer boot!
    const orgOffsets = await admin.fetchTopicOffsets("mdm.orgunits.v1");
    const totalOrgRecords = orgOffsets.reduce((acc, p) => acc + Number(p.high ?? p.offset ?? 0), 0);
    if (totalOrgRecords === 0) {
      console.log("[launchpad] Seeding Swiss Customs master-data hierarchy onto Kafka topics...");
      await kafkaBridge.sendBatch([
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
          topic: "mdm.orgunits.v1",
          key: "ORG-NORD",
          value: JSON.stringify({
            id: "ORG-NORD",
            name: "Zollkreis Nordwest",
            parentOrgId: "ORG-CH",
            regionCode: "CH-NW",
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
            orgUnitId: "ORG-NORD",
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
            description: "8471.30 — Industrielle Server & Recheneinheiten (2025)",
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
    }
  } finally {
    await admin.disconnect();
  }
}

function buildStudioBundle(backendFile, frontendFile) {
  const feAbs = resolve(frontendFile);
  const feDir = dirname(feAbs);
  const frontendModule = parseYaml(readFileSync(feAbs, "utf8"));
  const backendModule = parseYaml(readFileSync(resolve(backendFile), "utf8"));
  const contracts = {};
  const ruleLibraries = {};

  for (const mod of [frontendModule, backendModule]) {
    for (const [alias, cVal] of Object.entries(mod.contracts ?? {})) {
      if (!contracts[alias]) {
        contracts[alias] = parseYaml(readFileSync(resolve(feDir, String(cVal.openapi)), "utf8"));
      }
    }
    for (const [alias, lVal] of Object.entries(mod.ruleLibraries ?? {})) {
      if (!ruleLibraries[alias]) {
        ruleLibraries[alias] = parseYaml(readFileSync(resolve(feDir, String(lVal.source)), "utf8"));
      }
    }
  }
  return {
    contracts,
    ruleLibraries,
    backendModules: [backendModule],
    frontendModule
  };
}

function buildLaunchpadHostHtml(moduleId) {
  return `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Portloom USM v1.0 Docker Launchpad — ${moduleId}</title>
  <style>
${USM_WEB_DESIGN_SYSTEM_CSS}
.usm-devbar {
  background: #0f172a;
  color: #f8fafc;
  padding: 10px 24px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 0.84rem;
}
.usm-badge-stack {
  display: inline-flex;
  gap: 6px;
  margin-left: 10px;
}
.usm-chip {
  background: #064e3b;
  color: #a7f3d0;
  border: 1px solid #059669;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 0.74rem;
  font-weight: 600;
}
.usm-devbar select, .usm-devbar button {
  background: #1e293b;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 5px;
  padding: 5px 10px;
  font-size: 0.82rem;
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
      <strong>Portloom USM v1.0 Docker Launchpad</strong> · <code>${moduleId}</code>
      <span class="usm-badge-stack">
        <span class="usm-chip">PostgreSQL 17 JSONB</span>
        <span class="usm-chip">Redpanda / Kafka</span>
        <span class="usm-chip">AWS S3 (Moto) + Object Lock</span>
      </span>
    </div>
    <div style="display:flex;gap:10px;align-items:center">
      <label for="persona-select">Rolle &amp; SQL-RLS:</label>
      <select id="persona-select">
        <option value='lead-bern|TEAM_LEAD|{"teamId":"TEAM-BERN"}'>Nora Keller — TEAM_LEAD (Zollteam Bern, RLS: TEAM-BERN)</option>
        <option value='auditor-ch|AUDITOR|{}'>Dr. Beat Wyss — AUDITOR (Revision CH, RLS-Bypass &amp; 4-Augen-Freigabe)</option>
        <option value='lead-basel|TEAM_LEAD|{"teamId":"TEAM-BASEL"}'>Lukas Steiner — TEAM_LEAD (Zollteam Basel, RLS: TEAM-BASEL)</option>
      </select>
      <button id="toggle-inspector" type="button">Postgres / Kafka / S3 Inspector</button>
      <a href="/studio" style="color:#38bdf8;text-decoration:none;font-weight:600">Serverless Studio →</a>
    </div>
  </div>

  <div id="usm-app"></div>

  <div id="inspector-panel" class="usm-inspector" hidden>
    <pre id="inspector-json">Lade Live-Infrastruktur-Status…</pre>
  </div>

  <script type="module">
    import { bootBrowserFrontendApp } from "/__usm/js/adapters/frontend/browser-client.js";
    import { stringify as stringifyYaml } from "/__usm/vendor/yaml/index.js";

    const MESSAGES = ${JSON.stringify(UI_MESSAGES_DE)};
    const personaSelect = document.getElementById("persona-select");
    const inspectorPanel = document.getElementById("inspector-panel");
    const inspectorPre = document.getElementById("inspector-json");

    function getPersonaHeaders() {
      const [subject, roles, claimsJson] = personaSelect.value.split("|");
      return {
        "x-usm-subject": subject,
        "x-usm-roles": roles,
        ...(claimsJson ? { "x-usm-claims": claimsJson } : {})
      };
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
      inspectorPre.textContent = stringifyYaml(
        { uiState: app.store.getSnapshot().state, ...data },
        { indent: 2, lineWidth: 110 }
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

function buildStudioHtml(initialRoutePath) {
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
  <div style="background:#0f172a;color:#f8fafc;padding:10px 20px;display:flex;justify-content:space-between;align-items:center">
    <div><strong>Portloom USM Serverless Live-Studio</strong> · 100 % YAML In-Browser Linker + Web-Crypto Vault + Loopback</div>
    <a href="/" style="color:#38bdf8;text-decoration:none;font-weight:600">← Zurück zum Live Docker Stack</a>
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
        <summary style="cursor:pointer;font-size:0.83rem;font-weight:600">Generierte Mermaid-Diagramme</summary>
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
        const rt = createServerlessStudioRuntime({
          ...bundleState,
          initialPrincipal: {
            subject: "lead-bern",
            roles: ["TEAM_LEAD", "AUDITOR"],
            claims: { teamId: "TEAM-BERN" }
          }
        });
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
        statusEl.textContent = "PASS: Alle Compiler-Garantien bewiesen & In-Browser Runtime aktiv (" + ms + " ms)";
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

async function main() {
  const backendFile = resolve(MISSION_DIR, "customs-mission.backend.yaml");
  const frontendFile = resolve(MISSION_DIR, "customs-cockpit.frontend.yaml");

  console.log("[launchpad] Compiling USM v1.0 Golden Reference Mission skeletons...");
  const backendSkeleton = compileFromFile(backendFile);
  const frontendSkeleton = compileFromFile(frontendFile);
  const studioBundle = buildStudioBundle(backendFile, frontendFile);
  const initialRoutePath =
    frontendSkeleton.adapterPlans.urlRoutes?.[0]?.pathTemplate ?? "/dossiers";

  console.log(`[launchpad] Connecting to PostgreSQL 17 (${PG_URL.replace(/:[^:@/]+@/, ":***@")})...`);
  const pool = new Pool({ connectionString: PG_URL, max: 12 });
  for (const ddl of generatePostgresDdl(backendSkeleton)) {
    await pool.query(ddl);
  }

  const uow = new PostgresUnitOfWorkAdapter(pool);
  const store = new GenericPostgresJsonbStoreAdapter(uow, backendSkeleton);
  await store.verifyDatabaseSchema();
  console.log("[launchpad] PostgreSQL 17 JSONB schema & indexes verified via information_schema!");

  const outboxAdapter = new PostgresTransactionalOutboxAdapter(uow);
  const ledger = new PostgresOperationalLedger(pool);
  const idempotencyStore = new PostgresIdempotencyStore(pool);

  console.log(`[launchpad] Wiring Zero-Dependency S3 SigV4 WORM Vault -> ${S3_ENDPOINT}/${S3_BUCKET}...`);
  await ensureS3ObjectLockBucket({
    endpoint: S3_ENDPOINT,
    region: S3_REGION,
    bucket: S3_BUCKET,
    accessKeyId: S3_ACCESS_KEY,
    secretAccessKey: S3_SECRET_KEY
  });
  const s3Vault = new S3CompatibleBlobClaimCheckAdapter({
    endpoint: S3_ENDPOINT,
    region: S3_REGION,
    bucket: S3_BUCKET,
    accessKeyId: S3_ACCESS_KEY,
    secretAccessKey: S3_SECRET_KEY,
    signingSecret: S3_SIGNING_SECRET,
    objectLockMode: S3_OBJECT_LOCK_MODE,
    objectLockRetentionDays: 1
  });

  const docEffects = new BackendDocumentEffectAdapter(backendSkeleton, s3Vault);
  const lifecycleEffects = new PostgresBackendLifecycleEffectAdapter(
    uow,
    outboxAdapter,
    undefined,
    "public",
    docEffects
  );
  const contextAdapter = new NodeBackendContextAdapter({
    subject: "lead-bern",
    roles: ["TEAM_LEAD"],
    claims: { teamId: "TEAM-BERN" }
  });

  const observability = new UsmObservabilityHub();
  const pgReadinessProbe = async () => {
    await pool.query("SELECT 1");
    return {
      name: "postgresql-17",
      ready: true,
      detail: "PostgreSQL 17 connection pool healthy"
    };
  };

  const sseHub = new UsmSseLivePushHub();
  const machine = new SkeletonMachine(backendSkeleton, {
    store,
    uow,
    effects: lifecycleEffects,
    context: contextAdapter,
    extensions: new MapExtensionAdapter()
  });

  console.log(`[launchpad] Connecting KafkaJS Bridge -> ${KAFKA_BROKERS.join(", ")}...`);
  const kafka = new Kafka({
    clientId: "usm-golden-mission",
    brokers: KAFKA_BROKERS,
    logLevel: logLevel.WARN
  });
  const kafkaBridge = new KafkaJsTransportBridgeAdapter(kafka);
  await ensureTopicsAndSeedMasterData(kafka, kafkaBridge);

  const kafkaProducer = new GenericOpenApiKafkaOutboxProducerAdapter(
    ledger,
    backendSkeleton,
    kafkaBridge,
    { observability }
  );
  const kafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(
    machine,
    ledger,
    contextAdapter,
    {
      dltProducer: kafkaBridge,
      observability,
      sseHub
    }
  );
  const orchestrator = new UsmEventAndTimerOrchestrator(
    ledger,
    new Map([[backendSkeleton.moduleId, machine]]),
    contextAdapter,
    { sseHub }
  );

  // Asynchronous Malware / OCR Scanner Daemon:
  // Watches AWAITING_SCAN dossiers in Postgres, reads raw PDF bytes from MinIO S3,
  // updates MinIO sidecar metadata (CLEAN or QUARANTINED on EICAR), and publishes
  // DocumentScanResultMessage onto real Kafka ('dms.scan-results.v1')!
  const inFlightScans = new Set();
  const scanPendingDeclarations = async () => {
    try {
      const pendingRows = await pool.query(
        `SELECT "id", "declarations" FROM "public"."customs_dossiers" WHERE "status" = 'AWAITING_SCAN' LIMIT 20`
      );
      for (const row of pendingRows.rows) {
        const dossierId = String(row.id);
        const declarations = Array.isArray(row.declarations) ? row.declarations : [];
        for (const docRef of declarations) {
          const blobId = String(docRef?.blobId ?? "");
          if (!blobId || docRef?.scanStatus !== "PENDING_SCAN") continue;
          const scanKey = `${dossierId}::${blobId}`;
          if (inFlightScans.has(scanKey)) continue;
          inFlightScans.add(scanKey);

          try {
            const raw = await s3Vault.readVerifiedBytes(blobId, { allowPendingScan: true });
            const sample = Buffer.from(raw.bytes.slice(0, 1024)).toString("utf8");
            const isInfected = sample.includes("EICAR-STANDARD-ANTIVIRUS-TEST");
            const nextStatus = isInfected ? "QUARANTINED" : "CLEAN";
            const extractedMeta = isInfected
              ? { threat: "EICAR-Test-Signature" }
              : {
                  scanner: "clamav-ocr-worker-v1",
                  bytesVerified: raw.bytes.byteLength,
                  sha256Prefix: raw.metadata.sha256.slice(0, 16)
                };

            await s3Vault.updateScanStatus(blobId, {
              scanStatus: nextStatus,
              extractedMeta
            });

            await kafkaBridge.sendBatch([
              {
                topic: "dms.scan-results.v1",
                key: dossierId,
                value: JSON.stringify({
                  dossierId,
                  blobId,
                  scanStatus: nextStatus,
                  extractedMeta
                }),
                headers: {}
              }
            ]);
          } finally {
            setTimeout(() => inFlightScans.delete(scanKey), 3000).unref?.();
          }
        }
      }
    } catch (err) {
      console.error("[av-scanner] tick error:", err instanceof Error ? err.message : err);
    }
  };

  const productionHost = new UsmProductionHost({
    machine,
    contextAdapter,
    securityMode: "explicit-insecure-local-dev",
    observability,
    readinessProbes: [pgReadinessProbe],
    blobStore: s3Vault,
    idempotencyStore,
    sseHub,
    orchestrator,
    kafkaProducer,
    kafkaConsumer: {
      adapter: kafkaConsumer,
      transport: kafkaBridge
    },
    backgroundWorkerIntervalMs: 400,
    onCloseResources: async () => {
      await kafkaBridge.close();
      await pool.end();
    }
  });
  productionHost.installSignalHandlers(10_000);

  await productionHost.start(INTERNAL_BACKEND_PORT, "127.0.0.1");
  const avTimer = setInterval(() => {
    void scanPendingDeclarations();
  }, 450);
  avTimer.unref?.();

  // Wait up to 10s for Kafka master-data replicas to reach high-watermark before seeding initial demo dossier
  const deadline = Date.now() + 10_000;
  while (!kafkaConsumer.getReplicaReadinessStatus().ready && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  const existingDossiers = await pool.query(`SELECT COUNT(*)::int AS cnt FROM "public"."customs_dossiers"`);
  if ((existingDossiers.rows[0]?.cnt ?? 0) === 0 && kafkaConsumer.getReplicaReadinessStatus().ready) {
    console.log("[launchpad] Seeding initial Customs Dossier + PDF into MinIO S3 & PostgreSQL 17...");
    const seededPdf = await s3Vault.stageUpload({
      filename: "handelsrechnung-genf-bern-001.pdf",
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode(
        "%PDF-1.4\nZOLLSENDUNG GENF -> BERN\nTARIFF: 8471.30\nVALUE: 14800 CHF\n%%EOF"
      ),
      uploadedBy: "lead-bern",
      initialScanStatus: "PENDING_SCAN"
    });
    await contextAdapter.runWithPrincipal(
      { subject: "lead-bern", roles: ["TEAM_LEAD"], claims: { teamId: "TEAM-BERN" } },
      async () => {
        await machine.dispatch({
          bindingId: "customsApi.createDossier",
          payload: {
            title: "Hochleistungs-Rechenknoten Genf -> Bern",
            orgUnitId: "ORG-MITTE",
            teamId: "TEAM-BERN",
            officerId: "OFF-BERN-1",
            tariffCode: "8471.30",
            declaredDate: "2026-06-15",
            declaredValueChf: 14800,
            hazardClass: "NONE",
            confidentialInspectorNote: "Stichprobe Serie CH-2026 unauffaellig",
            declarations: [seededPdf]
          }
        });
      }
    );
    await scanPendingDeclarations();
  }

  // Unified Edge HTTP Server (0.0.0.0:4321) serving Browser UI + Studio + Inspector + Production Backend Routes
  const edgeServer = createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", "http://localhost");

      if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildLaunchpadHostHtml(frontendSkeleton.moduleId));
        return;
      }

      if (method === "GET" && url.pathname === "/studio") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildStudioHtml(initialRoutePath));
        return;
      }

      if (method === "GET" && url.pathname === "/__usm/studio-bundle.json") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(studioBundle));
        return;
      }

      if (method === "GET" && url.pathname === "/__usm/skeleton.json") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(frontendSkeleton));
        return;
      }

      if (method === "GET" && url.pathname === "/__usm/diagrams.json") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            frontend: generateMermaidDiagrams(frontendSkeleton),
            backends: [generateMermaidDiagrams(backendSkeleton)]
          })
        );
        return;
      }

      if (method === "GET" && url.pathname === "/__usm/inspector.json") {
        const [counts, outboxRows, auditRows] = await Promise.all([
          pool.query(`
            SELECT
              (SELECT COUNT(*)::int FROM "public"."ref_org_units") AS org_units,
              (SELECT COUNT(*)::int FROM "public"."ref_teams") AS teams,
              (SELECT COUNT(*)::int FROM "public"."ref_officers") AS officers,
              (SELECT COUNT(*)::int FROM "public"."ref_tariffs") AS tariffs,
              (SELECT COUNT(*)::int FROM "public"."customs_dossiers") AS dossiers
          `),
          pool.query(`
            SELECT "id", "event_name", "aggregate_id", "aggregate_version", "created_at", "published_at"
            FROM "public"."usm_outbox"
            ORDER BY "created_at" DESC
            LIMIT 8
          `),
          pool.query(`
            SELECT "aggregate_id", "version", "intent", "state", "principal_subject", "timestamp", "decision_trace"
            FROM "public"."usm_audit_log"
            ORDER BY "timestamp" DESC
            LIMIT 8
          `)
        ]);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            infrastructure: {
              database: "PostgreSQL 17 JSONB",
              broker: `Redpanda/Kafka (${KAFKA_BROKERS.join(",")})`,
              blobVault: `MinIO S3 (${S3_BUCKET}, ObjectLock=${S3_OBJECT_LOCK_MODE})`,
              replicaReadiness: kafkaConsumer.getReplicaReadinessStatus()
            },
            postgresTableCounts: counts.rows[0],
            outbox: outboxRows.rows,
            recentAuditLog: auditRows.rows,
            recentSql: store.executedSqlLog.slice(-6).map((e) => e.sql)
          })
        );
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/__usm/vendor/yaml/")) {
        const rel = normalize(url.pathname.slice("/__usm/vendor/yaml/".length)).replace(
          /^(\.\.(\/|\\|$))+/,
          ""
        );
        const targetFile = resolve(YAML_BROWSER_ROOT, rel);
        const allowedPrefix = (
          YAML_BROWSER_ROOT.endsWith(sep) ? YAML_BROWSER_ROOT : YAML_BROWSER_ROOT + sep
        ).toLowerCase();
        if (
          !targetFile.toLowerCase().startsWith(allowedPrefix) ||
          extname(targetFile) !== ".js"
        ) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end(readFileSync(targetFile, "utf8"));
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/__usm/js/")) {
        const rel = normalize(url.pathname.slice("/__usm/js/".length)).replace(
          /^(\.\.(\/|\\|$))+/,
          ""
        );
        const targetFile = resolve(DIST_SRC_ROOT, rel);
        const allowedPrefix = (
          DIST_SRC_ROOT.endsWith(sep) ? DIST_SRC_ROOT : DIST_SRC_ROOT + sep
        ).toLowerCase();
        if (
          !targetFile.toLowerCase().startsWith(allowedPrefix) ||
          extname(targetFile) !== ".js"
        ) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end(readFileSync(targetFile, "utf8"));
        return;
      }

      // Delegate /healthz, /readyz, /metrics, /__usm/events, and all /api/* OpenAPI & Document routes to UsmProductionHost!
      await productionHost.httpAdapter.handleRequest(req, res);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/problem+json; charset=utf-8" });
      res.end(
        JSON.stringify({
          title: "INTERNAL_ERROR",
          status: 500,
          detail: err instanceof Error ? err.message : String(err)
        })
      );
    }
  });

  await new Promise((resP, rejP) => {
    edgeServer.once("error", rejP);
    edgeServer.listen(PORT, "0.0.0.0", () => resP());
  });

  console.log(
    `[launchpad] GO FOR LAUNCH! USM v1.0 Golden Reference Mission live at http://127.0.0.1:${PORT}`
  );
}

main().catch((err) => {
  console.error("[launchpad] Fatal boot error:", err);
  process.exit(1);
});
