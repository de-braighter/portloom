import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { closeHttpServer, listenLoopback } from './infra.ts';
import { stripTrailingSlash } from './http-utils.ts';

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

export interface SpaProxyServer {
  baseUrl: string;
  setTargetBackend: (backendUrl: string) => void;
  close: () => Promise<void>;
}

/**
 * Serves a built SPA dist/ directory on loopback and reverse-proxies /api/* and /openapi.json
 * to the active target backend so Angular/React/Vue talk same-origin without CORS changes.
 */
export async function startSpaProxyServer(distDir: string, initialBackendUrl: string): Promise<SpaProxyServer> {
  let activeBackend = stripTrailingSlash(initialBackendUrl);
  const indexHtml = readFileSync(join(distDir, 'index.html'));

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    if (pathname.startsWith('/api/') || pathname === '/openapi.json') {
      await proxyApiRequest(req, res, `${activeBackend}${pathname}${reqUrl.search}`);
      return;
    }

    const safeRel = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const candidate = join(distDir, safeRel);
    if (candidate.startsWith(distDir) && existsSync(candidate) && statSync(candidate).isFile()) {
      const ext = extname(candidate).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream' });
      res.end(readFileSync(candidate));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
  });

  const baseUrl = await listenLoopback(server);
  return {
    baseUrl,
    setTargetBackend: (backendUrl: string) => {
      activeBackend = stripTrailingSlash(backendUrl);
    },
    close: () => closeHttpServer(server),
  };
}

async function proxyApiRequest(req: IncomingMessage, res: ServerResponse, targetUrl: string): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const forwardHeaders: Record<string, string> = {};
  for (const key of ['authorization', 'if-match', 'content-type', 'accept', 'x-correlation-id', 'traceparent']) {
    const val = req.headers[key];
    if (typeof val === 'string' && val.length > 0) {
      forwardHeaders[key] = val;
    }
  }

  let bodyBytes: Buffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length > 0) {
      bodyBytes = Buffer.concat(chunks);
    }
  }

  try {
    const upstream = await fetch(targetUrl, {
      method,
      headers: forwardHeaders,
      body: bodyBytes ? new Uint8Array(bodyBytes) : undefined,
    });
    const outHeaders: Record<string, string> = {};
    for (const key of ['content-type', 'etag', 'cache-control']) {
      const val = upstream.headers.get(key);
      if (val) {
        outHeaders[key] = val;
      }
    }
    outHeaders['access-control-expose-headers'] = 'ETag';
    const respBuf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, outHeaders);
    res.end(respBuf);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    res.writeHead(502, { 'Content-Type': 'application/problem+json' });
    res.end(JSON.stringify({ title: 'Relay Proxy Error', status: 502, detail }));
  }
}
