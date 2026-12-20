import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { httpRequestJson, roundMs } from './http-utils.ts';
import { resolveOrdersRuntimeJarsFromM2 } from './maven-cp.ts';
import { RELAY_CONSTANTS, type ActorTokenInput, type RecordedUpstreamCall } from './types.ts';

export interface RelayPaths {
  relayRoot: string;
  portloomRoot: string;
  specFile: string;
  uiContractsDir: string;
  javaHostDir: string;
  javaHostClassesDir: string;
  javaClasspathFile: string;
  h2Jar: string;
}

export function resolveRelayPaths(): RelayPaths {
  const relayRoot = resolve(import.meta.dirname, '..');
  const portloomRoot = resolve(relayRoot, '..');
  const specFile = join(portloomRoot, 'portloom-example-orders', 'src', 'main', 'resources', 'orders.openapi.yaml');
  const uiContractsDir = join(portloomRoot, 'ui', 'examples', 'orders-ui', 'contracts');
  const javaHostDir = join(relayRoot, 'java-host');
  const cacheDir = join(relayRoot, '.cache');
  const javaHostClassesDir = join(cacheDir, 'java-host-classes');
  const javaClasspathFile = join(cacheDir, 'java-cp.txt');
  const h2Jar = findLocalH2Jar();
  return {
    relayRoot,
    portloomRoot,
    specFile,
    uiContractsDir,
    javaHostDir,
    javaHostClassesDir,
    javaClasspathFile,
    h2Jar,
  };
}

function findLocalH2Jar(): string {
  const h2Base = join(homedir(), '.m2', 'repository', 'com', 'h2database', 'h2');
  if (!existsSync(h2Base)) {
    throw new Error(`Local H2 Maven directory not found: ${h2Base}`);
  }
  const versions = readdirSync(h2Base).sort().reverse();
  for (const version of versions) {
    const candidate = join(h2Base, version, `h2-${version}.jar`);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No h2-*.jar found under ${h2Base}`);
}

export interface SharedDatabaseHost {
  dbName: string;
  pgPort: number;
  tcpPort: number;
  tcpJdbcUrl: string;
  pgDsn: string;
  sqlUrl: string;
  query: (sql: string) => Promise<Array<Record<string, unknown>>>;
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

export async function startSharedDatabaseHost(paths: RelayPaths, dbName = 'portloom_relay'): Promise<SharedDatabaseHost> {
  mkdirSync(paths.javaHostClassesDir, { recursive: true });
  const dbHostSource = join(paths.javaHostDir, 'RelayDbHost.java');
  execFileSync(
    'javac',
    ['-J-Xmx128m', '-J-XX:+UseSerialGC', '-cp', paths.h2Jar, '-d', paths.javaHostClassesDir, dbHostSource],
    { stdio: 'pipe' },
  );

  const cpSep = process.platform === 'win32' ? ';' : ':';
  const proc = spawn(
    'java',
    ['-Xms32m', '-Xmx192m', '-XX:+UseSerialGC', '-cp', `${paths.javaHostClassesDir}${cpSep}${paths.h2Jar}`, 'RelayDbHost', dbName],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const stderrLines: string[] = [];
  proc.stderr?.on('data', (chunk: Buffer) => stderrLines.push(chunk.toString('utf8')));

  const meta = await waitForKeyValues(proc, [
    'PORTLOOM_DB_NAME',
    'PORTLOOM_DB_PG_PORT',
    'PORTLOOM_DB_TCP_PORT',
    'PORTLOOM_DB_JDBC_URL',
    'PORTLOOM_DB_PG_DSN',
    'PORTLOOM_DB_SQL_URL',
  ], 15000, 'RelayDbHost', () => stderrLines.join(''));

  const sqlUrl = meta.PORTLOOM_DB_SQL_URL;
  return {
    dbName: meta.PORTLOOM_DB_NAME,
    pgPort: Number(meta.PORTLOOM_DB_PG_PORT),
    tcpPort: Number(meta.PORTLOOM_DB_TCP_PORT),
    tcpJdbcUrl: meta.PORTLOOM_DB_JDBC_URL,
    pgDsn: meta.PORTLOOM_DB_PG_DSN,
    sqlUrl,
    query: async (sql: string) => {
      const resp = await fetch(`${sqlUrl}/__relay/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: sql,
      });
      const data = (await resp.json()) as { rows?: Array<Record<string, unknown>>; error?: string };
      if (!resp.ok || data.error) {
        throw new Error(`Shared H2 query failed (${resp.status}): ${data.error ?? 'unknown error'}\nSQL: ${sql}`);
      }
      return data.rows ?? [];
    },
    reset: async () => {
      const resp = await fetch(`${sqlUrl}/__relay/reset`, { method: 'POST' });
      if (!resp.ok) {
        throw new Error(`Shared H2 reset failed (${resp.status}): ${await resp.text()}`);
      }
    },
    close: async () => {
      await stopProcessGracefully(proc);
    },
  };
}

