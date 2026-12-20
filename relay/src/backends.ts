import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ensureJavaBackendClasspath,
  stopProcessGracefully,
  waitForHttpHealth,
  waitForKeyValues,
  type OidcJwtIssuer,
  type RelayPaths,
  type SharedDatabaseHost,
  type UpstreamStubServer,
} from './infra.ts';
import { roundMs } from './http-utils.ts';
import type { BackendDescriptor, RunningBackend } from './types.ts';

export interface BackendLaunchContext {
  paths: RelayPaths;
  db: SharedDatabaseHost;
  jwt: OidcJwtIssuer;
  stubs: UpstreamStubServer;
}

interface BackendCandidate {
  descriptor: BackendDescriptor;
  launch: (ctx: BackendLaunchContext) => Promise<RunningBackend>;
}

function discoverNodeEntrypoint(portloomRoot: string): string | null {
  const base = join(portloomRoot, 'node-backend');
  if (!existsSync(base)) return null;
  const candidates = [
    join(base, 'dist', 'examples', 'orders', 'cli.js'),
    join(base, 'dist', 'examples', 'orders', 'main.js'),
    join(base, 'dist', 'cmd', 'orders-node', 'main.js'),
    join(base, 'dist', 'orders-server.js'),
    join(base, 'dist', 'server.js'),
    join(base, 'dist', 'main.js'),
    join(base, 'dist', 'index.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const pkgJsonPath = join(base, 'package.json');
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        main?: string;
        bin?: string | Record<string, string>;
      };
      if (pkg.main) {
        const resolved = join(base, pkg.main);
        if (existsSync(resolved) && resolved.endsWith('.js')) return resolved;
      }
      if (typeof pkg.bin === 'string') {
        const resolved = join(base, pkg.bin);
        if (existsSync(resolved) && resolved.endsWith('.js')) return resolved;
      } else if (pkg.bin && typeof pkg.bin === 'object') {
        for (const val of Object.values(pkg.bin)) {
          const resolved = join(base, val);
          if (existsSync(resolved) && resolved.endsWith('.js')) return resolved;
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

function discoverPythonEntrypoint(portloomRoot: string): { pythonExe: string; args: string[]; cwd: string; label: string } | null {
  const base = join(portloomRoot, 'python');
  const pythonExe = process.platform === 'win32'
    ? join(base, '.venv', 'Scripts', 'python.exe')
    : join(base, '.venv', 'bin', 'python');
  if (!existsSync(pythonExe)) return null;

  // Prefer package module invocation (-m) so relative imports inside __main__.py succeed.
  const moduleCandidates = [
    { dir: join(base, 'examples', 'orders'), mod: 'examples.orders' },
    { dir: join(base, 'src', 'orders_backend'), mod: 'orders_backend' },
    { dir: join(base, 'src', 'portloom_orders'), mod: 'portloom_orders' },
    { dir: join(base, 'portloom_orders'), mod: 'portloom_orders' },
  ];
  for (const mc of moduleCandidates) {
    if (existsSync(join(mc.dir, '__main__.py'))) {
      return { pythonExe, args: ['-u', '-m', mc.mod], cwd: base, label: `-m ${mc.mod}` };
    }
  }

  const scriptCandidates = [
    join(base, 'run_orders.py'),
    join(base, 'orders_server.py'),
    join(base, 'src', 'orders_server.py'),
    join(base, 'main.py'),
    join(base, 'app.py'),
  ];
  for (const script of scriptCandidates) {
    if (existsSync(script)) {
      return { pythonExe, args: ['-u', script], cwd: base, label: script };
    }
  }
  return null;
}

function discoverRustBinary(portloomRoot: string): string | null {
  const exe = process.platform === 'win32' ? 'orders-rust.exe' : 'orders-rust';
  const candidates = [
    join(portloomRoot, 'rust', 'bin', exe),
    join(portloomRoot, 'rust', 'target', 'release', exe),
    join(portloomRoot, 'rust', 'target', 'debug', exe),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function discoverGoBinary(portloomRoot: string): string | null {
  const exe = process.platform === 'win32' ? 'orders-go.exe' : 'orders-go';
  const candidate = join(portloomRoot, 'go', 'bin', exe);
  return existsSync(candidate) ? candidate : null;
}

function standardCliArgs(ctx: BackendLaunchContext): string[] {
  return [
    '-spec',
    ctx.paths.specFile,
    '-addr',
    '127.0.0.1:0',
    '-db-driver',
    'postgres',
    '-db-dsn',
    ctx.db.pgDsn,
    '-test-control=true',
    '-test-control-host',
    '127.0.0.1',
    '-test-control-port',
    '0',
    '-security=true',
    '-jwks-url',
    ctx.jwt.jwksUrl,
    '-customer-url',
    ctx.stubs.baseUrl,
    '-scoring-url',
    ctx.stubs.baseUrl,
  ];
}

async function spawnStandardPolyglotBackend(
  descriptor: BackendDescriptor,
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 20000,
  extraEnv?: Record<string, string>,
): Promise<RunningBackend> {
  const started = performance.now();
  const proc = spawn(command, args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return attachToBackendProcess(descriptor, proc, started, timeoutMs);
}

async function attachToBackendProcess(
  descriptor: BackendDescriptor,
  proc: ChildProcess,
  startedMs: number,
  timeoutMs: number,
): Promise<RunningBackend> {
  const stderrChunks: string[] = [];
  proc.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  const getStderr = (): string => stderrChunks.join('').slice(-3000);

  const ready = await waitForKeyValues(
    proc,
    ['PORTLOOM_HTTP_URL', 'PORTLOOM_CONTROL_URL'],
    timeoutMs,
    descriptor.label,
    getStderr,
  );
  const httpUrl = ready.PORTLOOM_HTTP_URL;
  const controlUrl = ready.PORTLOOM_CONTROL_URL;
  await waitForHttpHealth(`${httpUrl}/openapi.json`, 10000);

  return {
    ...descriptor,
    status: 'ACTIVE',
    httpUrl,
    controlUrl,
    startupMs: roundMs(performance.now() - startedMs),
    stop: () => stopProcessGracefully(proc),
    stderrTail: getStderr,
  };
}

export function discoverBackends(paths: RelayPaths): BackendCandidate[] {
  const candidates: BackendCandidate[] = [];

  // 1. Java 21 + Spring Boot 3
  const ordersClassesDir = join(paths.portloomRoot, 'portloom-example-orders', 'target', 'classes');
  if (existsSync(ordersClassesDir)) {
    candidates.push({
      descriptor: {
        id: 'java',
        language: 'Java 21 / Spring Boot 3',
        label: 'Java Spring Boot (OrdersApplication)',
        status: 'ACTIVE',
        binaryOrEntry: ordersClassesDir,
      },
      launch: async (ctx) => {
        const started = performance.now();
        const cp = ensureJavaBackendClasspath(ctx.paths);
        const args = [
          '-Xms64m',
          '-Xmx256m',
          '-XX:+UseSerialGC',
          '-cp',
          cp,
          'RelayJavaBackendLauncher',
          '--server.address=127.0.0.1',
          '--server.port=0',
          '--portloom.spec-location=classpath:orders.openapi.yaml',
          '--portloom.base-package=dev.portloom.examples.orders',
          '--portloom.auto-create-schema=false',
          '--portloom.test-control.enabled=true',
          '--portloom.test-control.host=127.0.0.1',
          '--portloom.test-control.port=0',
          '--portloom.security.enabled=true',
          `--portloom.security.jwks-url=${ctx.jwt.jwksUrl}`,
          `--portloom.upstreams.customerService.base-url=${ctx.stubs.baseUrl}`,
          `--portloom.upstreams.scoringPartner.base-url=${ctx.stubs.baseUrl}`,
          `--spring.datasource.url=${ctx.db.tcpJdbcUrl}`,
          '--spring.datasource.driver-class-name=org.h2.Driver',
          '--spring.datasource.username=sa',
          '--spring.datasource.password=',
          '--logging.level.root=WARN',
        ];
        const proc = spawn('java', args, {
          cwd: ctx.paths.relayRoot,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return attachToBackendProcess(
          {
            id: 'java',
            language: 'Java 21 / Spring Boot 3',
            label: 'Java Spring Boot (OrdersApplication)',
            status: 'ACTIVE',
            binaryOrEntry: ordersClassesDir,
          },
          proc,
          started,
          35000,
        );
      },
    });
  } else {
    candidates.push({
      descriptor: {
        id: 'java',
        language: 'Java 21 / Spring Boot 3',
        label: 'Java Spring Boot (OrdersApplication)',
        status: 'UNAVAILABLE',
        reason: `Missing compiled classes at ${ordersClassesDir}`,
      },
      launch: () => Promise.reject(new Error('Java backend unavailable')),
    });
  }

  // 2. Go Native
  const goExeName = process.platform === 'win32' ? 'orders-go.exe' : 'orders-go';
  const goBin = discoverGoBinary(paths.portloomRoot);
  if (goBin) {
    candidates.push({
      descriptor: {
        id: 'go',
        language: 'Go 1.26',
        label: `Go Native (${goExeName})`,
        status: 'ACTIVE',
        binaryOrEntry: goBin,
      },
      launch: (ctx) =>
        spawnStandardPolyglotBackend(
          {
            id: 'go',
            language: 'Go 1.26',
            label: `Go Native (${goExeName})`,
            status: 'ACTIVE',
            binaryOrEntry: goBin,
          },
          goBin,
          [...standardCliArgs(ctx), '-cors-origin', '*'],
          join(paths.portloomRoot, 'go'),
        ),
    });
  } else {
    candidates.push({
      descriptor: {
        id: 'go',
        language: 'Go 1.26',
        label: `Go Native (${goExeName})`,
        status: 'UNAVAILABLE',
        reason: `go/bin/${goExeName} not found`,
      },
      launch: () => Promise.reject(new Error('Go backend unavailable')),
    });
  }

  // 3. Rust (auto-discovered if built)
  const rustBin = discoverRustBinary(paths.portloomRoot);
  if (rustBin) {
    candidates.push({
      descriptor: {
        id: 'rust',
        language: 'Rust',
        label: 'Rust Native (orders-rust)',
        status: 'ACTIVE',
        binaryOrEntry: rustBin,
      },
      launch: (ctx) =>
        spawnStandardPolyglotBackend(
          {
            id: 'rust',
            language: 'Rust',
            label: 'Rust Native (orders-rust)',
            status: 'ACTIVE',
            binaryOrEntry: rustBin,
          },
          rustBin,
          standardCliArgs(ctx),
          join(paths.portloomRoot, 'rust'),
        ),
    });
  } else {
    candidates.push({
      descriptor: {
        id: 'rust',
        language: 'Rust',
        label: 'Rust Native (orders-rust)',
        status: 'UNAVAILABLE',
        reason: 'orders-rust binary not built under rust/bin or rust/target',
      },
      launch: () => Promise.reject(new Error('Rust backend unavailable')),
    });
  }

  // 4. Python 3.14 (auto-discovered if venv + entrypoint exist)
  const pyEntry = discoverPythonEntrypoint(paths.portloomRoot);
  if (pyEntry) {
    candidates.push({
      descriptor: {
        id: 'python',
        language: 'Python 3.14',
        label: 'Python Orders Backend',
        status: 'ACTIVE',
        binaryOrEntry: pyEntry.label,
      },
      launch: (ctx) =>
        spawnStandardPolyglotBackend(
          {
            id: 'python',
            language: 'Python 3.14',
            label: 'Python Orders Backend',
            status: 'ACTIVE',
            binaryOrEntry: pyEntry.label,
          },
          pyEntry.pythonExe,
          [...pyEntry.args, ...standardCliArgs(ctx)],
          pyEntry.cwd,
          20000,
          { PYTHONPATH: pyEntry.cwd, PYTHONUTF8: '1' },
        ),
    });
  } else {
    candidates.push({
      descriptor: {
        id: 'python',
        language: 'Python 3.13+',
        label: 'Python Orders Backend',
        status: 'UNAVAILABLE',
        reason: 'python/.venv or server entrypoint not found',
      },
      launch: () => Promise.reject(new Error('Python backend unavailable')),
    });
  }

  // 5. Node.js / TypeScript (auto-discovered if dist entrypoint exists)
  const nodeEntry = discoverNodeEntrypoint(paths.portloomRoot);
  if (nodeEntry) {
    candidates.push({
      descriptor: {
        id: 'node',
        language: 'Node.js / TypeScript',
        label: 'Node.js Orders Backend',
        status: 'ACTIVE',
        binaryOrEntry: nodeEntry,
      },
      launch: (ctx) =>
        spawnStandardPolyglotBackend(
          {
            id: 'node',
            language: 'Node.js / TypeScript',
            label: 'Node.js Orders Backend',
            status: 'ACTIVE',
            binaryOrEntry: nodeEntry,
          },
          process.execPath,
          [nodeEntry, ...standardCliArgs(ctx)],
          join(paths.portloomRoot, 'node-backend'),
        ),
    });
  } else {
    candidates.push({
      descriptor: {
        id: 'node',
        language: 'Node.js / TypeScript',
        label: 'Node.js Orders Backend',
        status: 'UNAVAILABLE',
        reason: 'node-backend/dist entrypoint not built',
      },
      launch: () => Promise.reject(new Error('Node backend unavailable')),
    });
  }

  return candidates;
}

export async function startAllAvailableBackends(ctx: BackendLaunchContext): Promise<{
  active: RunningBackend[];
  inventory: BackendDescriptor[];
}> {
  const candidates = discoverBackends(ctx.paths);
  const active: RunningBackend[] = [];
  const inventory: BackendDescriptor[] = [];

  for (const candidate of candidates) {
    if (candidate.descriptor.status !== 'ACTIVE') {
      inventory.push(candidate.descriptor);
      continue;
    }
    let lastLaunchErr: unknown;
    let launched: RunningBackend | undefined;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        launched = await candidate.launch(ctx);
        break;
      } catch (err) {
        lastLaunchErr = err;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }
    }
    if (launched) {
      active.push(launched);
      inventory.push({
        id: launched.id,
        language: launched.language,
        label: launched.label,
        status: 'ACTIVE',
        binaryOrEntry: launched.binaryOrEntry,
      });
    } else {
      const reason = lastLaunchErr instanceof Error ? lastLaunchErr.message : String(lastLaunchErr);
      inventory.push({
        ...candidate.descriptor,
        status: 'FAILED_START',
        reason: reason.slice(0, 600),
      });
    }
  }

  return { active, inventory };
}
