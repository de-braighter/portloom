#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, normalize, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { SqliteBackendLifecycleEffectAdapter } from "./adapters/backend/event-and-timer-worker.js";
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
import { compileFromFile, verifyRuleLibraryFile } from "./linker/index.js";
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
        "  usm compile <module.yaml> [--yaml] [--out <file>]       Fold YAML + OpenAPI + Rules into ApplicationSkeleton IR",
        "  usm diagram <module.yaml> [--out <diagrams.md>]         Generate Mermaid Statechart & Hexagon Topology diagrams",
        "  usm diff <v1.module.yaml> <v2.module.yaml>              Classify additive vs. breaking changes & emit SQL ALTER DDL",
        "  usm migrate-v1 <v1.openapi.yaml> [--ui <v1.ui.yaml>] [--out-dir <dir>]",
        "  usm verify <suite.e2e.usm.yaml> --backend <be.yaml> [--frontend <fe.yaml>]",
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
          } else {
            const skel = compileFromFile(abs);
            io.stdout(
              `OK [${skel.kind}] ${skel.moduleId} (hash=${skel.sourceHash.slice(0, 12)})`
            );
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
        const suiteFile = rest[0];
        if (!suiteFile) {
          io.stderr(
            "Usage: usm verify <suite.e2e.usm.yaml> --backend <be.yaml> [--frontend <fe.yaml>]"
          );
          return 1;
        }
        const backendFiles: string[] = [];
        let frontendFile: string | undefined;
        for (let i = 1; i < rest.length; i++) {
          if (rest[i] === "--backend" && rest[i + 1]) {
            backendFiles.push(resolve(rest[i + 1]!));
            i += 1;
          } else if (rest[i] === "--frontend" && rest[i + 1]) {
            frontendFile = resolve(rest[i + 1]!);
            i += 1;
          }
        }
        if (backendFiles.length === 0) {
          io.stderr("usm verify requires at least one --backend <module.backend.yaml>");
          return 1;
        }

        // Start ephemeral backend workbench (or single backend HTTP server) without demo seed pollution
        const resolvedFe = frontendFile ?? backendFiles[0]!;
        let srv: {
          readonly port: number;
          readonly baseUrl: string;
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
          // Pure backend mode using temporary db & GenericOpenApiHttpAdapter
          const { GenericOpenApiHttpAdapter } = await import(
            "./adapters/backend/openapi-http-server.js"
          );
          const skel = compileFromFile(backendFiles[0]!);
          const db = new DatabaseSync(":memory:");
          for (const ddl of generateSchemaDdl(skel)) db.exec(ddl);
          const ctx = new NodeBackendContextAdapter();
          const outbox = new TransactionalOutboxEffectAdapter(db);
          const effects = new SqliteBackendLifecycleEffectAdapter(db, outbox);
          const machine = new SkeletonMachine(skel, {
            store: new GenericSqliteJsonStoreAdapter(db, skel),
            uow: new SqliteUnitOfWorkAdapter(db),
            effects,
            context: ctx,
            extensions: new MapExtensionAdapter()
          });
          const http = new GenericOpenApiHttpAdapter(machine, ctx);
          const started = await http.listen(0, "127.0.0.1");
          srv = {
            port: started.port,
            baseUrl: started.baseUrl,
            close: async () => {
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
          const headerFor = (actor: VerificationActorSpec): Record<string, string> => ({
            "x-usm-subject": actor.subject,
            "x-usm-roles": actor.roles.join(","),
            ...(actor.tenantId ? { "x-usm-tenant": actor.tenantId } : {})
          });

          const suiteDoc = parseYaml(readFileSync(resolve(suiteFile), "utf8")) as JsonObj;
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
              effects: fetchAd
            });
          }

          const report = await runVerificationSuiteFromFile(resolve(suiteFile), {
            baseUrls,
            authHeaderForActor: headerFor,
            mcpAdapter,
            setActiveFrontendActor: (a) => {
              activeActor = a;
            }
          });
          routerToDispose?.dispose();

          const totalSteps = report.scenarios.reduce((s, sc) => s + sc.stepsExecuted, 0);
          io.stdout(
            `PASS [VerificationSuite] ${report.suite}: ${report.scenarios.length} scenario(s), ${totalSteps} steps verified`
          );
          return 0;
        } finally {
          await srv.close();
        }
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

const isDirectMain =
  process.argv[1] &&
  normalize(resolve(process.argv[1])) === normalize(fileURLToPath(import.meta.url));

if (isDirectMain) {
  runUsmCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exit(code);
  });
}
