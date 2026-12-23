#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, normalize, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  Scalar,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parse as parseYaml,
  parseDocument,
  stringify as stringifyYaml
} from "yaml";
import {
  BackendDocumentEffectAdapter,
  InMemoryBlobClaimCheckAdapter,
  type BlobClaimCheckPort
} from "./adapters/backend/blob-claim-check.js";
import { SqliteBackendLifecycleEffectAdapter } from "./adapters/backend/event-and-timer-worker.js";
import {
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  InMemoryKafkaBroker
} from "./adapters/backend/openapi-kafka-adapter.js";
import { diffApplicationSkeletons } from "./evolution/migration-engine.js";
import { migratePortloomV1 } from "./migration/portloom-v1-converter.js";
import { NodeBackendContextAdapter } from "./adapters/backend/runtime-context.js";
import {
  GenericSqliteJsonStoreAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  generateSchemaDdl
} from "./adapters/backend/sqlite-store-and-outbox.js";
import {
  DeterministicContextAdapter,
  MapExtensionAdapter
} from "./adapters/common/in-memory-adapters.js";
import { UsmMcpAgentAdapter } from "./adapters/frontend/mcp-agent-adapter.js";
import { GenericOpenApiFetchAdapter } from "./adapters/frontend/openapi-fetch-adapter.js";
import { ReactiveSnapshotStore } from "./adapters/frontend/reactive-snapshot-store.js";
import { SurfaceProjector } from "./adapters/frontend/surface-projector.js";
import { UrlRouterSyncAdapter } from "./adapters/frontend/url-router-adapter.js";
import { SkeletonMachine } from "./kernel/skeleton-machine.js";
import type { JsonObj } from "./kernel/skeleton-types.js";
import { generateMermaidDiagrams } from "./linker/diagram-generator.js";
import { compactUsmManifest, isFormulaString } from "./linker/expr-dsl.js";
import {
  compileFromFile,
  verifyI18nCatalogFile,
  verifyRuleLibraryFile,
  verifySeedManifestFile
} from "./linker/index.js";
import {
  startDeclarativeUsmHost,
  verifyHostManifestFile
} from "./declarative-host.js";
import { startUsmWorkbenchServer } from "./serve.js";
import {
  runVerificationSuiteFromFile,
  type VerificationActorSpec
} from "./verifier/verification-runner.js";

export interface CliIo {
  readonly stdout: (msg: string) => void;
  readonly stderr: (msg: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (msg) => console.log(msg),
  stderr: (msg) => console.error(msg)
};

export async function runUsmCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const [command, ...rest] = argv;

  if (!command || command === "--help" || command === "-h") {
    io.stdout(
      [
        "Portloom USM CLI v1.0",
        "Commands:",
        "  usm check <file1.yaml> [file2.yaml ...]                 Validate & prove RuleLibraries, Backend- & FrontendModules",
        "  usm compact <file1.yaml> [file2.yaml ...] [--write]     Compact verbose JsonLogic YAML ASTs into '= ...' formulas",
        "  usm compile <module.yaml> [--yaml] [--out <file>]       Fold YAML + OpenAPI + Rules into ApplicationSkeleton IR",
        "  usm diagram <module.yaml> [--out <diagrams.md>]         Generate Mermaid Statechart & Hexagon Topology diagrams",
        "  usm diff <v1.module.yaml> <v2.module.yaml>              Classify additive vs. breaking changes & emit SQL ALTER DDL",
        "  usm migrate-v1 <v1.openapi.yaml> [--ui <v1.ui.yaml>] [--out-dir <dir>]",
        "  usm verify <suite1.e2e.usm.yaml> [suite2.yaml ...] --backend <be.yaml> [--frontend <fe.yaml>]",
        "  usm host <host.yaml> [--profile <dev|production>] [--port <n>]  Boot zero-code Declarative Hexagon host",
        "  usm serve [--mission] [--port 4321]                     Start live Multi-Module Workbench & Serverless Studio"
      ].join("\n")
    );
    return 0;
  }

