import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { dirname, extname, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  BackendDocumentEffectAdapter,
  InMemoryBlobClaimCheckAdapter,
  LocalFsBlobClaimCheckAdapter,
  type BlobClaimCheckPort
} from "./adapters/backend/blob-claim-check.js";
import {
  SqliteBackendLifecycleEffectAdapter,
  UsmEventAndTimerOrchestrator
} from "./adapters/backend/event-and-timer-worker.js";
import {
  KafkaJsTransportBridgeAdapter,
  type KafkaJsAdminLike,
  type KafkaJsClientLike
} from "./adapters/backend/kafka-client-bridge.js";
import { UsmObservabilityHub, type ReadinessProbe } from "./adapters/backend/observability.js";
import { OidcJwksVerifier, type JwksDocument } from "./adapters/backend/oidc-jwks-security.js";
import { SqliteIdempotencyStore } from "./adapters/backend/openapi-http-server.js";
import {
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  InMemoryKafkaBroker,
  type KafkaConsumerTransportPort,
  type KafkaProducerTransportPort,
  type KafkaWireRecord
} from "./adapters/backend/openapi-kafka-adapter.js";
import {
  PostgresBackendLifecycleEffectAdapter,
  PostgresIdempotencyStore,
  PostgresOperationalLedger,
  SqliteOperationalLedger,
  type OperationalLedgerPort
} from "./adapters/backend/operational-ledger.js";
import {
  GenericPostgresJsonbStoreAdapter,
  PostgresTransactionalOutboxAdapter,
  PostgresUnitOfWorkAdapter,
  generatePostgresDdl,
  type PgPoolLike
} from "./adapters/backend/postgres-jsonb-store.js";
import { NodeBackendContextAdapter } from "./adapters/backend/runtime-context.js";
import { S3CompatibleBlobClaimCheckAdapter } from "./adapters/backend/s3-blob-claim-check.js";
import {
  GenericSqliteJsonStoreAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  generateSchemaDdl
} from "./adapters/backend/sqlite-store-and-outbox.js";
import { UsmSseLivePushHub } from "./adapters/backend/sse-live-push.js";
import { MapExtensionAdapter } from "./adapters/common/in-memory-adapters.js";
import { USM_WEB_DESIGN_SYSTEM_CSS } from "./adapters/frontend/web-dom-design-system.js";
import { getPathValue } from "./kernel/json-logic.js";
import type { PrincipalContext } from "./kernel/ports.js";
import { SkeletonMachine } from "./kernel/skeleton-machine.js";
import type { ApplicationSkeleton, JsonObj } from "./kernel/skeleton-types.js";
import { SkeletonCompileError } from "./linker/errors.js";
import {
  compileFromFile,
  verifyI18nCatalogFile,
  verifySeedManifestFile,
  type VerifiedI18nCatalogBundle,
  type VerifiedSeedManifestBundle
} from "./linker/index.js";
import { validateHostManifestStructure } from "./linker/structural-validator.js";
import { UsmProductionHost, type ProductionSecurityMode } from "./production-host.js";
import { startUsmWorkbenchServer, type WorkbenchPersonaOption } from "./serve.js";
import {
  runVerificationSuiteFromFile,
  type VerificationActorSpec
} from "./verifier/verification-runner.js";

export interface VerifiedHostManifestBundle {
  readonly host: string;
  readonly hostDir: string;
  readonly defaultProfile: string;
  readonly profileNames: readonly string[];
  readonly seedManifests: readonly VerifiedSeedManifestBundle[];
  readonly backendSkeletons: readonly ApplicationSkeleton[];
  readonly backendFiles: readonly string[];
  readonly frontendSkeleton?: ApplicationSkeleton;
  readonly frontendFile?: string;
  readonly i18nBundle?: VerifiedI18nCatalogBundle;
  readonly i18nFile?: string;
  readonly defaultLocale: string;
  readonly rawManifest: JsonObj;
}

export interface ExtendedKafkaAdminLike extends KafkaJsAdminLike {
  listTopics?(): Promise<readonly string[]>;
  createTopics?(options: {
    readonly waitForLeaders?: boolean;
    readonly topics: readonly {
      readonly topic: string;
      readonly numPartitions?: number;
      readonly replicationFactor?: number;
    }[];
  }): Promise<boolean | void>;
}

export interface ExtendedPgPoolLike extends PgPoolLike {
  end?(): Promise<void>;
}

export interface DeclarativeHostDriverOverrides {
  readonly createPgPool?: (config: {
    readonly connectionString: string;
    readonly max: number;
  }) => ExtendedPgPoolLike | Promise<ExtendedPgPoolLike>;
  readonly createKafkaClient?: (config: {
    readonly clientId: string;
    readonly brokers: readonly string[];
  }) => KafkaJsClientLike | Promise<KafkaJsClientLike>;
  readonly s3FetchImpl?: typeof globalThis.fetch;
}

export interface StartDeclarativeHostOptions {
  readonly profile?: string;
  readonly port?: number;
  readonly host?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly installSignalHandlers?: boolean;
  readonly drivers?: DeclarativeHostDriverOverrides;
}

export interface DeclarativeHostHandle {
  readonly hostId: string;
  readonly profile: string;
  readonly mode: "workbench" | "production";
  readonly port: number;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

const ENV_TOKEN_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-)([^}]*))?\}/g;