export interface OidcJwtIssuer {
  jwksUrl: string;
  signToken: (input: ActorTokenInput) => string;
  signDefaultManager: (tenantId?: string, scopes?: readonly string[]) => string;
  signTamperedToken: (input: ActorTokenInput) => string;
  close: () => Promise<void>;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export async function startOidcJwtIssuer(): Promise<OidcJwtIssuer> {
  const kid = 'portloom-relay-rs256-1';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const jwksPayload = JSON.stringify({
    keys: [
      {
        kty: 'RSA',
        use: 'sig',
        alg: 'RS256',
        kid,
        n: jwk.n,
        e: jwk.e,
      },
    ],
  });

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/.well-known/jwks.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(jwksPayload);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not_found"}');
  });

  const baseUrl = await listenLoopback(server);

  const signJwt = (input: ActorTokenInput, priv: KeyObject): string => {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid };
    const claims = {
      sub: input.userId,
      userId: input.userId,
      tenantId: input.tenantId,
      email: input.email,
      displayName: input.displayName,
      roles: input.roles,
      scopes: input.scopes,
      iat: nowSec,
      exp: nowSec + (input.ttlSeconds ?? 3600),
    };
    const h64 = base64Url(JSON.stringify(header));
    const p64 = base64Url(JSON.stringify(claims));
    const signingInput = `${h64}.${p64}`;
    const sig = sign('RSA-SHA256', Buffer.from(signingInput, 'ascii'), priv);
    return `${signingInput}.${base64Url(sig)}`;
  };

  return {
    jwksUrl: `${baseUrl}/.well-known/jwks.json`,
    signToken: (input) => signJwt(input, privateKey),
    signDefaultManager: (tenantId = RELAY_CONSTANTS.TENANT_ACME, scopes = RELAY_CONSTANTS.ALL_SCOPES) =>
      signJwt(
        {
          userId: RELAY_CONSTANTS.ACTOR_MANAGER_ID,
          tenantId,
          email: 'relay@portloom.dev',
          displayName: 'Relay Manager',
          roles: ['MANAGER'],
          scopes: [...scopes],
        },
        privateKey,
      ),
    signTamperedToken: (input) => {
      const valid = signJwt(input, privateKey);
      const lastDot = valid.lastIndexOf('.');
      const sig = valid.slice(lastDot + 1);
      const flipped = sig[0] === 'A' ? 'B' : 'A';
      return `${valid.slice(0, lastDot + 1)}${flipped}${sig.slice(1)}`;
    },
    close: () => closeHttpServer(server),
  };
}

export interface UpstreamStubServer {
  baseUrl: string;
  calls: () => RecordedUpstreamCall[];
  clearCalls: () => void;
  close: () => Promise<void>;
}

const STUB_CUSTOMERS = new Map<string, Record<string, unknown>>([
  [
    RELAY_CONSTANTS.CUST_ACME,
    {
      id: RELAY_CONSTANTS.CUST_ACME,
      customerNumber: 'CUST-1001',
      name: 'Acme Industrial GmbH',
      blocked: false,
      autoApproveLimit: '500.00',
    },
  ],
  [
    RELAY_CONSTANTS.CUST_NORDIC,
    {
      id: RELAY_CONSTANTS.CUST_NORDIC,
      customerNumber: 'CUST-1002',
      name: 'Nordic Robotics AB',
      blocked: false,
      autoApproveLimit: '12500.00',
    },
  ],
]);

