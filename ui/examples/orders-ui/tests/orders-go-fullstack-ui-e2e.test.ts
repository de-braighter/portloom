// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';
import {
  PortloomUiE2eEngine,
  loadUiE2eManifest,
  verifyUiWitnessCoverage,
} from '@portloom/ui-e2e';

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function startStaticSpaServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const indexHtml = readFileSync(join(distDir, 'index.html'));
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const safeRel = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const candidate = join(distDir, safeRel);
    if (
      candidate.startsWith(distDir) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    ) {
      const ext = extname(candidate).toLowerCase();
      res.setHeader('Content-Type', MIME_BY_EXT[ext] ?? 'application/octet-stream');
      res.writeHead(200);
      res.end(readFileSync(candidate));
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.writeHead(200);
    res.end(indexHtml);
  });

  return new Promise((resolveReady) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveReady({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function startOrdersGoBackend(binaryPath: string, specPath: string): Promise<{ proc: ChildProcess; apiBaseUrl: string }> {
  return new Promise((resolveReady, reject) => {
    const proc = spawn(
      binaryPath,
      [
        '-spec',
        specPath,
        '-addr',
        '127.0.0.1:0',
        '-db-driver',
        'sqlite',
        '-db-dsn',
        ':memory:',
        '-cors-origin',
        '*',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stderrBuf = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    const rl = createInterface({ input: proc.stdout! });
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`orders-go timed out on startup. stderr:\n${stderrBuf}`));
    }, 15000);

    rl.on('line', (line) => {
      if (line.startsWith('PORTLOOM_HTTP_URL=')) {
        clearTimeout(timer);
        const apiBaseUrl = line.slice('PORTLOOM_HTTP_URL='.length).trim();
        resolveReady({ proc, apiBaseUrl });
      }
    });

    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`orders-go exited prematurely (${String(code)}). stderr:\n${stderrBuf}`));
    });
  });
}

describe('@portloom/example-orders-ui full-stack Chromium UI E2E against native Go backend (orders-go.exe)', () => {
  it(
    'passes all headless Chromium Layer-0, WCAG-AA, en/de i18n, Desktop/Mobile responsive, Custom Hook, and MFA + Cancel Journey checks live over HTTP against orders-go.exe',
    async () => {
      const distDir = resolve(__dirname, '../dist');
      const manifestPath = resolve(__dirname, '../contracts/orders.ui-e2e.portloom.yaml');
      const repoRoot = resolve(__dirname, '../../../..');
      const goBinary = resolve(
        repoRoot,
        'go/bin',
        process.platform === 'win32' ? 'orders-go.exe' : 'orders-go',
      );
      const backendSpec = resolve(
        repoRoot,
        'portloom-example-orders/src/main/resources/orders.openapi.yaml',
      );

      const ctx = loadUiE2eManifest(manifestPath);
      expect(verifyUiWitnessCoverage(ctx)).toEqual([]);

      const { proc, apiBaseUrl } = await startOrdersGoBackend(goBinary, backendSpec);
      const { server, baseUrl } = await startStaticSpaServer(distDir);
      try {
        const engine = new PortloomUiE2eEngine(ctx, {
          manifestPath,
          uiBaseUrl: baseUrl,
          apiBaseUrl,
          headless: true,
        });
        const results = await engine.runSuite();
        expect(results.length).toBeGreaterThanOrEqual(8);
      } finally {
        proc.kill();
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
    60000,
  );
});
