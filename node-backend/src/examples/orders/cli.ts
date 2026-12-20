import { resolve } from "node:path";
import { listenFetchServer, PortloomHttpServer } from "../../httpserver/server.js";
import { SubscriptionDispatcher, TimerDispatcher } from "../../runtime/dispatchers.js";
import { Engine } from "../../runtime/executor.js";
import { HookRegistry } from "../../runtime/hooks.js";
import { FetchHttpBindingInvoker } from "../../runtime/http-binding.js";
import {
  MutableControlClock,
  RealClock,
  type Clock,
  type HttpBindingInvoker,
  type PersistencePort,
} from "../../runtime/ports.js";
import { parseSpecFile } from "../../spec/parser.js";
import { SqlPersistenceAdapter } from "../../sqlstore/adapter.js";
import { ensureSchema, resetTables } from "../../sqlstore/ddl.js";
import { openDatabase } from "../../sqlstore/dialect.js";
import {
  SqlInboxStore,
  SqlOutboxStore,
  SqlTimerStore,
  SqlUnitOfWork,
} from "../../sqlstore/stores.js";
import { TestControlServer } from "../../testcontrol/server.js";
import { validateDocument } from "../../validator/validator.js";
import { DemoHttpBindingInvoker, registerDemoRoutes, seedDemoOrders } from "./demo.js";
import { registerHooks } from "./generated/wiring.js";
import { moneyWireConverter } from "./money-wire-converter.js";
import { orderApprovalDecider } from "./order-approval-decider.js";
import { orderNotEmptyGuard } from "./order-not-empty-guard.js";

interface CliConfig {
  specPath: string;
  addr: string;
  dbDriver: string;
  dbDsn: string;
  testControl: boolean;
  testControlHost: string;
  testControlPort: number;
  security: boolean;
  demoAuth: boolean;
  backgroundWorker: boolean;
  jwksUrl: string;
  hmacSecret: string;
  customerUrl: string;
  scoringUrl: string;
  corsOrigin: string;
}

function parseCliArgs(argv: string[]): CliConfig {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i] ?? "";
    if (!raw.startsWith("-")) continue;
    const stripped = raw.replace(/^-+/, "");
    const eqIdx = stripped.indexOf("=");
    if (eqIdx > 0) {
      flags.set(stripped.slice(0, eqIdx), stripped.slice(eqIdx + 1));
    } else if (i + 1 < argv.length && !(argv[i + 1] ?? "").startsWith("-")) {
      flags.set(stripped, argv[i + 1] ?? "");
      i++;
    } else {
      flags.set(stripped, "true");
    }
  }

  const getStr = (flag: string, env: string, def: string): string =>
    flags.get(flag) ?? (process.env[env]?.trim() || def);
  const getBool = (flag: string, env: string, def: boolean): boolean => {
    const raw = flags.get(flag) ?? process.env[env]?.trim();
    if (!raw) return def;
    return ["true", "1", "yes", "on"].includes(raw.toLowerCase());
  };
  const getInt = (flag: string, env: string, def: number): number => {
    const raw = flags.get(flag) ?? process.env[env]?.trim();
    if (!raw) return def;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : def;
  };

  let addr = getStr("addr", "LISTEN_ADDR", "127.0.0.1:8080");
  const portEnv = process.env.PORT?.trim();
  if (portEnv && !flags.has("addr") && !process.env.LISTEN_ADDR?.trim()) {
    addr = `127.0.0.1:${portEnv.replace(/^:/, "")}`;
  }

  const testControl = getBool("test-control", "TEST_CONTROL_ENABLED", false);
  const backgroundWorker = getBool("background-worker", "BACKGROUND_WORKER_ENABLED", !testControl);

  return {
    specPath: getStr(
      "spec",
      "SPEC_PATH",
      resolve("../portloom-example-orders/src/main/resources/orders.openapi.yaml"),
    ),
    addr,
    dbDriver: getStr("db-driver", "DB_DRIVER", "sqlite"),
    dbDsn: getStr("db-dsn", "DB_DSN", ":memory:"),
    testControl,
    testControlHost: getStr("test-control-host", "TEST_CONTROL_HOST", "127.0.0.1"),
    testControlPort: getInt("test-control-port", "TEST_CONTROL_PORT", 0),
    security: getBool("security", "SECURITY_ENABLED", false),
    demoAuth: getBool("demo-auth", "DEMO_AUTH_ENABLED", false),
    backgroundWorker,
    jwksUrl: getStr("jwks-url", "JWKS_URL", ""),
    hmacSecret: getStr("hmac-secret", "HMAC_SECRET", ""),
    customerUrl: getStr("customer-url", "UPSTREAM_CUSTOMER_SERVICE_URL", ""),
    scoringUrl: getStr("scoring-url", "UPSTREAM_SCORING_PARTNER_URL", ""),
    corsOrigin: getStr("cors-origin", "CORS_ORIGIN", "http://localhost:4200"),
  };
}

function parseListenAddr(addr: string): { host: string; port: number } {
  const trimmed = addr.trim();
  if (trimmed.startsWith(":")) {
    return { host: "0.0.0.0", port: Number.parseInt(trimmed.slice(1), 10) || 0 };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx === -1) {
    return { host: "127.0.0.1", port: Number.parseInt(trimmed, 10) || 0 };
  }
  const host = trimmed.slice(0, colonIdx) || "0.0.0.0";
  const port = Number.parseInt(trimmed.slice(colonIdx + 1), 10);
  return { host, port: Number.isFinite(port) ? port : 0 };
}