  try {
    switch (command) {
      case "check": {
        if (rest.length === 0) {
          io.stderr("Usage: usm check <file1.yaml> [file2.yaml ...]");
          return 1;
        }
        for (const fileArg of rest) {
          const abs = resolve(fileArg);
          const doc = parseYaml(readFileSync(abs, "utf8")) as JsonObj;
          if (doc["kind"] === "RuleLibrary") {
            const lib = verifyRuleLibraryFile(abs);
            const tableCount = Object.keys(lib.decisionTables).length;
            const suffix = tableCount > 0 ? `, ${tableCount} decision tables` : "";
            io.stdout(
              `OK [RuleLibrary] ${lib.library}@${lib.version} (${Object.keys(lib.rules).length} rules${suffix} verified)`
            );
          } else if (doc["kind"] === "I18nCatalog") {
            const cat = verifyI18nCatalogFile(abs);
            io.stdout(
              `OK [I18nCatalog] ${cat.catalog} (${cat.locales.length} locales [${cat.locales.join(", ")}], ${cat.totalCatalogKeyCount} keys / ${cat.requiredKeyCount} required verified across ${cat.moduleIds.length} module(s))`
            );
          } else if (doc["kind"] === "SeedManifest") {
            const seedMan = verifySeedManifestFile(abs);
            io.stdout(
              `OK [SeedManifest] ${seedMan.manifest}@${seedMan.version} (${seedMan.entries.length} canonical SHA-256 seed file(s) verified)`
            );
          } else if (doc["kind"] === "HostManifest") {
            const hostMan = verifyHostManifestFile(abs);
            io.stdout(
              `OK [HostManifest] ${hostMan.host} (${hostMan.profileNames.length} profile(s) [${hostMan.profileNames.join(", ")}], ${hostMan.backendSkeletons.length} backend(s)${hostMan.frontendSkeleton ? ", 1 frontend" : ""} verified)`
            );
          } else {
            const skel = compileFromFile(abs);
            io.stdout(
              `OK [${skel.kind}] ${skel.moduleId} (hash=${skel.sourceHash.slice(0, 12)})`
            );
          }
        }
        return 0;
      }

      case "compact": {
        const writeInPlace = rest.includes("--write");
        const maxLineIdx = rest.indexOf("--max-line");
        const maxLine =
          maxLineIdx >= 0 && rest[maxLineIdx + 1]
            ? Math.max(40, Number(rest[maxLineIdx + 1]) || 140)
            : 140;
        const files = rest.filter(
          (arg, idx) => !arg.startsWith("--") && (maxLineIdx < 0 || idx !== maxLineIdx + 1)
        );
        if (files.length === 0) {
          io.stderr("Usage: usm compact <file1.yaml> [file2.yaml ...] [--write] [--max-line <n>]");
          return 1;
        }
        for (const fileArg of files) {
          const abs = resolve(fileArg);
          const originalYaml = readFileSync(abs, "utf8");
          const beforeLines = originalYaml.split(/\r?\n/).length;
          const yamlDoc = parseDocument(originalYaml);
          const plain = yamlDoc.toJS({ maxAliasCount: -1 }) as JsonObj;
          const { compacted, convertedCount } = compactUsmManifest(plain, maxLine);
          applyCompactedExpressionsToYamlAst(yamlDoc.contents, compacted);
          const nextYaml = yamlDoc.toString({ lineWidth: 0 });
          const afterLines = nextYaml.split(/\r?\n/).length;
          if (writeInPlace) {
            if (afterLines <= beforeLines) {
              writeFileSync(abs, nextYaml, "utf8");
              io.stdout(
                `COMPACTED [${String(plain["kind"] ?? "YAML")}] ${fileArg}: ${convertedCount} expression(s), ${beforeLines} -> ${afterLines} lines`
              );
            } else {
              io.stdout(
                `KEPT [${String(plain["kind"] ?? "YAML")}] ${fileArg}: already optimal (${beforeLines} lines)`
              );
            }
          } else {
            io.stdout(nextYaml);
          }
        }
        return 0;
      }

      case "compile": {
        const modFile = rest[0];
        if (!modFile) {
          io.stderr("Usage: usm compile <module.yaml> [--yaml] [--out <file>]");
          return 1;
        }
        const skel = compileFromFile(resolve(modFile));
        const outIdx = rest.indexOf("--out");
        const outTarget = outIdx >= 0 ? rest[outIdx + 1] : undefined;
        const asYaml =
          rest.includes("--yaml") ||
          (typeof outTarget === "string" && /\.ya?ml$/i.test(outTarget));
        const serialized = asYaml
          ? stringifyYaml(skel, { indent: 2 })
          : JSON.stringify(skel, null, 2);
        if (outTarget) {
          const outPath = resolve(outTarget);
          writeFileSync(outPath, serialized, "utf8");
          io.stdout(`Wrote ApplicationSkeleton to ${outPath}`);
        } else {
          io.stdout(serialized);
        }
        return 0;
      }

      case "diagram": {
        const modFile = rest[0];
        if (!modFile) {
          io.stderr("Usage: usm diagram <module.yaml> [--out <diagrams.md>]");
          return 1;
        }
        const skel = compileFromFile(resolve(modFile));
        const diagrams = generateMermaidDiagrams(skel);
        const outIdx = rest.indexOf("--out");
        if (outIdx >= 0 && rest[outIdx + 1]) {
          const outPath = resolve(rest[outIdx + 1]!);
          writeFileSync(outPath, diagrams.markdownReport, "utf8");
          io.stdout(`Wrote Mermaid diagrams to ${outPath}`);
        } else {
          io.stdout(diagrams.markdownReport);
        }
        return 0;
      }

      case "diff": {
        const [f1, f2] = rest;
        if (!f1 || !f2) {
          io.stderr("Usage: usm diff <v1.module.yaml> <v2.module.yaml>");
          return 1;
        }
        const s1 = compileFromFile(resolve(f1));
        const s2 = compileFromFile(resolve(f2));
        const report = diffApplicationSkeletons(s1, s2);
        io.stdout(JSON.stringify(report, null, 2));
        return report.isBreaking ? 2 : 0;
      }

      case "migrate-v1": {
        const oaFile = rest[0];
        if (!oaFile) {
          io.stderr("Usage: usm migrate-v1 <v1.openapi.yaml> [--ui <v1.ui.yaml>] [--out-dir <dir>]");
          return 1;
        }
        const uiIdx = rest.indexOf("--ui");
        const outDirIdx = rest.indexOf("--out-dir");
        const openApiV1 = parseYaml(readFileSync(resolve(oaFile), "utf8")) as JsonObj;
        const uiPortloomV1 =
          uiIdx >= 0 && rest[uiIdx + 1]
            ? (parseYaml(readFileSync(resolve(rest[uiIdx + 1]!), "utf8")) as JsonObj)
            : undefined;

        const migrated = migratePortloomV1({ openApiV1, uiPortloomV1 });

        if (outDirIdx >= 0 && rest[outDirIdx + 1]) {
          const outDir = resolve(rest[outDirIdx + 1]!);
          mkdirSync(outDir, { recursive: true });
          writeFileSync(
            resolve(outDir, "openapi.clean.yaml"),
            stringifyYaml(migrated.sanitizedOpenApi),
            "utf8"
          );
          for (const [modId, doc] of Object.entries(migrated.backendModules)) {
            writeFileSync(resolve(outDir, `${modId}.backend.yaml`), stringifyYaml(doc), "utf8");
          }
          for (const [modId, doc] of Object.entries(migrated.frontendModules)) {
            writeFileSync(resolve(outDir, `${modId}.frontend.yaml`), stringifyYaml(doc), "utf8");
          }
          io.stdout(
            `Migrated Portloom v1 -> ${Object.keys(migrated.backendModules).length} BackendModule(s), ${Object.keys(migrated.frontendModules).length} FrontendModule(s) in ${outDir}`
          );
          // Ensure dirname is used so linter/tsc keeps import clean
          void dirname(outDir);
        } else {
          io.stdout(JSON.stringify(migrated, null, 2));
        }
        return 0;
      }

      case "verify": {
        const suiteFiles: string[] = [];
        const backendFiles: string[] = [];
        let frontendFile: string | undefined;
        let i18nFile: string | undefined;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--backend" && rest[i + 1]) {
            backendFiles.push(resolve(rest[i + 1]!));
            i += 1;
          } else if (rest[i] === "--frontend" && rest[i + 1]) {
            frontendFile = resolve(rest[i + 1]!);
            i += 1;
          } else if (rest[i] === "--i18n" && rest[i + 1]) {
            i18nFile = resolve(rest[i + 1]!);
            i += 1;
          } else if (rest[i] && !rest[i]!.startsWith("--")) {
            suiteFiles.push(resolve(rest[i]!));
          }
        }
        if (suiteFiles.length === 0) {
          io.stderr(
            "Usage: usm verify <suite1.e2e.usm.yaml> [suite2.yaml ...] --backend <be.yaml> [--frontend <fe.yaml>]"
          );
          return 1;
        }
        if (backendFiles.length === 0) {
          io.stderr("usm verify requires at least one --backend <module.backend.yaml>");
          return 1;
        }

        const verifiedI18n = i18nFile ? verifyI18nCatalogFile(i18nFile) : undefined;
        const resolvedFe = frontendFile ?? backendFiles[0]!;

        for (const suiteFile of suiteFiles) {
          // Start fresh isolated ephemeral server + store + blob vault + kafka + outbox per suite
          let srv: {
            readonly port: number;
            readonly baseUrl: string;
            readonly kafkaBroker: InMemoryKafkaBroker;
            readonly blobStore: BlobClaimCheckPort;
            readonly outbox: TransactionalOutboxEffectAdapter;
            readonly close: () => Promise<void>;
          };

          if (frontendFile) {
            srv = await startUsmWorkbenchServer({
              backendFiles,
              frontendFile,
              port: 0,
              seedDemoData: false
            });
          } else {
            const { GenericOpenApiHttpAdapter } = await import(
              "./adapters/backend/openapi-http-server.js"
            );
            const skel = compileFromFile(backendFiles[0]!);
            const db = new DatabaseSync(":memory:");
            for (const ddl of generateSchemaDdl(skel)) db.exec(ddl);
            const ctx = new NodeBackendContextAdapter();
            const outbox = new TransactionalOutboxEffectAdapter(db);
            const blobStore = new InMemoryBlobClaimCheckAdapter({
              signingSecret: "usm-verify-ephemeral-signing-secret"
            });
            const kafkaBroker = new InMemoryKafkaBroker(2);
            const docEffects = new BackendDocumentEffectAdapter(skel, blobStore);
            const effects = new SqliteBackendLifecycleEffectAdapter(
              db,
              outbox,
              undefined,
              docEffects
            );
            const uow = new SqliteUnitOfWorkAdapter(db);
            const machine = new SkeletonMachine(skel, {
              store: new GenericSqliteJsonStoreAdapter(db, skel),
              uow,
              effects,
              context: ctx,
              extensions: new MapExtensionAdapter()
            });
            if (Object.keys(skel.adapterPlans.kafkaProducers ?? {}).length > 0) {
              const outboxProducer = new GenericOpenApiKafkaOutboxProducerAdapter(
                db,
                skel,
                kafkaBroker
              );
              uow.addAfterCommitHook(async () => {
                await outboxProducer.publishPendingOutbox(new Date().toISOString(), (topic) =>
                  kafkaBroker.hasSubscribersForTopic(topic)
                );
              });
            }
            let kafkaConsumer: GenericOpenApiKafkaConsumerAdapter | undefined;
            if ((skel.adapterPlans.kafkaConsumers?.length ?? 0) > 0) {
              kafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, ctx, {
                dltProducer: kafkaBroker
              });
              await kafkaConsumer.start(kafkaBroker);
            }
            const http = new GenericOpenApiHttpAdapter(machine, ctx, {
              blobStore,
              maxBodyBytes: 16 * 1024 * 1024,
              onDocumentStaged: async (ref, rawBytes) => {
                if (ref.scanStatus !== "PENDING_SCAN" || !blobStore.updateScanStatus) return;
                const textSample = Buffer.from(rawBytes.slice(0, 512)).toString("utf8");
                const isEicar = textSample.includes("EICAR");
                await blobStore.updateScanStatus(ref.blobId, {
                  scanStatus: isEicar ? "QUARANTINED" : "CLEAN",
                  ...(isEicar
                    ? {}
                    : { extractedMeta: { scanner: "usm-verify-av", verified: true } })
                });
              }
            });
            const started = await http.listen(0, "127.0.0.1");
            srv = {
              port: started.port,
              baseUrl: started.baseUrl,
              kafkaBroker,
              blobStore,
              outbox,
              close: async () => {
                if (kafkaConsumer) await kafkaConsumer.stop();
                await http.close();
                db.close();
              }
            };
          }

          try {
            let activeActor: VerificationActorSpec = {
              subject: "cli-verifier",
              roles: []
            };
            let activeLocale = verifiedI18n?.defaultLocale ?? "de";
            const headerFor = (actor: VerificationActorSpec): Record<string, string> => ({
              "x-usm-subject": actor.subject,
              "x-usm-roles": actor.roles.join(","),
              "accept-language": activeLocale,
              ...(actor.tenantId ? { "x-usm-tenant": actor.tenantId } : {}),
              ...(actor.claims ? { "x-usm-claims": JSON.stringify(actor.claims) } : {})
            });

            const suiteDoc = parseYaml(readFileSync(suiteFile, "utf8")) as JsonObj;
            const baseUrls: Record<string, string> = {};
            for (const alias of Object.keys((suiteDoc["contracts"] as JsonObj | undefined) ?? {})) {
              baseUrls[alias] = srv.baseUrl;
            }

            let mcpAdapter: UsmMcpAgentAdapter | undefined;
            let routerToDispose: UrlRouterSyncAdapter | undefined;

            if (frontendFile) {
              const feSkel = compileFromFile(resolvedFe);
              for (const call of Object.values(feSkel.adapterPlans.openapiCalls ?? {})) {
                baseUrls[call.contractAlias] = srv.baseUrl;
              }
              const uiStore = new ReactiveSnapshotStore();
              const uiCtx = new DeterministicContextAdapter();
              const fetchAd = new GenericOpenApiFetchAdapter(feSkel, uiStore, {
                baseUrls,
                getHeaders: () => headerFor(activeActor)
              });
              const feMachine = new SkeletonMachine(feSkel, {
                store: uiStore,
                uow: uiStore,
                effects: fetchAd,
                context: uiCtx,
                extensions: new MapExtensionAdapter()
              });
              routerToDispose = new UrlRouterSyncAdapter(feMachine, uiStore);
              const projector = new SurfaceProjector(feSkel, uiStore, uiCtx);
              mcpAdapter = new UsmMcpAgentAdapter({
                skeleton: feSkel,
                machine: feMachine,
                store: uiStore,
                router: routerToDispose,
                projector,
                effects: fetchAd,
                ...(verifiedI18n
                  ? {
                      i18nCatalogs: verifiedI18n.messages,
                      defaultLocale: verifiedI18n.defaultLocale
                    }
                  : {}),
                onLocaleChange: (loc) => {
                  activeLocale = loc;
                }
              });
            }

            const report = await runVerificationSuiteFromFile(suiteFile, {
              baseUrls,
              authHeaderForActor: headerFor,
              mcpAdapter,
              setActiveFrontendActor: (a) => {
                activeActor = a;
              },
              publishMessages: async (messages) => {
                await srv.kafkaBroker.sendBatch(messages);
              },
              readOutbox: () => srv.outbox.readPendingOutbox(),
              deleteBlob: async (blobId) => {
                await srv.blobStore.deleteBlob(blobId);
              }
            });
            routerToDispose?.dispose();

            const totalSteps = report.scenarios.reduce((s, sc) => s + sc.stepsExecuted, 0);
            io.stdout(
              `PASS [VerificationSuite] ${report.suite}: ${report.scenarios.length} scenario(s), ${totalSteps} steps verified`
            );
          } finally {
            await srv.close();
          }
        }
        return 0;
      }

      case "host": {
        const hostFile = rest.find((a, idx) => {
          if (a.startsWith("--")) return false;
          const prev = idx > 0 ? rest[idx - 1] : undefined;
          return prev !== "--profile" && prev !== "--port" && prev !== "--host";
        });
        if (!hostFile) {
          io.stderr(
            "Usage: usm host <host.yaml> [--profile <name>] [--port <number>] [--host <address>]"
          );
          return 1;
        }
        const profIdx = rest.indexOf("--profile");
        const profile = profIdx >= 0 && rest[profIdx + 1] ? rest[profIdx + 1] : undefined;
        const portIdx = rest.indexOf("--port");
        const port = portIdx >= 0 && rest[portIdx + 1] ? Number(rest[portIdx + 1]) : undefined;
        const hostIdx = rest.indexOf("--host");
        const host = hostIdx >= 0 && rest[hostIdx + 1] ? rest[hostIdx + 1] : undefined;

        const started = await startDeclarativeUsmHost(resolve(hostFile), {
          ...(profile ? { profile } : {}),
          ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
          ...(host ? { host } : {})
        });
        io.stdout(
          `USM Declarative Host '${started.hostId}' [profile=${started.profile}, mode=${started.mode}] live at ${started.baseUrl}`
        );
        if (started.mode === "workbench") {
          io.stdout(`  Workbench & Inspector : ${started.baseUrl}/`);
          io.stdout(`  Live YAML Studio      : ${started.baseUrl}/studio`);
        }
        return 0;
      }

      case "serve": {
        const examplesDir = resolve(
          fileURLToPath(new URL(".", import.meta.url)),
          "../../../docs/usm-architecture/examples"
        );
        const useMission = rest.includes("--mission");
        const missionDir = resolve(examplesDir, "golden-mission");
        const portIdx = rest.indexOf("--port");
        const port = portIdx >= 0 ? Number(rest[portIdx + 1]) : 4321;
        const srv = await startUsmWorkbenchServer({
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
        });
        io.stdout(`USM Live Workbench running at ${srv.baseUrl}`);
        return 0;
      }

      default:
        io.stderr(`Unknown USM command '${command}'. Run 'usm --help' for usage.`);
        return 1;
    }
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function createFormulaScalarNode(formula: string): Scalar {
  const sc = new Scalar(formula);
  if (formula.includes("\n")) {
    sc.type = Scalar.BLOCK_LITERAL;
  }
  return sc;
}

