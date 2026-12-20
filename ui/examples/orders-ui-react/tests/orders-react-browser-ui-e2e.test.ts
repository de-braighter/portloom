// @vitest-environment node
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve } from 'node:path';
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

describe('@portloom/example-orders-ui-react real headless Chromium UI E2E suite (unchanged orders.ui-e2e.portloom.yaml)', () => {
  it(
    'synthesizes and passes all Layer-0, WCAG-AA, en/de i18n, Desktop/Mobile responsive, Witness, and MFA Journey checks in real Chromium',
    async () => {
      const distDir = resolve(__dirname, '../dist');
      const manifestPath = resolve(__dirname, '../../orders-ui/contracts/orders.ui-e2e.portloom.yaml');
      const ctx = loadUiE2eManifest(manifestPath);
      expect(verifyUiWitnessCoverage(ctx)).toEqual([]);

      const { server, baseUrl } = await startStaticSpaServer(distDir);
      try {
        const engine = new PortloomUiE2eEngine(ctx, {
          manifestPath,
          uiBaseUrl: baseUrl,
          headless: true,
        });
        const results = await engine.runSuite();
        expect(results.length).toBeGreaterThanOrEqual(10);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
    45000,
  );
});
