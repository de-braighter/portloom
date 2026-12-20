import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import pg from "pg";

// Return PostgreSQL TIMESTAMP WITHOUT TIME ZONE (OID 1114) as raw string
// so local machine timezone offsets never corrupt UTC timestamps.
pg.types.setTypeParser(1114, (raw: string) => raw);

export type SqlDialectKind = "postgres" | "sqlite";

export type SqlRow = Record<string, unknown>;

export interface SqlExecResult {
  rowCount: number;
}

export interface SqlExecutor {
  query(sql: string, values?: unknown[]): Promise<SqlRow[]>;
  exec(sql: string, values?: unknown[]): Promise<SqlExecResult>;
}

export interface SqlDatabase extends SqlExecutor {
  readonly dialect: SqlDialectKind;
  placeholder(index: number): string;
  timestampParam(instant: Date): string;
  boolParam(value: boolean): boolean | number;
  runInTx<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function formatTimestampParam(dialect: SqlDialectKind, instant: Date): string {
  const iso = instant.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ
  if (dialect === "sqlite") {
    return iso.replace("Z", "000Z");
  }
  // Portable text timestamp matching Go pgx simple protocol on PostgreSQL & H2 PgServer.
  return iso.replace("T", " ").replace("Z", "000");
}

export function parseSqlTimestamp(raw: unknown): Date {
  if (raw instanceof Date) {
    return new Date(raw.getTime());
  }
  if (typeof raw !== "string") {
    if (raw instanceof Uint8Array) {
      return parseSqlTimestamp(new TextDecoder().decode(raw));
    }
    return new Date(0);
  }
  const trimmed = raw.trim();
  if (!trimmed) return new Date(0);
  // Normalize "YYYY-MM-DD HH:MM:SS(.ffffff)" (without offset) as UTC.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    const [datePart, timePart] = trimmed.split(" ");
    const normalized = `${datePart}T${timePart}Z`;
    const parsed = new Date(normalized);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

export function parseSqlBool(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "bigint") return raw !== 0n;
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    return norm === "true" || norm === "t" || norm === "1";
  }
  if (raw instanceof Uint8Array) {
    return parseSqlBool(new TextDecoder().decode(raw));
  }
  return false;
}

