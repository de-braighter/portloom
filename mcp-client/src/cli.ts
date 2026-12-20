#!/usr/bin/env node
import { createSessionFromFiles } from './agent-session.js';
import { DEFAULT_ORDERS_CATALOG, loadI18nCatalogFromFile } from './core/i18n.js';
import type { SessionState } from './core/types.js';
import { PortloomMcpServer } from './mcp-server.js';

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function parseSessionArg(raw: string | undefined): SessionState | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as Partial<SessionState>;
  const scopes = Array.isArray(parsed.scopes)
    ? parsed.scopes
    : Array.isArray(parsed.actor?.scopes)
      ? parsed.actor.scopes
      : [];
  return {
    authenticated: Boolean(parsed.authenticated),
    token: typeof parsed.token === 'string' ? parsed.token : undefined,
    actor: parsed.actor,
    scopes,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const uiPath = getArg(args, '--ui');
  if (!uiPath) {
    process.stderr.write(
      'Usage: portloom-mcp-server --ui <ui.portloom.yaml> [--openapi <openapi.yaml>] [--api <http://localhost:8080>] [--locale en|de] [--initial-route /orders] [--session-json <json>] [--i18n-json <path>]\n',
    );
    process.exit(1);
  }

  const openApiPath = getArg(args, '--openapi');
  const apiBaseUrl = getArg(args, '--api');
  const locale = getArg(args, '--locale') ?? 'en';
  const initialRoute = getArg(args, '--initial-route');
  const sessionJson = getArg(args, '--session-json');
  const i18nPath = getArg(args, '--i18n-json');
  const maintenanceFlag = getArg(args, '--maintenance');

  const i18nCatalog = i18nPath ? loadI18nCatalogFromFile(i18nPath) : DEFAULT_ORDERS_CATALOG;
  const initialSession = parseSessionArg(sessionJson);

  const session = createSessionFromFiles({
    uiPath,
    openApiPath,
    apiBaseUrl,
    locale,
    i18nCatalog,
    initialSession,
    maintenanceActive: maintenanceFlag !== undefined ? maintenanceFlag !== 'false' : true,
  });

  if (initialRoute) {
    await session.navigate(initialRoute, { locale });
  }

  const server = new PortloomMcpServer(session);
  server.attachStdio(process.stdin, process.stdout);
}

main().catch((err) => {
  process.stderr.write(`[portloom-mcp-server] Fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