function applyCompactedExpressionsToYamlAst(yamlNode: unknown, compactedVal: unknown): void {
  if (!yamlNode || isAlias(yamlNode)) return;

  if (isMap(yamlNode) && compactedVal && typeof compactedVal === "object" && !Array.isArray(compactedVal)) {
    const rec = compactedVal as Readonly<Record<string, unknown>>;
    for (const pair of yamlNode.items) {
      if (!isScalar(pair.key)) continue;
      const keyStr = String(pair.key.value ?? "");
      if (!Object.hasOwn(rec, keyStr)) continue;
      const nextChild = rec[keyStr];
      if (typeof nextChild === "string" && isFormulaString(nextChild) && !isScalar(pair.value)) {
        // If parent map was flow-style `{ ... }` and formula is multi-line, switch parent map to block style so `|-` renders validly
        if (yamlNode.flow && nextChild.includes("\n")) {
          yamlNode.flow = false;
        }
        pair.value = createFormulaScalarNode(nextChild);
      } else {
        applyCompactedExpressionsToYamlAst(pair.value, nextChild);
      }
    }
    return;
  }

  if (isSeq(yamlNode) && Array.isArray(compactedVal)) {
    const len = Math.min(yamlNode.items.length, compactedVal.length);
    for (let i = 0; i < len; i++) {
      const childNode = yamlNode.items[i];
      if (isAlias(childNode)) continue;
      const nextChild = compactedVal[i];
      if (typeof nextChild === "string" && isFormulaString(nextChild) && !isScalar(childNode)) {
        if (yamlNode.flow && nextChild.includes("\n")) {
          yamlNode.flow = false;
        }
        yamlNode.items[i] = createFormulaScalarNode(nextChild);
      } else {
        applyCompactedExpressionsToYamlAst(childNode, nextChild);
      }
    }
  }
}

const isDirectMain =
  process.argv[1] &&
  normalize(resolve(process.argv[1])) === normalize(fileURLToPath(import.meta.url));

if (isDirectMain) {
  runUsmCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exit(code);
  });
}