export function parseSqlInt(raw: unknown): number {
  if (typeof raw === "number") return Math.trunc(raw);
  if (typeof raw === "bigint") return Number(raw);
  if (typeof raw === "string") {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

class PgSqlDatabase implements SqlDatabase {
  public readonly dialect: SqlDialectKind = "postgres";
  private readonly pool: pg.Pool;
  private readonly txStorage = new AsyncLocalStorage<pg.PoolClient>();

  public constructor(dsn: string) {
    const disableSsl = dsn.toLowerCase().includes("sslmode=disable");
    const cleanDsn = disableSsl ? dsn.replace(/([?&])sslmode=disable(&|$)/i, (_m, p1, p2) => (p2 === "&" ? p1 : "")) : dsn;
    let poolConfig: pg.PoolConfig;
    try {
      const parsed = new URL(cleanDsn);
      const explicitPassword = decodeURIComponent(parsed.password);
      // Do not pass `connectionString` when URL parsing succeeds: `node-pg` treats an empty string
      // password in `connectionString` as falsy and falls back to ambient `process.env.PGPASSWORD`
      // (e.g. `PGPASSWORD=root` pre-set on GitHub Actions `windows-latest` runners).
      poolConfig = {
        host: parsed.hostname || "127.0.0.1",
        port: parsed.port ? Number.parseInt(parsed.port, 10) : 5432,
        user: decodeURIComponent(parsed.username),
        password: () => explicitPassword,
        database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
        ssl: disableSsl ? false : undefined,
        max: 4,
        connectionTimeoutMillis: 10000,
      };
    } catch {
      poolConfig = {
        connectionString: cleanDsn,
        ssl: disableSsl ? false : undefined,
        max: 4,
        connectionTimeoutMillis: 10000,
      };
    }
    this.pool = new pg.Pool(poolConfig);
    this.pool.on("error", () => {
      // Prevent idle client socket resets from crashing the process; broken clients are evicted by pg-pool.
    });
  }

  private static isTransientDisconnect(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return (
      msg.includes("Connection terminated unexpectedly") ||
      msg.includes("ECONNRESET") ||
      msg.includes("Connection ended unexpectedly")
    );
  }

  private async runPoolQuery(sql: string, values: unknown[]): Promise<pg.QueryResult> {
    const txClient = this.txStorage.getStore();
    const params = normalizePgParams(values);
    if (txClient) {
      return txClient.query({ text: sql, values: params });
    }
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        // Never pass a statement `name` so H2 PgServer and PostgreSQL use unnamed statements.
        return await this.pool.query({ text: sql, values: params });
      } catch (err) {
        lastErr = err;
        if (!PgSqlDatabase.isTransientDisconnect(err) || attempt === 4) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 150 * attempt));
      }
    }
    throw lastErr;
  }

  public placeholder(index: number): string {
    return `$${index}`;
  }

  public timestampParam(instant: Date): string {
    return formatTimestampParam("postgres", instant);
  }

  public boolParam(value: boolean): boolean {
    return value;
  }

  public async query(sql: string, values: unknown[] = []): Promise<SqlRow[]> {
    const res = await this.runPoolQuery(sql, values);
    return res.rows as SqlRow[];
  }

  public async exec(sql: string, values: unknown[] = []): Promise<SqlExecResult> {
    const res = await this.runPoolQuery(sql, values);
    return { rowCount: res.rowCount ?? 0 };
  }

  public async runInTx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txStorage.getStore()) {
      return fn();
    }
    let client: pg.PoolClient | undefined;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        client = await this.pool.connect();
        break;
      } catch (err) {
        if (!PgSqlDatabase.isTransientDisconnect(err) || attempt === 4) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 150 * attempt));
      }
    }
    if (!client) {
      throw new Error("Failed to acquire PostgreSQL connection");
    }
    try {
      await client.query("BEGIN");
      const result = await this.txStorage.run(client, fn);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

class SqliteSqlDatabase implements SqlDatabase {
  public readonly dialect: SqlDialectKind = "sqlite";
  private readonly db: DatabaseSync;
  private readonly txStorage = new AsyncLocalStorage<boolean>();
  private txChain: Promise<void> = Promise.resolve();

  public constructor(dsn: string) {
    const trimmed = dsn.trim();
    const location = trimmed === "" || trimmed === "mode=memory" ? ":memory:" : trimmed;
    this.db = new DatabaseSync(location);
  }

  public placeholder(_index: number): string {
    return "?";
  }

  public timestampParam(instant: Date): string {
    return formatTimestampParam("sqlite", instant);
  }

  public boolParam(value: boolean): number {
    return value ? 1 : 0;
  }

  public async query(sql: string, values: unknown[] = []): Promise<SqlRow[]> {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...normalizeSqliteParams(values));
    return rows as unknown as SqlRow[];
  }

  public async exec(sql: string, values: unknown[] = []): Promise<SqlExecResult> {
    const stmt = this.db.prepare(sql);
    const info = stmt.run(...normalizeSqliteParams(values));
    return { rowCount: Number(info.changes ?? 0) };
  }

  public async runInTx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txStorage.getStore()) {
      return fn();
    }
    let releaseQueue: () => void = () => undefined;
    const prev = this.txChain;
    this.txChain = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await prev;
    try {
      this.db.exec("BEGIN");
      const result = await this.txStorage.run(true, fn);
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error when connection already closed
      }
      throw err;
    } finally {
      releaseQueue();
    }
  }

  public async close(): Promise<void> {
    this.db.close();
  }
}

export function openDatabase(driver: string, dsn: string): SqlDatabase {
  const normalized = driver.trim().toLowerCase();
  if (normalized === "postgres" || normalized === "postgresql" || normalized === "pg" || normalized === "pgx") {
    return new PgSqlDatabase(dsn);
  }
  if (normalized === "sqlite" || normalized === "sqlite3") {
    return new SqliteSqlDatabase(dsn);
  }
  throw new Error(`unsupported db driver "${driver}" (expected postgres or sqlite)`);
}

function normalizePgParams(values: unknown[]): unknown[] {
  return values.map((v) => (v === undefined ? null : v));
}

function normalizeSqliteParams(values: unknown[]): SQLInputValue[] {
  return values.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") return v;
    if (v instanceof Uint8Array) return v;
    return String(v);
  });
}