export async function startUpstreamStubServer(): Promise<UpstreamStubServer> {
  const recorded: RecordedUpstreamCall[] = [];

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const rawBody = await readRequestBody(req);
    let parsedBody: unknown = null;
    if (rawBody.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    const idempotencyKeyHeader = req.headers['idempotency-key'];
    const idempotencyKey = Array.isArray(idempotencyKeyHeader)
      ? idempotencyKeyHeader[0] ?? null
      : idempotencyKeyHeader ?? null;

    if (method === 'GET' && pathname === '/customers') {
      recorded.push({
        opRef: 'customer.search',
        method,
        path: pathname,
        idempotencyKey,
        body: parsedBody,
        timestampIso: new Date().toISOString(),
      });
      const items = [...STUB_CUSTOMERS.values()];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          items,
          page: 0,
          size: items.length,
          totalElements: items.length,
          totalPages: 1,
          hasNext: false,
        }),
      );
      return;
    }

    const custMatch = /^\/customers\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && custMatch?.[1]) {
      const custId = decodeURIComponent(custMatch[1]).toLowerCase();
      recorded.push({
        opRef: 'customer.read',
        method,
        path: pathname,
        idempotencyKey,
        body: parsedBody,
        timestampIso: new Date().toISOString(),
      });
      const found = STUB_CUSTOMERS.get(custId) ?? {
        id: custId,
        customerNumber: 'CUST-9999',
        name: 'Unknown Relay Customer',
        blocked: false,
        autoApproveLimit: '500.00',
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(found));
      return;
    }

    if (method === 'POST' && (pathname === '/v2/credit-checks' || pathname === '/score')) {
      recorded.push({
        opRef: 'scoring.creditCheck',
        method,
        path: pathname,
        idempotencyKey,
        body: parsedBody,
        timestampIso: new Date().toISOString(),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ solvent: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: `Unmapped upstream route ${method} ${pathname}` }));
  });

  const baseUrl = await listenLoopback(server);
  return {
    baseUrl,
    calls: () => [...recorded],
    clearCalls: () => {
      recorded.length = 0;
    },
    close: () => closeHttpServer(server),
  };
}

export async function waitForKeyValues(
  proc: ChildProcess,
  requiredKeys: string[],
  timeoutMs: number,
  label: string,
  getStderr: () => string,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  return new Promise((resolveReady, rejectReady) => {
    const rl = createInterface({ input: proc.stdout! });
    let settled = false;

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      rejectReady(err);
    };

    const timer = setTimeout(() => {
      finishErr(
        new Error(
          `${label} timed out after ${timeoutMs}ms waiting for [${requiredKeys.join(', ')}].\nstderr:\n${getStderr()}`,
        ),
      );
    }, timeoutMs);

    rl.on('line', (line) => {
      const trimmed = line.trim();
      for (const key of requiredKeys) {
        const prefix = `${key}=`;
        if (trimmed.startsWith(prefix)) {
          values[key] = trimmed.slice(prefix.length).trim();
        }
      }
      if (requiredKeys.every((k) => Boolean(values[k]))) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rl.close();
          resolveReady(values);
        }
      }
    });

    proc.once('exit', (code) => {
      finishErr(
        new Error(
          `${label} exited early (code=${String(code)}) before emitting [${requiredKeys.join(', ')}].\nstderr:\n${getStderr()}`,
        ),
      );
    });
  });
}

export async function stopProcessGracefully(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) {
    return;
  }
  await new Promise<void>((resolveDone) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already gone
      }
      resolveDone();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolveDone();
    });
    try {
      proc.stdin?.end();
      proc.kill();
    } catch {
      clearTimeout(timer);
      resolveDone();
    }
  });
}

export async function waitForHttpHealth(url: string, timeoutMs = 10000): Promise<number> {
  const started = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await httpRequestJson({ url, timeoutMs: 2000 });
    if (res.status >= 200 && res.status < 500) {
      return roundMs(performance.now() - started);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for HTTP readiness at ${url}`);
}

export function ensureJavaBackendClasspath(paths: RelayPaths): string {
  const cpSep = process.platform === 'win32' ? ';' : ':';
  const moduleTargets = [
    'portloom-core',
    'portloom-spec',
    'portloom-runtime',
    'portloom-spring-boot-starter',
    'portloom-codegen',
    'portloom-example-orders',
  ].map((m) => join(paths.portloomRoot, m, 'target', 'classes'));

  const missingTarget = moduleTargets.find((dir) => !existsSync(dir));
  if (missingTarget) {
    throw new Error(`Compiled Maven target/classes directory missing: ${missingTarget}`);
  }

  mkdirSync(join(paths.relayRoot, '.cache'), { recursive: true });
  const jarPaths = resolveOrdersRuntimeJarsFromM2();
  if (jarPaths.length === 0) {
    throw new Error('Failed to resolve any Spring Boot runtime JARs from local ~/.m2/repository.');
  }
  const fullBackendCp = [...moduleTargets, ...jarPaths].join(cpSep);

  const launcherSrc = join(paths.javaHostDir, 'RelayJavaBackendLauncher.java');
  execFileSync(
    'javac',
    ['-J-Xmx192m', '-J-XX:+UseSerialGC', '-cp', fullBackendCp, '-d', paths.javaHostClassesDir, launcherSrc],
    { stdio: 'pipe' },
  );

  return `${paths.javaHostClassesDir}${cpSep}${fullBackendCp}`;
}

export function listenLoopback(server: Server): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    server.once('error', rejectUrl);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveUrl(`http://127.0.0.1:${addr.port}`);
    });
  });
}

export function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolveClosed) => {
    server.close(() => resolveClosed());
  });
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}