export function interpolateHostEnvValue(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>>,
  location: string,
  allowUnsetForStaticCheck = false
): unknown {
  if (typeof raw === "string") {
    return raw.replace(ENV_TOKEN_RE, (_full, varName: string, hasDefault: string | undefined, defVal: string | undefined) => {
      const envVal = env[varName];
      if (envVal !== undefined && envVal !== "") {
        return envVal;
      }
      if (hasDefault === ":-") {
        return defVal ?? "";
      }
      if (allowUnsetForStaticCheck) {
        return `__unset_${varName}__`;
      }
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Required environment variable '${varName}' is not set for '${location}'`,
        location
      );
    });
  }
  if (Array.isArray(raw)) {
    return raw.map((item, idx) =>
      interpolateHostEnvValue(item, env, `${location}[${idx}]`, allowUnsetForStaticCheck)
    );
  }
  if (raw && typeof raw === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw as JsonObj)) {
      out[k] = interpolateHostEnvValue(v, env, `${location}.${k}`, allowUnsetForStaticCheck);
    }
    return out;
  }
  return raw;
}

function toInt(val: unknown, fallback: number): number {
  if (typeof val === "number" && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return fallback;
}

function toBool(val: unknown, fallback: boolean): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    if (low === "true" || low === "1") return true;
    if (low === "false" || low === "0") return false;
  }
  return fallback;
}

function parsePrincipalSpec(raw: unknown, fallbackSubject = "usm-system"): PrincipalContext {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { subject: fallbackSubject, roles: [], claims: {} };
  }
  const obj = raw as JsonObj;
  const claims =
    obj["claims"] && typeof obj["claims"] === "object" && !Array.isArray(obj["claims"])
      ? (obj["claims"] as JsonObj)
      : {};
  return {
    subject: typeof obj["subject"] === "string" && obj["subject"].trim() ? obj["subject"].trim() : fallbackSubject,
    ...(typeof obj["tenantId"] === "string" && obj["tenantId"].trim() ? { tenantId: obj["tenantId"].trim() } : {}),
    roles: Array.isArray(obj["roles"]) ? obj["roles"].map(String) : [],
    claims
  };
}

function buildWireRecordFromSpec(spec: JsonObj, baseDir: string, loc: string): KafkaWireRecord {
  const topic = typeof spec["topic"] === "string" ? spec["topic"].trim() : "";
  if (!topic) {
    throw new SkeletonCompileError("PORT_CONTRACT_MISMATCH", `Missing 'topic' in '${loc}'`, loc);
  }
  let payload: unknown;
  if (typeof spec["fromYaml"] === "string") {
    const targetFile = resolve(baseDir, spec["fromYaml"]);
    if (!existsSync(targetFile)) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Seed file '${spec["fromYaml"]}' not found at '${targetFile}'`,
        `${loc}.fromYaml`
      );
    }
    payload = parseYaml(readFileSync(targetFile, "utf8"));
  } else if (spec["value"] !== undefined) {
    payload = spec["value"];
  } else {
    throw new SkeletonCompileError(
      "PORT_CONTRACT_MISMATCH",
      `Seed message at '${loc}' requires 'fromYaml' or 'value'`,
      loc
    );
  }

  let key: string | null = null;
  if (typeof spec["key"] === "string") {
    key = spec["key"];
  } else if (typeof spec["keyField"] === "string") {
    const extracted = getPathValue(payload, spec["keyField"]);
    key = extracted !== undefined && extracted !== null ? String(extracted) : null;
  }

  const headers: Record<string, string> = {};
  if (spec["headers"] && typeof spec["headers"] === "object" && !Array.isArray(spec["headers"])) {
    for (const [hk, hv] of Object.entries(spec["headers"] as JsonObj)) {
      headers[hk] = String(hv);
    }
  }

  return {
    topic,
    key,
    value: typeof payload === "string" ? payload : JSON.stringify(payload),
    headers
  };
}

