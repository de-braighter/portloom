import { PortloomHttpServer, type ServerConfig } from "../httpserver/server.js";
import type { SpecDocument } from "../spec/model.js";
import { parseSpecFile } from "../spec/parser.js";
import { SqlPersistenceAdapter } from "../sqlstore/adapter.js";
import { ensureSchema, resetTables } from "../sqlstore/ddl.js";
import { openDatabase } from "../sqlstore/dialect.js";
import { SqlInboxStore, SqlOutboxStore, SqlTimerStore, SqlUnitOfWork } from "../sqlstore/stores.js";
import { TestControlServer } from "../testcontrol/server.js";
import { validateDocument } from "../validator/validator.js";
import { Engine } from "./executor.js";
import { HookRegistry, type GuardFn } from "./hooks.js";
import { MutableControlClock, type Clock, type HttpBindingInvoker, type PersistencePort } from "./ports.js";

interface RuntimeOptions {
  document: SpecDocument;
  hooks: HookRegistry;
  clock: Clock;
  databaseDriver?: string;
  databasePath?: string;
  httpInvoker?: HttpBindingInvoker;
  serverConfig?: ServerConfig;
}

/** Assembles a SQL-backed runtime; callers choose its clock, transport and host lifecycle. */
export async function assembleSqlRuntime(options: RuntimeOptions) {
  const { document, hooks, clock } = options;
  const report = validateDocument(document);
  if (!report.isValid()) throw new Error(`spec validation failed:\n${report.format()}`);
  hooks.validateAgainst(document);
  const database = openDatabase(options.databaseDriver ?? "sqlite", options.databasePath ?? ":memory:");
  try {
    await ensureSchema(database, document);
    const persistence = new Map<string, PersistencePort>();
    for (const slice of document.extension.slices.values()) {
      if (slice.relational) persistence.set(slice.name, new SqlPersistenceAdapter(database, document, slice));
    }
    const engine = new Engine({
      document, hooks, clock, persistence,
      unitOfWork: new SqlUnitOfWork(database),
      outbox: new SqlOutboxStore(database),
      inbox: new SqlInboxStore(database, () => clock.now()),
      timers: new SqlTimerStore(database),
      httpInvoker: options.httpInvoker,
    });
    return {
      engine,
      server: new PortloomHttpServer(engine, options.serverConfig),
      reset: () => resetTables(database, document),
      close: () => database.close(),
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}

export interface ApplicationOptions extends Omit<RuntimeOptions, "document" | "clock" | "hooks"> {
  specPath: string;
  hooks?: HookRegistry | { guards?: Record<string, GuardFn> };
  realtime?: boolean;
}

export interface Application {
  fetch(request: Request): Promise<Response>;
  advanceHours(hours: number): Promise<void>;
  close(): Promise<void>;
}

/** Local application host with serialised requests and a controlled or real-time clock. */
export async function createApplication(options: ApplicationOptions): Promise<Application> {
  const hooks = options.hooks instanceof HookRegistry ? options.hooks : new HookRegistry();
  if (!(options.hooks instanceof HookRegistry)) {
    for (const [name, fn] of Object.entries(options.hooks?.guards ?? {})) hooks.registerGuard(name, fn);
  }
  const clock = new MutableControlClock();
  const runtime = await assembleSqlRuntime({ ...options, document: parseSpecFile(options.specPath), hooks, clock });
  const control = new TestControlServer(runtime.engine, clock, runtime.reset);
  let queued: Promise<unknown> = Promise.resolve();
  let closing: Promise<void> | undefined;
  let lastTick = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new Error("application is closed"));
    const next = queued.then(task);
    queued = next.catch(() => undefined);
    return next;
  }

  async function advance(duration: string): Promise<void> {
    const response = await control.fetch(new Request("http://local/__portloom/clock/advance", {
      method: "POST", body: JSON.stringify({ duration }),
    }));
    if (!response.ok) throw new Error(await response.text());
  }

  function schedule(): void {
    if (closing || !options.realtime) return;
    timer = setTimeout(() => {
      enqueue(async () => {
        const now = performance.now();
        const seconds = Math.floor(now - lastTick) / 1000;
        if (seconds > 0) await advance(`PT${seconds}S`);
        lastTick = now;
      }).catch(error => console.error("background worker error:", error)).finally(schedule);
    }, 250);
    timer.unref?.();
  }

  schedule();
  return {
    fetch: request => enqueue(() => runtime.server.fetch(request)),
    advanceHours: hours => enqueue(() => {
      if (!Number.isSafeInteger(hours) || hours < 0) throw new Error("hours must be a non-negative integer");
      return advance(`PT${hours}H`);
    }),
    close() {
      if (!closing) {
        clearTimeout(timer);
        closing = queued.then(() => runtime.close());
      }
      return closing;
    },
  };
}