function startBackgroundWorker(engine: Engine): () => Promise<void> {
  const subDispatcher = new SubscriptionDispatcher(engine);
  const timerDispatcher = new TimerDispatcher(engine);
  let stopped = false;
  let timerHandle: NodeJS.Timeout | null = null;
  let activeTick: Promise<void> = Promise.resolve();

  const drainOutbox = async (): Promise<void> => {
    if (!engine.outbox) return;
    for (let i = 0; i < 64 && !stopped; i++) {
      const pending = await engine.outbox.pending();
      if (pending.length === 0) return;
      for (const msg of pending) {
        if (stopped) return;
        await engine.outbox.markPublished(msg.envelope.eventId);
        await subDispatcher.dispatch(msg.envelope);
      }
    }
  };

  const scheduleNext = (): void => {
    if (stopped) return;
    timerHandle = setTimeout(() => {
      activeTick = (async () => {
        if (stopped) return;
        try {
          await drainOutbox();
          const fired = await timerDispatcher.fireDueTimers(engine.clock.now());
          if (fired.length > 0 && !stopped) {
            await drainOutbox();
          }
        } catch (err) {
          console.error(
            "background worker error:",
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          scheduleNext();
        }
      })();
    }, 250);
    timerHandle.unref?.();
  };

  scheduleNext();

  return async () => {
    stopped = true;
    if (timerHandle) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
    await activeTick.catch(() => undefined);
  };
}

async function main(): Promise<void> {
  const cfg = parseCliArgs(process.argv.slice(2));
  const doc = parseSpecFile(cfg.specPath);
  const report = validateDocument(doc);
  if (!report.isValid()) {
    throw new Error(`spec validation failed:\n${report.format()}`);
  }

  const hooks = new HookRegistry();
  registerHooks(hooks, {
    moneyWireConverter,
    orderNotEmptyGuard,
    orderApprovalDecider,
  });
  hooks.validateAgainst(doc);

  const db = openDatabase(cfg.dbDriver, cfg.dbDsn);
  await ensureSchema(db, doc);

  let clock: Clock = new RealClock();
  let mutableClock: MutableControlClock | null = null;
  if (cfg.testControl) {
    mutableClock = new MutableControlClock();
    clock = mutableClock;
  }

  const persistence = new Map<string, PersistencePort>();
  for (const slName of doc.extension.sliceOrder) {
    const sl = doc.extension.slices.get(slName);
    if (sl?.relational) {
      persistence.set(sl.name, new SqlPersistenceAdapter(db, doc, sl));
    }
  }

  const invoker: HttpBindingInvoker =
    cfg.customerUrl || cfg.scoringUrl
      ? new FetchHttpBindingInvoker(doc, {
          customerService: { baseUrl: cfg.customerUrl },
          scoringPartner: { baseUrl: cfg.scoringUrl },
        })
      : new DemoHttpBindingInvoker();

  const engine = new Engine({
    document: doc,
    hooks,
    clock,
    unitOfWork: new SqlUnitOfWork(db),
    outbox: new SqlOutboxStore(db),
    inbox: new SqlInboxStore(db, () => clock.now()),
    timers: new SqlTimerStore(db),
    httpInvoker: invoker,
    persistence,
  });

  if (!cfg.testControl) {
    await seedDemoOrders(engine);
  }

  const httpServer = new PortloomHttpServer(engine, {
    openApiPath: "/openapi.json",
    corsOrigin: cfg.corsOrigin,
    security: {
      enabled: cfg.security,
      jwksUrl: cfg.jwksUrl,
      hmacSecret: cfg.hmacSecret,
    },
  });
  registerDemoRoutes(httpServer, { demoAuth: cfg.demoAuth });

  if (!cfg.security) {
    process.stderr.write(
      "PORTLOOM WARNING: security disabled (insecure demo mode) - all operations are anonymous and tenant isolation is off. Do not expose this process.\n",
    );
  }

  let ctrlServer: TestControlServer | null = null;
  if (cfg.testControl && mutableClock) {
    ctrlServer = new TestControlServer(engine, mutableClock, () => resetTables(db, doc));
    const ctrlUrl = await ctrlServer.start(cfg.testControlHost, cfg.testControlPort);
    process.stdout.write(`PORTLOOM_CONTROL_URL=${ctrlUrl}\n`);
  }

  const stopWorker =
    cfg.backgroundWorker && !cfg.testControl ? startBackgroundWorker(engine) : null;

  const listen = parseListenAddr(cfg.addr);
  const bound = await listenFetchServer((req) => httpServer.fetch(req), listen.host, listen.port);
  process.stdout.write(`PORTLOOM_HTTP_URL=${bound.baseUrl}\n`);
  process.stderr.write(
    `orders-node listening on ${bound.baseUrl} (driver=${cfg.dbDriver}, security=${cfg.security}, testControl=${cfg.testControl})\n`,
  );

  const shutdown = async () => {
    if (stopWorker) {
      await stopWorker().catch(() => undefined);
    }
    await bound.close().catch(() => undefined);
    if (ctrlServer) {
      await ctrlServer.close().catch(() => undefined);
    }
    await db.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`orders-node fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