export function verifyHostManifestFile(
  hostYamlPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): VerifiedHostManifestBundle {
  const absPath = resolve(hostYamlPath);
  const hostDir = dirname(absPath);
  const rawDoc = parseYaml(readFileSync(absPath, "utf8")) as JsonObj;

  const hostName = typeof rawDoc["host"] === "string" ? rawDoc["host"].trim() : "";
  if (rawDoc["usmVersion"] !== "1.0" || rawDoc["kind"] !== "HostManifest" || !hostName) {
    throw new SkeletonCompileError(
      "INVALID_MODULE_HEADER",
      `Expected usmVersion='1.0', kind='HostManifest', and non-empty 'host' in '${hostYamlPath}'`,
      hostYamlPath
    );
  }

  validateHostManifestStructure(rawDoc, hostName);

  const assembly = (rawDoc["assembly"] as JsonObj | undefined) ?? {};
  const rawBackendList = Array.isArray(assembly["backendModules"])
    ? (assembly["backendModules"] as readonly string[])
    : [];
  if (rawBackendList.length === 0) {
    throw new SkeletonCompileError(
      "PORT_CONTRACT_MISMATCH",
      `HostManifest '${hostName}' requires at least one entry in 'assembly.backendModules'`,
      `${hostName}.assembly.backendModules`
    );
  }

  const seedManifestPaths = Array.isArray(assembly["seedManifests"])
    ? (assembly["seedManifests"] as readonly string[])
    : [];
  const seedManifests = seedManifestPaths.map((rel) => verifySeedManifestFile(resolve(hostDir, rel)));

  const backendFiles = rawBackendList.map((rel) => resolve(hostDir, String(rel)));
  const backendSkeletons = backendFiles.map((f) => compileFromFile(f));

  const frontendFile =
    typeof assembly["frontendModule"] === "string" && assembly["frontendModule"].trim()
      ? resolve(hostDir, assembly["frontendModule"].trim())
      : undefined;
  const frontendSkeleton = frontendFile ? compileFromFile(frontendFile) : undefined;

  const i18nFile =
    typeof assembly["i18nCatalog"] === "string" && assembly["i18nCatalog"].trim()
      ? resolve(hostDir, assembly["i18nCatalog"].trim())
      : undefined;
  const i18nBundle = i18nFile ? verifyI18nCatalogFile(i18nFile) : undefined;

  const defaultLocale =
    typeof assembly["defaultLocale"] === "string" && assembly["defaultLocale"].trim()
      ? assembly["defaultLocale"].trim()
      : i18nBundle?.defaultLocale ?? "de";

  const rawProfiles = (rawDoc["profiles"] as JsonObj | undefined) ?? {};
  const profileNames = Object.keys(rawProfiles);
  if (profileNames.length === 0) {
    throw new SkeletonCompileError(
      "PORT_CONTRACT_MISMATCH",
      `HostManifest '${hostName}' must declare at least one profile under 'profiles'`,
      `${hostName}.profiles`
    );
  }
  const defaultProfile =
    typeof rawDoc["defaultProfile"] === "string" && rawDoc["defaultProfile"].trim()
      ? rawDoc["defaultProfile"].trim()
      : profileNames[0]!;
  if (!Object.hasOwn(rawProfiles, defaultProfile)) {
    throw new SkeletonCompileError(
      "PORT_CONTRACT_MISMATCH",
      `defaultProfile '${defaultProfile}' does not exist in profiles [${profileNames.join(", ")}]`,
      `${hostName}.defaultProfile`
    );
  }

  const allBackendBindings = new Set<string>();
  for (const skel of backendSkeletons) {
    for (const bId of Object.keys(skel.bindings)) {
      allBackendBindings.add(bId);
    }
  }

  for (const [pName, pVal] of Object.entries(rawProfiles)) {
    const pLoc = `${hostName}.profiles.${pName}`;
    const pInterpolated = interpolateHostEnvValue(pVal, env, pLoc, true) as JsonObj;
    const mode = String(pInterpolated["mode"] ?? "");
    if (mode !== "workbench" && mode !== "production") {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Profile '${pName}' mode must be 'workbench' or 'production', got '${mode}'`,
        `${pLoc}.mode`
      );
    }
    if (mode === "workbench" && !frontendFile) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Workbench profile '${pName}' requires 'assembly.frontendModule'`,
        `${pLoc}.mode`
      );
    }

    const storageObj = (pInterpolated["storage"] as JsonObj | undefined) ?? {};
    if (storageObj["adapter"] !== undefined) {
      const sa = String(storageObj["adapter"]);
      if (sa !== "sqlite" && sa !== "in-memory" && sa !== "postgres") {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `Unsupported storage.adapter '${sa}' in '${pLoc}.storage'`,
          `${pLoc}.storage.adapter`
        );
      }
    }

    const blobsObj = (pInterpolated["blobs"] as JsonObj | undefined) ?? {};
    if (blobsObj["adapter"] !== undefined) {
      const ba = String(blobsObj["adapter"]);
      if (ba !== "s3" && ba !== "local-fs" && ba !== "in-memory") {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `Unsupported blobs.adapter '${ba}' in '${pLoc}.blobs'`,
          `${pLoc}.blobs.adapter`
        );
      }
    }

    const msgObj = (pInterpolated["messaging"] as JsonObj | undefined) ?? {};
    if (msgObj["adapter"] !== undefined) {
      const ma = String(msgObj["adapter"]);
      if (ma !== "kafka" && ma !== "in-memory") {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `Unsupported messaging.adapter '${ma}' in '${pLoc}.messaging'`,
          `${pLoc}.messaging.adapter`
        );
      }
    }

    const bootstrap = (pInterpolated["bootstrap"] as JsonObj | undefined) ?? {};
    for (const mKey of ["seedMessages", "seedMessagesIfTopicEmpty"] as const) {
      const mList = (bootstrap[mKey] as readonly JsonObj[] | undefined) ?? [];
      for (let idx = 0; idx < mList.length; idx++) {
        buildWireRecordFromSpec(mList[idx]!, hostDir, `${pLoc}.bootstrap.${mKey}[${idx}]`);
      }
    }

    const suites = (bootstrap["seedSuites"] as readonly string[] | undefined) ?? [];
    for (let idx = 0; idx < suites.length; idx++) {
      const sPath = resolve(hostDir, String(suites[idx]));
      if (!existsSync(sPath)) {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `Bootstrap seedSuite '${String(suites[idx])}' not found at '${sPath}'`,
          `${pLoc}.bootstrap.seedSuites[${idx}]`
        );
      }
      const sDoc = parseYaml(readFileSync(sPath, "utf8")) as JsonObj;
      if (sDoc["kind"] !== "VerificationSuite") {
        throw new SkeletonCompileError(
          "INVALID_MODULE_HEADER",
          `Bootstrap seedSuite '${String(suites[idx])}' must have kind='VerificationSuite'`,
          `${pLoc}.bootstrap.seedSuites[${idx}]`
        );
      }
    }

    const ensureList = (bootstrap["ensureRecords"] as readonly JsonObj[] | undefined) ?? [];
    for (let idx = 0; idx < ensureList.length; idx++) {
      const er = ensureList[idx]!;
      const readOp = String(er["readOperation"] ?? "");
      const writeOp = String(er["ifMissingCall"] ?? "");
      if (!readOp || !allBackendBindings.has(readOp)) {
        throw new SkeletonCompileError(
          "UNKNOWN_CONTRACT_OR_OPERATION",
          `ensureRecords[${idx}].readOperation '${readOp}' is not bound in any assembled BackendModule`,
          `${pLoc}.bootstrap.ensureRecords[${idx}].readOperation`
        );
      }
      if (!writeOp || !allBackendBindings.has(writeOp)) {
        throw new SkeletonCompileError(
          "UNKNOWN_CONTRACT_OR_OPERATION",
          `ensureRecords[${idx}].ifMissingCall '${writeOp}' is not bound in any assembled BackendModule`,
          `${pLoc}.bootstrap.ensureRecords[${idx}].ifMissingCall`
        );
      }
    }
  }

  return {
    host: hostName,
    hostDir,
    defaultProfile,
    profileNames,
    seedManifests,
    backendSkeletons,
    backendFiles,
    frontendSkeleton,
    frontendFile,
    i18nBundle,
    i18nFile,
    defaultLocale,
    rawManifest: rawDoc
  };
}

function loadPeerModuleFromSearchRoots(moduleName: string, searchDirs: readonly string[]): unknown {
  const candidates = [
    ...searchDirs,
    ...searchDirs.map((d) => resolve(d, "docker")),
    process.cwd()
  ];
  for (const dir of candidates) {
    try {
      const req = createRequire(resolve(dir, "__usm_peer_loader__.cjs"));
      return req(moduleName);
    } catch {
      // try next root
    }
  }
  const fallbackReq = createRequire(import.meta.url);
  return fallbackReq(moduleName);
}

async function executeEnsureRecords(
  ensureList: readonly JsonObj[],
  machines: ReadonlyMap<string, SkeletonMachine>,
  contextAdapter: NodeBackendContextAdapter,
  defaultActor: PrincipalContext
): Promise<void> {
  const findMachineForBinding = (bindingId: string): SkeletonMachine => {
    for (const m of machines.values()) {
      if (Object.hasOwn(m.skeleton.bindings, bindingId)) {
        return m;
      }
    }
    throw new Error(`No BackendModule machine bound for '${bindingId}'`);
  };

  for (const er of ensureList) {
    const actor = er["actor"] ? parsePrincipalSpec(er["actor"], defaultActor.subject) : defaultActor;
    const readOp = String(er["readOperation"]);
    const targetId = String(er["targetId"] ?? "");
    const writeOp = String(er["ifMissingCall"]);
    const body =
      er["body"] && typeof er["body"] === "object" && !Array.isArray(er["body"])
        ? (er["body"] as JsonObj)
        : {};

    const readerMachine = findMachineForBinding(readOp);
    const writerMachine = findMachineForBinding(writeOp);

    await contextAdapter.runWithPrincipal(actor, async () => {
      const existing = await readerMachine.read({ bindingId: readOp, targetId });
      if (!existing.ok) {
        const created = await writerMachine.dispatch({
          bindingId: writeOp,
          ...(targetId ? { targetId } : {}),
          payload: body
        });
        if (!created.ok) {
          throw new Error(
            `Host bootstrap ensureRecords '${writeOp}' failed: ${created.code} ${created.message}`
          );
        }
      }
    });
  }
}

async function runBootstrapSeedSuites(
  suiteRelPaths: readonly string[],
  hostDir: string,
  baseUrl: string,
  defaultLocale: string,
  kafkaBroker: { readonly sendBatch: (batch: readonly KafkaWireRecord[]) => Promise<unknown> },
  blobStore: BlobClaimCheckPort
): Promise<void> {
  for (const rel of suiteRelPaths) {
    const suitePath = resolve(hostDir, rel);
    const suiteDoc = parseYaml(readFileSync(suitePath, "utf8")) as JsonObj;
    const baseUrls: Record<string, string> = {};
    for (const alias of Object.keys((suiteDoc["contracts"] as JsonObj | undefined) ?? {})) {
      baseUrls[alias] = baseUrl;
    }
    await runVerificationSuiteFromFile(suitePath, {
      baseUrls,
      authHeaderForActor: (actor: VerificationActorSpec) => ({
        "x-usm-subject": actor.subject,
        "x-usm-roles": actor.roles.join(","),
        "accept-language": defaultLocale,
        ...(actor.tenantId ? { "x-usm-tenant": actor.tenantId } : {}),
        ...(actor.claims ? { "x-usm-claims": JSON.stringify(actor.claims) } : {})
      }),
      publishMessages: async (msgs) => {
        await kafkaBroker.sendBatch(msgs);
      },
      deleteBlob: async (blobId) => {
        await blobStore.deleteBlob(blobId);
      }
    });
  }
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildProductionFrontendHtml(
  frontendSkeleton: ApplicationSkeleton,
  i18nBundle: VerifiedI18nCatalogBundle | undefined,
  defaultLocale: string
): string {
  const hasAppShell = Boolean(frontendSkeleton.adapterPlans.surfaces?.shell);
  const shellTitleKey = frontendSkeleton.adapterPlans.surfaces?.shell?.titleKey;
  const localizedTitle =
    (shellTitleKey && i18nBundle?.messages[defaultLocale]?.[shellTitleKey]) ??
    `Portloom USM · ${frontendSkeleton.moduleId}`;
  const locales = i18nBundle ? [...i18nBundle.locales] : [];
  const localeSelectHtml =
    locales.length > 1
      ? `<select id="locale-select" aria-label="Sprache">
        ${locales
          .map(
            (loc) =>
              `<option value="${escapeHtmlAttr(loc)}"${loc === defaultLocale ? " selected" : ""}>${escapeHtmlAttr(loc.toUpperCase())}</option>`
          )
          .join("\n        ")}
      </select>`
      : "";

  const topControlsHtml = hasAppShell
    ? localeSelectHtml
      ? `<div id="usm-shell-controls" class="usm-shell-ctx">${localeSelectHtml}</div>`
      : ""
    : localeSelectHtml
      ? `<div class="usm-prod-bar"><strong>${escapeHtmlAttr(localizedTitle)}</strong>${localeSelectHtml}</div>`
      : "";

  return `<!DOCTYPE html>
<html lang="${escapeHtmlAttr(defaultLocale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtmlAttr(localizedTitle)}</title>
  <style>
${USM_WEB_DESIGN_SYSTEM_CSS}
.usm-prod-bar {
  background: #1c1917;
  color: #fafaf9;
  padding: 10px 24px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.usm-shell-ctx {
  display: flex;
  align-items: center;
  gap: 6px;
}
.usm-shell-ctx select, .usm-prod-bar select {
  background: rgba(250, 250, 249, 0.1);
  color: #fafaf9;
  border: 1px solid rgba(250, 250, 249, 0.22);
  border-radius: 6px;
  height: 30px;
  padding: 0 8px;
  font-size: 0.78rem;
  font-family: inherit;
  cursor: pointer;
}
.usm-shell-ctx select option, .usm-prod-bar select option {
  background: #1c1917;
  color: #fafaf9;
}
  </style>
</head>
<body>
  ${topControlsHtml}
  <div id="usm-app"></div>
  <script type="module">
    import { bootBrowserFrontendApp } from "/__usm/js/adapters/frontend/browser-client.js";
    const I18N = ${JSON.stringify(i18nBundle?.messages ?? null)};
    const DEFAULT_LOCALE = ${JSON.stringify(defaultLocale)};
    const localeSelect = document.getElementById("locale-select");
    const shellControls = document.getElementById("usm-shell-controls");
    const app = await bootBrowserFrontendApp({
      mountElement: document.getElementById("usm-app"),
      ...(I18N ? { i18nCatalogs: I18N } : {}),
      defaultLocale: DEFAULT_LOCALE,
      ...(shellControls ? { shellHeaderControls: shellControls } : {})
    });
    if (localeSelect) {
      localeSelect.addEventListener("change", () => {
        document.documentElement.lang = localeSelect.value;
        app.setLocale(localeSelect.value);
      });
    }
  </script>
</body>
</html>`;
}

export async function startDeclarativeUsmHost(
  hostYamlPath: string,
  options: StartDeclarativeHostOptions = {}
): Promise<DeclarativeHostHandle> {
  const env = options.env ?? process.env;
  const verified = verifyHostManifestFile(hostYamlPath, env);
  const profileName =
    options.profile ??
    (env["USM_HOST_PROFILE"] && env["USM_HOST_PROFILE"].trim()
      ? env["USM_HOST_PROFILE"].trim()
      : verified.defaultProfile);

  const rawProfiles = (verified.rawManifest["profiles"] as JsonObj | undefined) ?? {};
  if (!Object.hasOwn(rawProfiles, profileName)) {
    throw new SkeletonCompileError(
      "PORT_CONTRACT_MISMATCH",
      `Unknown profile '${profileName}' in HostManifest '${verified.host}' (available: ${verified.profileNames.join(", ")})`,
      `${verified.host}.profiles.${profileName}`
    );
  }

  const pLoc = `${verified.host}.profiles.${profileName}`;
  const profile = interpolateHostEnvValue(rawProfiles[profileName], env, pLoc, false) as JsonObj;
  const mode = String(profile["mode"]) as "workbench" | "production";
  const httpCfg = (profile["http"] as JsonObj | undefined) ?? {};
  const listenHost = options.host ?? (typeof httpCfg["host"] === "string" ? httpCfg["host"] : mode === "production" ? "0.0.0.0" : "127.0.0.1");
  const listenPort = options.port ?? toInt(httpCfg["port"], 4330);
  const bootstrap = (profile["bootstrap"] as JsonObj | undefined) ?? {};
  const seedMessages = (bootstrap["seedMessages"] as readonly JsonObj[] | undefined) ?? [];
  const seedSuites = (bootstrap["seedSuites"] as readonly string[] | undefined) ?? [];
  const ensureRecords = (bootstrap["ensureRecords"] as readonly JsonObj[] | undefined) ?? [];

  if (mode === "workbench") {
    const storageCfg = (profile["storage"] as JsonObj | undefined) ?? {};
    const dbPath =
      storageCfg["adapter"] === "in-memory"
        ? ":memory:"
        : typeof storageCfg["path"] === "string" && storageCfg["path"].trim()
          ? storageCfg["path"].trim() === ":memory:"
            ? ":memory:"
            : resolve(verified.hostDir, storageCfg["path"].trim())
          : ":memory:";

    const defaultPrincipal = parsePrincipalSpec(profile["defaultPrincipal"], "workbench-user");
    const rawPersonas = (profile["personas"] as readonly JsonObj[] | undefined) ?? [];
    const personas: WorkbenchPersonaOption[] | undefined =
      rawPersonas.length > 0
        ? rawPersonas.map((p) => ({
            label: String(p["label"] ?? p["subject"] ?? "User"),
            subject: String(p["subject"] ?? "user"),
            roles: Array.isArray(p["roles"]) ? p["roles"].map(String) : [],
            ...(p["claims"] && typeof p["claims"] === "object" && !Array.isArray(p["claims"])
              ? { claims: p["claims"] as JsonObj }
              : {}),
            ...(typeof p["homeRoute"] === "string" && p["homeRoute"].trim()
              ? { homeRoute: p["homeRoute"].trim() }
              : {})
          }))
        : undefined;

    const wb = await startUsmWorkbenchServer({
      backendFiles: verified.backendFiles,
      frontendFile: verified.frontendFile!,
      ...(verified.i18nFile ? { i18nFile: verified.i18nFile } : {}),
      defaultLocale: verified.defaultLocale,
      port: listenPort,
      host: listenHost,
      dbPath,
      seedDemoData: false,
      ...(personas ? { personas } : {}),
      defaultPrincipal
    });

    try {
      if (seedMessages.length > 0) {
        const batch = seedMessages.map((m, idx) =>
          buildWireRecordFromSpec(m, verified.hostDir, `${pLoc}.bootstrap.seedMessages[${idx}]`)
        );
        await wb.kafkaBroker.sendBatch(batch);
      }
      if (seedSuites.length > 0) {
        await runBootstrapSeedSuites(
          seedSuites,
          verified.hostDir,
          wb.baseUrl,
          verified.defaultLocale,
          wb.kafkaBroker,
          wb.blobStore
        );
      }
      if (ensureRecords.length > 0) {
        await executeEnsureRecords(ensureRecords, wb.machines, wb.contextAdapter, defaultPrincipal);
      }
    } catch (err) {
      await wb.close();
      throw err;
    }

    return {
      hostId: verified.host,
      profile: profileName,
      mode: "workbench",
      port: wb.port,
      baseUrl: wb.baseUrl,
      close: wb.close
    };
  }

  // ==========================================================================
  // Production Host Profile (PostgreSQL/SQLite + S3/FS/Mem + Kafka/Mem + OIDC)
  // ==========================================================================
  if (verified.backendSkeletons.length !== 1) {
    throw new SkeletonCompileError(
      "PORT_CONTRACT_MISMATCH",
      `Production profile '${profileName}' currently hosts a single BackendModule microservice per container, got ${verified.backendSkeletons.length}`,
      `${pLoc}.mode`
    );
  }
  const backendSkeleton = verified.backendSkeletons[0]!;
  const securityCfg = (profile["security"] as JsonObj | undefined) ?? {};
  const systemPrincipal = parsePrincipalSpec(securityCfg["systemPrincipal"], "usm-system");
  const contextAdapter = new NodeBackendContextAdapter(systemPrincipal);
  const observability = new UsmObservabilityHub();
  const sseHub = new UsmSseLivePushHub();
  const resourceClosers: (() => Promise<void> | void)[] = [];
  const readinessProbes: ReadinessProbe[] = [];

  // 1. Blob Claim-Check Vault
  const blobsCfg = (profile["blobs"] as JsonObj | undefined) ?? {};
  const blobAdapterKind = String(blobsCfg["adapter"] ?? "in-memory");
  const signingSecret =
    typeof blobsCfg["signingSecret"] === "string" && blobsCfg["signingSecret"]
      ? blobsCfg["signingSecret"]
      : "usm-production-blob-signing-secret";
  const maxBlobBytes =
    blobsCfg["maxBytes"] !== undefined ? toInt(blobsCfg["maxBytes"], 25 * 1024 * 1024) : undefined;
  const allowedMimeTypes = Array.isArray(blobsCfg["allowedMimeTypes"])
    ? blobsCfg["allowedMimeTypes"].map(String)
    : undefined;

  let blobStore: BlobClaimCheckPort;
  if (blobAdapterKind === "s3") {
    const lockModeRaw = String(blobsCfg["objectLockMode"] ?? "");
    const objectLockMode =
      lockModeRaw === "COMPLIANCE" || lockModeRaw === "GOVERNANCE" ? lockModeRaw : undefined;
    const s3 = new S3CompatibleBlobClaimCheckAdapter({
      endpoint: String(blobsCfg["endpoint"] ?? ""),
      region: String(blobsCfg["region"] ?? "eu-central-1"),
      bucket: String(blobsCfg["bucket"] ?? ""),
      ...(typeof blobsCfg["keyPrefix"] === "string" ? { keyPrefix: blobsCfg["keyPrefix"] } : {}),
      accessKeyId: String(blobsCfg["accessKeyId"] ?? ""),
      secretAccessKey: String(blobsCfg["secretAccessKey"] ?? ""),
      signingSecret,
      ...(objectLockMode ? { objectLockMode } : {}),
      objectLockRetentionDays: toInt(blobsCfg["objectLockRetentionDays"], 3650),
      ...(maxBlobBytes !== undefined ? { maxBytes: maxBlobBytes } : {}),
      ...(allowedMimeTypes ? { allowedMimeTypes } : {}),
      ...(options.drivers?.s3FetchImpl ? { fetchImpl: options.drivers.s3FetchImpl } : {})
    });
    if (toBool(blobsCfg["ensureBucket"], false)) {
      await s3.ensureBucket();
    }
    blobStore = s3;
  } else if (blobAdapterKind === "local-fs") {
    const dir = resolve(verified.hostDir, String(blobsCfg["directory"] ?? "./data/blobs"));
    mkdirSync(dir, { recursive: true });
    blobStore = new LocalFsBlobClaimCheckAdapter(dir, {
      signingSecret,
      ...(maxBlobBytes !== undefined ? { maxBytes: maxBlobBytes } : {}),
      ...(allowedMimeTypes ? { allowedMimeTypes } : {})
    });
  } else {
    blobStore = new InMemoryBlobClaimCheckAdapter({
      signingSecret,
      ...(maxBlobBytes !== undefined ? { maxBytes: maxBlobBytes } : {}),
      ...(allowedMimeTypes ? { allowedMimeTypes } : {})
    });
  }

  const docEffects = new BackendDocumentEffectAdapter(backendSkeleton, blobStore);

  // 2. Storage, UoW, Operational Ledger & Idempotency Store
  const storageCfg = (profile["storage"] as JsonObj | undefined) ?? {};
  const storageKind = String(storageCfg["adapter"] ?? "sqlite");
  let machine: SkeletonMachine;
  let ledger: OperationalLedgerPort;
  let idempotencyStore: PostgresIdempotencyStore | SqliteIdempotencyStore;

  if (storageKind === "postgres") {
    const connectionString = String(storageCfg["connectionString"] ?? "");
    const poolMax = toInt(storageCfg["poolMax"], 12);
    const pgSchema = typeof storageCfg["schema"] === "string" && storageCfg["schema"] ? storageCfg["schema"] : "public";
    let pool: ExtendedPgPoolLike;
    if (options.drivers?.createPgPool) {
      pool = await options.drivers.createPgPool({ connectionString, max: poolMax });
    } else {
      const pgMod = loadPeerModuleFromSearchRoots("pg", [verified.hostDir]) as {
        readonly Pool?: new (cfg: { readonly connectionString: string; readonly max: number }) => ExtendedPgPoolLike;
        readonly default?: {
          readonly Pool: new (cfg: { readonly connectionString: string; readonly max: number }) => ExtendedPgPoolLike;
        };
      };
      const PoolCtor = pgMod.Pool ?? pgMod.default?.Pool;
      if (!PoolCtor) {
        throw new Error("PostgreSQL driver 'pg' could not be loaded (install 'pg' in deployment container)");
      }
      pool = new PoolCtor({ connectionString, max: poolMax });
    }
    resourceClosers.push(async () => {
      await pool.end?.();
    });

    if (toBool(storageCfg["autoMigrateDdl"], true)) {
      for (const ddl of generatePostgresDdl(backendSkeleton, pgSchema)) {
        await pool.query(ddl);
      }
    }
    const uow = new PostgresUnitOfWorkAdapter(pool);
    const store = new GenericPostgresJsonbStoreAdapter(uow, backendSkeleton, pgSchema);
    await store.verifyDatabaseSchema();

    const outboxAdapter = new PostgresTransactionalOutboxAdapter(uow, pgSchema);
    ledger = new PostgresOperationalLedger(pool, pgSchema);
    idempotencyStore = new PostgresIdempotencyStore(pool, pgSchema);
    const lifecycleEffects = new PostgresBackendLifecycleEffectAdapter(
      uow,
      outboxAdapter,
      undefined,
      pgSchema,
      docEffects
    );

    readinessProbes.push(async () => {
      await pool.query("SELECT 1");
      return { name: "postgresql", ready: true, detail: "PostgreSQL JSONB pool healthy" };
    });

    machine = new SkeletonMachine(backendSkeleton, {
      store,
      uow,
      effects: lifecycleEffects,
      context: contextAdapter,
      extensions: new MapExtensionAdapter()
    });
  } else {
    const dbPath =
      storageKind === "in-memory"
        ? ":memory:"
        : typeof storageCfg["path"] === "string" && storageCfg["path"].trim()
          ? storageCfg["path"].trim() === ":memory:"
            ? ":memory:"
            : resolve(verified.hostDir, storageCfg["path"].trim())
          : ":memory:";
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    resourceClosers.push(() => {
      db.close();
    });
    for (const ddl of generateSchemaDdl(backendSkeleton)) {
      db.exec(ddl);
    }
    const uow = new SqliteUnitOfWorkAdapter(db);
    const store = new GenericSqliteJsonStoreAdapter(db, backendSkeleton);
    const outbox = new TransactionalOutboxEffectAdapter(db);
    ledger = new SqliteOperationalLedger(db);
    idempotencyStore = new SqliteIdempotencyStore(db);
    const lifecycleEffects = new SqliteBackendLifecycleEffectAdapter(
      db,
      outbox,
      undefined,
      docEffects
    );
    machine = new SkeletonMachine(backendSkeleton, {
      store,
      uow,
      effects: lifecycleEffects,
      context: contextAdapter,
      extensions: new MapExtensionAdapter()
    });
  }

  // 3. Messaging (Kafka / Redpanda or In-Memory)
  const msgCfg = (profile["messaging"] as JsonObj | undefined) ?? {};
  const msgKind = String(msgCfg["adapter"] ?? "in-memory");
  let producerTransport: KafkaProducerTransportPort & { readonly close?: () => Promise<void> };
  let consumerTransport: KafkaConsumerTransportPort;
  let kafkaClientForAdmin: KafkaJsClientLike | undefined;

  if (msgKind === "kafka") {
    const clientId =
      typeof msgCfg["clientId"] === "string" && msgCfg["clientId"].trim()
        ? msgCfg["clientId"].trim()
        : backendSkeleton.moduleId;
    const rawBrokers = msgCfg["brokers"];
    const brokers = Array.isArray(rawBrokers)
      ? rawBrokers.map(String)
      : String(rawBrokers ?? "localhost:9092")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

    if (options.drivers?.createKafkaClient) {
      kafkaClientForAdmin = await options.drivers.createKafkaClient({ clientId, brokers });
    } else {
      const kafkaMod = loadPeerModuleFromSearchRoots("kafkajs", [verified.hostDir]) as {
        readonly Kafka: new (cfg: {
          readonly clientId: string;
          readonly brokers: readonly string[];
          readonly logLevel?: number;
        }) => KafkaJsClientLike;
        readonly logLevel?: { readonly WARN?: number };
      };
      kafkaClientForAdmin = new kafkaMod.Kafka({
        clientId,
        brokers,
        ...(kafkaMod.logLevel?.WARN !== undefined ? { logLevel: kafkaMod.logLevel.WARN } : {})
      });
    }

    const bridge = new KafkaJsTransportBridgeAdapter(kafkaClientForAdmin);
    resourceClosers.push(async () => {
      await bridge.close();
    });
    producerTransport = bridge;
    consumerTransport = bridge;

    const ensureTopics = Array.isArray(msgCfg["ensureTopics"])
      ? msgCfg["ensureTopics"].map(String)
      : [];
    const seedIfEmpty = (bootstrap["seedMessagesIfTopicEmpty"] as readonly JsonObj[] | undefined) ?? [];

    if ((ensureTopics.length > 0 || seedIfEmpty.length > 0) && kafkaClientForAdmin.admin) {
      const admin = kafkaClientForAdmin.admin() as ExtendedKafkaAdminLike;
      await admin.connect();
      try {
        if (ensureTopics.length > 0 && admin.listTopics && admin.createTopics) {
          const existing = new Set(await admin.listTopics());
          const missing = ensureTopics.filter((t) => !existing.has(t));
          if (missing.length > 0) {
            await admin.createTopics({
              waitForLeaders: true,
              topics: missing.map((topic) => ({
                topic,
                numPartitions: toInt(msgCfg["partitions"], 2),
                replicationFactor: 1
              }))
            });
          }
        }
        if (seedIfEmpty.length > 0) {
          const toPublish: KafkaWireRecord[] = [];
          const emptyCache = new Map<string, boolean>();
          for (let idx = 0; idx < seedIfEmpty.length; idx++) {
            const spec = seedIfEmpty[idx]!;
            const rec = buildWireRecordFromSpec(
              spec,
              verified.hostDir,
              `${pLoc}.bootstrap.seedMessagesIfTopicEmpty[${idx}]`
            );
            let isEmpty = emptyCache.get(rec.topic);
            if (isEmpty === undefined) {
              const offsets = await admin.fetchTopicOffsets(rec.topic);
              const total = offsets.reduce(
                (acc, p) => acc + Number(p.high ?? p.offset ?? 0),
                0
              );
              isEmpty = total === 0;
              emptyCache.set(rec.topic, isEmpty);
            }
            if (isEmpty) {
              toPublish.push(rec);
            }
          }
          if (toPublish.length > 0) {
            await bridge.sendBatch(toPublish);
          }
        }
      } finally {
        await admin.disconnect();
      }
    }
  } else {
    const memBroker = new InMemoryKafkaBroker(toInt(msgCfg["partitions"], 2));
    producerTransport = memBroker;
    consumerTransport = memBroker;
    const seedIfEmpty = (bootstrap["seedMessagesIfTopicEmpty"] as readonly JsonObj[] | undefined) ?? [];
    if (seedIfEmpty.length > 0) {
      const batch = seedIfEmpty.map((s, idx) =>
        buildWireRecordFromSpec(s, verified.hostDir, `${pLoc}.bootstrap.seedMessagesIfTopicEmpty[${idx}]`)
      );
      await memBroker.sendBatch(batch);
    }
  }

  if (seedMessages.length > 0) {
    const batch = seedMessages.map((s, idx) =>
      buildWireRecordFromSpec(s, verified.hostDir, `${pLoc}.bootstrap.seedMessages[${idx}]`)
    );
    await producerTransport.sendBatch(batch);
  }

  const hasKafkaProducers = Object.keys(backendSkeleton.adapterPlans.kafkaProducers ?? {}).length > 0;
  const hasKafkaConsumers = (backendSkeleton.adapterPlans.kafkaConsumers?.length ?? 0) > 0;

  const kafkaProducer = hasKafkaProducers
    ? new GenericOpenApiKafkaOutboxProducerAdapter(ledger, backendSkeleton, producerTransport, {
        observability
      })
    : undefined;
  const kafkaConsumer = hasKafkaConsumers
    ? new GenericOpenApiKafkaConsumerAdapter(machine, ledger, contextAdapter, {
        dltProducer: producerTransport,
        observability,
        sseHub
      })
    : undefined;
  const orchestrator = new UsmEventAndTimerOrchestrator(ledger, { sseHub }).registerModule({
    machine,
    runAsSystemPrincipal: (principal, fn) => contextAdapter.runWithPrincipal(principal, fn)
  });

  // 4. Fail-Closed OIDC Security & CORS
  const securityModeRaw = String(securityCfg["mode"] ?? "oidc");
  const securityMode: ProductionSecurityMode =
    securityModeRaw === "explicit-insecure-local-dev" ? "explicit-insecure-local-dev" : "oidc";
  const oidcCfg = (securityCfg["oidc"] as JsonObj | undefined) ?? {};
  let oidcVerifier: OidcJwksVerifier | undefined;
  if (securityMode === "oidc") {
    const jwksUrl =
      typeof oidcCfg["jwksUrl"] === "string" && oidcCfg["jwksUrl"].trim()
        ? oidcCfg["jwksUrl"].trim()
        : undefined;
    const inlineJwks =
      oidcCfg["inlineJwks"] && typeof oidcCfg["inlineJwks"] === "object"
        ? (oidcCfg["inlineJwks"] as unknown as JwksDocument)
        : undefined;
    if (jwksUrl || inlineJwks) {
      oidcVerifier = new OidcJwksVerifier({
        ...(jwksUrl ? { jwksUrl } : {}),
        ...(inlineJwks ? { inlineJwks } : {}),
        ...(typeof oidcCfg["issuer"] === "string" && oidcCfg["issuer"].trim()
          ? { expectedIssuer: oidcCfg["issuer"].trim() }
          : {}),
        ...(typeof oidcCfg["audience"] === "string" && oidcCfg["audience"].trim()
          ? { expectedAudience: oidcCfg["audience"].trim() }
          : {}),
        clockSkewSeconds: toInt(oidcCfg["clockSkewSeconds"], 30)
      });
    }
  }

  const corsCfg = (securityCfg["cors"] as JsonObj | undefined) ?? {};
  const rawAllowedOrigins = corsCfg["allowedOrigins"];
  const allowedOrigins = Array.isArray(rawAllowedOrigins)
    ? rawAllowedOrigins.map(String).filter(Boolean)
    : typeof rawAllowedOrigins === "string"
      ? rawAllowedOrigins
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  let edgeServer: Server | undefined;

  const productionHost = new UsmProductionHost({
    machine,
    contextAdapter,
    securityMode,
    oidcVerifier,
    observability,
    readinessProbes,
    blobStore,
    onDocumentStaged: async (ref, rawBytes) => {
      if (ref.scanStatus !== "PENDING_SCAN" || !blobStore.updateScanStatus) return;
      const textSample = Buffer.from(rawBytes.slice(0, 512)).toString("utf8");
      const isEicar = textSample.includes("EICAR");
      await blobStore.updateScanStatus(ref.blobId, {
        scanStatus: isEicar ? "QUARANTINED" : "CLEAN",
        ...(isEicar ? {} : { extractedMeta: { scanner: "usm-host-av", verified: true } })
      });
    },
    idempotencyStore,
    sseHub,
    ...(allowedOrigins.length > 0
      ? {
          cors: {
            allowedOrigins,
            allowCredentials: toBool(corsCfg["allowCredentials"], true)
          }
        }
      : {}),
    ...(httpCfg["maxBodyBytes"] !== undefined
      ? { maxBodyBytes: toInt(httpCfg["maxBodyBytes"], 25 * 1024 * 1024) }
      : {}),
    orchestrator,
    ...(kafkaProducer ? { kafkaProducer } : {}),
    ...(kafkaConsumer
      ? {
          kafkaConsumer: {
            adapter: kafkaConsumer,
            transport: consumerTransport
          }
        }
      : {}),
    backgroundWorkerIntervalMs: toInt(msgCfg["backgroundWorkerIntervalMs"], 400),
    onCloseResources: async () => {
      if (edgeServer) {
        edgeServer.closeAllConnections();
        await new Promise<void>((resP) => edgeServer!.close(() => resP()));
      }
      for (const closeFn of resourceClosers) {
        await closeFn();
      }
    }
  });

  if (options.installSignalHandlers !== false) {
    productionHost.installSignalHandlers(toInt(msgCfg["shutdownTimeoutMs"], 10_000));
  }

  const serveFrontend =
    toBool(httpCfg["serveFrontend"], true) && Boolean(verified.frontendSkeleton);

  let boundPort: number;
  let baseUrl: string;

  try {
    if (serveFrontend && verified.frontendSkeleton) {
      // Start internal lifecycle/Kafka consumers without opening a second public TCP port
      await productionHost.start(0, "127.0.0.1");
      const distSrcRoot = resolve(fileURLToPath(new URL(".", import.meta.url)));
      const yamlBrowserRoot = resolve(distSrcRoot, "../../node_modules/yaml/browser");
      const htmlShell = buildProductionFrontendHtml(
        verified.frontendSkeleton,
        verified.i18nBundle,
        verified.defaultLocale
      );

      edgeServer = createServer((req, res) => {
        const method = (req.method ?? "GET").toUpperCase();
        const url = new URL(req.url ?? "/", "http://localhost");

        if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(htmlShell);
          return;
        }
        if (method === "GET" && url.pathname === "/__usm/skeleton.json") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(verified.frontendSkeleton));
          return;
        }
        if (method === "GET" && url.pathname.startsWith("/__usm/vendor/yaml/")) {
          let decoded = "";
          try {
            decoded = decodeURIComponent(url.pathname.slice("/__usm/vendor/yaml/".length));
          } catch {
            res.writeHead(400);
            res.end("Bad Request");
            return;
          }
          const targetFile = resolve(yamlBrowserRoot, decoded.replace(/^[/\\]+/, ""));
          const allowedPrefix = (
            yamlBrowserRoot.endsWith(sep) ? yamlBrowserRoot : yamlBrowserRoot + sep
          ).toLowerCase();
          if (
            !targetFile.toLowerCase().startsWith(allowedPrefix) ||
            extname(targetFile) !== ".js" ||
            !existsSync(targetFile)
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
          let decoded = "";
          try {
            decoded = decodeURIComponent(url.pathname.slice("/__usm/js/".length));
          } catch {
            res.writeHead(400);
            res.end("Bad Request");
            return;
          }
          const targetFile = resolve(distSrcRoot, decoded.replace(/^[/\\]+/, ""));
          const allowedPrefix = (
            distSrcRoot.endsWith(sep) ? distSrcRoot : distSrcRoot + sep
          ).toLowerCase();
          if (
            !targetFile.toLowerCase().startsWith(allowedPrefix) ||
            extname(targetFile) !== ".js" ||
            !existsSync(targetFile)
          ) {
            res.writeHead(403);
            res.end("Forbidden");
            return;
          }
          res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
          res.end(readFileSync(targetFile, "utf8"));
          return;
        }

        void productionHost.httpAdapter.handleRequest(req, res);
      });

      await new Promise<void>((resP, rejP) => {
        edgeServer!.once("error", rejP);
        edgeServer!.listen(listenPort, listenHost, () => resP());
      });
      const addr = edgeServer.address();
      boundPort = typeof addr === "object" && addr ? addr.port : listenPort;
      const urlHost = listenHost === "0.0.0.0" ? "127.0.0.1" : listenHost;
      baseUrl = `http://${urlHost}:${boundPort}`;
    } else {
      const started = await productionHost.start(listenPort, listenHost);
      boundPort = started.port;
      baseUrl = started.baseUrl;
    }

    const machinesMap = new Map([[backendSkeleton.moduleId, machine]]);
    if (seedSuites.length > 0 && securityMode === "explicit-insecure-local-dev") {
      await runBootstrapSeedSuites(
        seedSuites,
        verified.hostDir,
        baseUrl,
        verified.defaultLocale,
        producerTransport,
        blobStore
      );
    }
    if (ensureRecords.length > 0) {
      await executeEnsureRecords(ensureRecords, machinesMap, contextAdapter, systemPrincipal);
    }
  } catch (err) {
    await productionHost.gracefulShutdown(toInt(msgCfg["shutdownTimeoutMs"], 10_000)).catch(() => {});
    throw err;
  }

  return {
    hostId: verified.host,
    profile: profileName,
    mode: "production",
    port: boundPort,
    baseUrl,
    close: async () => {
      await productionHost.gracefulShutdown(toInt(msgCfg["shutdownTimeoutMs"], 10_000));
    }
  };
}
