import { basename } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import type { PortloomAgentSession, SnapshotFlowDescriptor } from './agent-session.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const DYNAMIC_OP_TOOL_PREFIX = 'portloom_op_';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  mimeType: string;
}

const STATIC_TOOLS: McpToolDefinition[] = [
  {
    name: 'portloom_navigate',
    description:
      'Navigate to a Portloom route, enforce access/scope guards (redirecting unauthenticated users with returnUrl to unauthenticatedRoute), optionally switch locale (en/de), and return the full structured PageSnapshot including allowedFlows and blockedFlows with reasons.',
    inputSchema: {
      type: 'object',
      required: ['route'],
      additionalProperties: false,
      properties: {
        route: {
          type: 'string',
          description: 'Internal route path such as /orders, /orders/:id, /login, /help, /composer/panel-chips.',
        },
        locale: {
          type: 'string',
          description: 'Optional locale override (e.g., "en" or "de").',
        },
      },
    },
  },
  {
    name: 'portloom_select_item',
    description:
      'Select an item by ID from a view list/table block on the current page. Follows declarative onSelect reactions or workspace detail routes.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Record identifier to select.' },
        blockIndex: {
          type: 'integer',
          minimum: 0,
          description: 'Optional block index when multiple list/table views exist on the page.',
        },
      },
    },
  },
  {
    name: 'portloom_filter',
    description:
      'Apply quick filters to a view table/list block on the current page and re-query the backing search operation.',
    inputSchema: {
      type: 'object',
      required: ['filters'],
      additionalProperties: false,
      properties: {
        filters: {
          type: 'object',
          additionalProperties: true,
          description: 'Map of filter field names to values (null/empty removes a filter).',
        },
        blockIndex: {
          type: 'integer',
          minimum: 0,
          description: 'Optional block index when multiple filterable views exist.',
        },
      },
    },
  },
  {
    name: 'portloom_custom_action',
    description:
      'Invoke a declarative action bound on a custom block (e.g., resolveConflict on semantic-node-diff) through the same schema validation, confirm gate, ETag/If-Match, and Reaction pipeline.',
    inputSchema: {
      type: 'object',
      required: ['actionKey'],
      additionalProperties: false,
      properties: {
        actionKey: { type: 'string', description: 'Declared action key on the custom block.' },
        input: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional JSON payload validated against the bound OpenAPI request schema.',
        },
        hookId: {
          type: 'string',
          description: 'Optional customHook identifier to disambiguate when multiple custom blocks exist.',
        },
        confirm: {
          type: 'boolean',
          description: 'Set true to confirm or false to dismiss when the action declares a confirmKey gate.',
        },
      },
    },
  },
  {
    name: 'portloom_act',
    description:
      'Execute an OpenAPI operation active on the current page. Enforces blockedFlows guards, confirmKey gates, OpenAPI JSON Schema pre-validation (returning exact fieldErrors), ETag/If-Match optimistic locks, Bearer auth, and declarative Reactions.',
    inputSchema: {
      type: 'object',
      required: ['operationId'],
      additionalProperties: false,
      properties: {
        operationId: { type: 'string', description: 'OpenAPI operationId to execute.' },
        input: {
          type: 'object',
          additionalProperties: true,
          description: 'Request payload validated against the operation request schema.',
        },
        confirm: {
          type: 'boolean',
          description: 'Set true to accept or false to dismiss when confirmRequired is true.',
        },
        pathParams: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional explicit path parameters (otherwise inferred from active route/entity).',
        },
        ifMatch: {
          type: 'string',
          description: 'Optional explicit If-Match ETag override.',
        },
      },
    },
  },
];

function buildDynamicTool(flow: SnapshotFlowDescriptor): McpToolDefinition {
  const baseSchema = flow.inputSchema
    ? structuredClone(flow.inputSchema)
    : { type: 'object', properties: {} };

  const properties =
    typeof baseSchema.properties === 'object' && baseSchema.properties !== null
      ? ({ ...(baseSchema.properties as Record<string, unknown>) })
      : {};

  if (flow.confirmRequired) {
    properties.confirm = {
      type: 'boolean',
      description: `Confirmation gate: ${flow.confirmMessage ?? 'Explicit confirmation required.'} Pass true to execute or false to dismiss.`,
    };
  }

  baseSchema.type = 'object';
  baseSchema.properties = properties;

  const details: string[] = [`[Dynamic Portloom ${flow.source}] ${flow.label}`];
  if (flow.shortcut) details.push(`shortcut: ${flow.shortcut}`);
  if (flow.tone) details.push(`tone: ${flow.tone}`);
  if (flow.confirmRequired) details.push(`CONFIRM REQUIRED: ${flow.confirmMessage ?? ''}`);

  return {
    name: `${DYNAMIC_OP_TOOL_PREFIX}${flow.operationId}`,
    description: details.join(' | '),
    inputSchema: baseSchema,
  };
}

function asJsonContent(value: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(value, null, 2),
      },
    ],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Spec-compliant MCP JSON-RPC 2.0 server exposing any Portloom ui.portloom.yaml + OpenAPI 3.1
 * contract as deterministic, state-guided tools (including live dynamic per-page operation tools)
 * and readable resources.
 */
export class PortloomMcpServer {
  private readonly session: PortloomAgentSession;
  private lastDynamicToolKey = '';
  private notificationSink?: (notification: { jsonrpc: '2.0'; method: string; params?: unknown }) => void;

  constructor(session: PortloomAgentSession) {
    this.session = session;
  }

  setNotificationSink(
    sink: (notification: { jsonrpc: '2.0'; method: string; params?: unknown }) => void,
  ): void {
    this.notificationSink = sink;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const snapshot = await this.session.ensureInitialized();
    const dynamicTools = snapshot.allowedFlows.map(buildDynamicTool);
    this.lastDynamicToolKey = dynamicTools.map((t) => t.name).sort().join('|');
    return [...STATIC_TOOLS, ...dynamicTools];
  }

  private async maybeEmitToolsChanged(): Promise<void> {
    const snapshot = this.session.getLastSnapshot();
    if (!snapshot || !this.notificationSink) {
      return;
    }
    const nextKey = snapshot.allowedFlows
      .map((f) => `${DYNAMIC_OP_TOOL_PREFIX}${f.operationId}`)
      .sort()
      .join('|');
    if (nextKey !== this.lastDynamicToolKey) {
      this.lastDynamicToolKey = nextKey;
      this.notificationSink({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
  }

  listResources(): McpResourceDefinition[] {
    const resources: McpResourceDefinition[] = [
      {
        uri: 'portloom://manifest',
        name: 'Compiled Portloom UI Manifest',
        description: 'Desugared ui.portloom.yaml v1.0 pages, schemas, navigation, and workspace metadata.',
        mimeType: 'application/json',
      },
      {
        uri: 'portloom://openapi',
        name: 'OpenAPI 3.1 Contract Summary',
        description: 'OpenAPI metadata, schemas, and resolved operations bound to this UI.',
        mimeType: 'application/json',
      },
      {
        uri: 'portloom://session/current',
        name: 'Current Page Snapshot',
        description: 'Live structured state snapshot of the currently rendered page.',
        mimeType: 'application/json',
      },
    ];

    for (const locale of Object.keys(this.session.getI18nCatalog())) {
      resources.push({
        uri: `portloom://i18n/${locale}`,
        name: `i18n Messages (${locale})`,
        description: `Localized UI message catalog for locale '${locale}'.`,
        mimeType: 'application/json',
      });
    }

    for (const ref of this.session.listMarkdownAssets()) {
      const fileName = basename(ref);
      resources.push({
        uri: `portloom://content/${fileName}`,
        name: `Content Asset (${fileName})`,
        description: `Markdown content referenced by '${ref}'.`,
        mimeType: 'text/markdown',
      });
    }

    return resources;
  }

  async readResource(uri: string): Promise<{ uri: string; mimeType: string; text: string }> {
    if (uri === 'portloom://manifest') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(this.session.manifest, null, 2),
      };
    }
    if (uri === 'portloom://openapi') {
      const ops = [...this.session.operations.values()].map((op) => ({
        operationId: op.operationId,
        method: op.method,
        path: op.path,
        requiredScopes: op.requiredScopes,
        requestSchemaName: op.requestSchemaName,
        responseSchemaName: op.responseSchemaName,
      }));
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(
          {
            openapi: this.session.openApi.openapi,
            info: this.session.openApi.info,
            operations: ops,
            schemas: Object.keys(this.session.openApi.components?.schemas ?? {}),
          },
          null,
          2,
        ),
      };
    }
    if (uri === 'portloom://session/current') {
      const snap = await this.session.ensureInitialized();
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(snap, null, 2),
      };
    }
    if (uri.startsWith('portloom://i18n/')) {
      const locale = uri.slice('portloom://i18n/'.length);
      const table = this.session.getI18nCatalog()[locale];
      if (!table) {
        throw Object.assign(new Error(`Unknown i18n locale resource '${uri}'.`), { code: -32002 });
      }
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(table, null, 2),
      };
    }
    if (uri.startsWith('portloom://content/')) {
      const fileName = uri.slice('portloom://content/'.length);
      const text = this.session.readMarkdownAsset(fileName);
      if (text === undefined) {
        throw Object.assign(new Error(`Unknown content asset resource '${uri}'.`), { code: -32002 });
      }
      return {
        uri,
        mimeType: 'text/markdown',
        text,
      };
    }
    throw Object.assign(new Error(`Resource not found: '${uri}'.`), { code: -32002 });
  }

  async callTool(name: string, rawArgs: Record<string, unknown> = {}) {
    if (name === 'portloom_navigate') {
      const route = typeof rawArgs.route === 'string' ? rawArgs.route : '';
      if (!route) {
        throw Object.assign(new Error("Parameter 'route' (string) is required."), { code: -32602 });
      }
      const locale = typeof rawArgs.locale === 'string' ? rawArgs.locale : undefined;
      const snapshot = await this.session.navigate(route, { locale });
      await this.maybeEmitToolsChanged();
      return asJsonContent(snapshot);
    }

    if (name === 'portloom_select_item') {
      const id = typeof rawArgs.id === 'string' ? rawArgs.id : '';
      if (!id) {
        throw Object.assign(new Error("Parameter 'id' (string) is required."), { code: -32602 });
      }
      const blockIndex = typeof rawArgs.blockIndex === 'number' ? rawArgs.blockIndex : undefined;
      const snapshot = await this.session.selectItem(id, blockIndex);
      await this.maybeEmitToolsChanged();
      return asJsonContent(snapshot);
    }

    if (name === 'portloom_filter') {
      if (typeof rawArgs.filters !== 'object' || rawArgs.filters === null || Array.isArray(rawArgs.filters)) {
        throw Object.assign(new Error("Parameter 'filters' (object) is required."), { code: -32602 });
      }
      const blockIndex = typeof rawArgs.blockIndex === 'number' ? rawArgs.blockIndex : undefined;
      const snapshot = await this.session.filter(
        rawArgs.filters as Record<string, unknown>,
        blockIndex,
      );
      await this.maybeEmitToolsChanged();
      return asJsonContent(snapshot);
    }

    if (name === 'portloom_custom_action') {
      const actionKey = typeof rawArgs.actionKey === 'string' ? rawArgs.actionKey : '';
      if (!actionKey) {
        throw Object.assign(new Error("Parameter 'actionKey' (string) is required."), { code: -32602 });
      }
      const input =
        typeof rawArgs.input === 'object' && rawArgs.input !== null && !Array.isArray(rawArgs.input)
          ? (rawArgs.input as Record<string, unknown>)
          : undefined;
      const hookId = typeof rawArgs.hookId === 'string' ? rawArgs.hookId : undefined;
      const confirm = typeof rawArgs.confirm === 'boolean' ? rawArgs.confirm : undefined;
      const result = await this.session.customAction(actionKey, input, { hookId, confirm });
      await this.maybeEmitToolsChanged();
      return asJsonContent(result, !result.ok);
    }

    if (name === 'portloom_act') {
      const operationId = typeof rawArgs.operationId === 'string' ? rawArgs.operationId : '';
      if (!operationId) {
        throw Object.assign(new Error("Parameter 'operationId' (string) is required."), { code: -32602 });
      }
      const input =
        typeof rawArgs.input === 'object' && rawArgs.input !== null && !Array.isArray(rawArgs.input)
          ? (rawArgs.input as Record<string, unknown>)
          : undefined;
      const confirm = typeof rawArgs.confirm === 'boolean' ? rawArgs.confirm : undefined;
      const pathParams =
        typeof rawArgs.pathParams === 'object' && rawArgs.pathParams !== null && !Array.isArray(rawArgs.pathParams)
          ? (rawArgs.pathParams as Record<string, string>)
          : undefined;
      const ifMatch = typeof rawArgs.ifMatch === 'string' ? rawArgs.ifMatch : undefined;
      const result = await this.session.act(operationId, input, { confirm, pathParams, ifMatch });
      await this.maybeEmitToolsChanged();
      return asJsonContent(result, !result.ok);
    }

    if (name.startsWith(DYNAMIC_OP_TOOL_PREFIX)) {
      const operationId = name.slice(DYNAMIC_OP_TOOL_PREFIX.length);
      const { confirm, ...rest } = rawArgs;
      const confirmBool = typeof confirm === 'boolean' ? confirm : undefined;
      const input = Object.keys(rest).length > 0 ? rest : undefined;
      const result = await this.session.act(operationId, input, { confirm: confirmBool });
      await this.maybeEmitToolsChanged();
      return asJsonContent(result, !result.ok);
    }

    throw Object.assign(new Error(`Unknown MCP tool '${name}'.`), { code: -32601 });
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    // Notifications have no id and never receive a response frame
    const isNotification = req.id === undefined;
    const id = req.id ?? null;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object with string method.' },
      };
    }

    try {
      switch (req.method) {
        case 'initialize': {
          const clientVersion =
            typeof req.params?.protocolVersion === 'string'
              ? req.params.protocolVersion
              : MCP_PROTOCOL_VERSION;
          const negotiated =
            clientVersion === '2025-03-26' || clientVersion === '2024-11-05'
              ? clientVersion
              : MCP_PROTOCOL_VERSION;
          await this.session.ensureInitialized();
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: negotiated,
              capabilities: {
                tools: { listChanged: true },
                resources: {},
              },
              serverInfo: {
                name: 'portloom-mcp-server',
                version: '1.0.0',
              },
            },
          };
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return undefined;
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list': {
          const tools = await this.listTools();
          return { jsonrpc: '2.0', id, result: { tools } };
        }
        case 'tools/call': {
          const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
          const args =
            typeof req.params?.arguments === 'object' &&
            req.params.arguments !== null &&
            !Array.isArray(req.params.arguments)
              ? (req.params.arguments as Record<string, unknown>)
              : {};
          if (!toolName) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: "Missing required 'name' parameter for tools/call." },
            };
          }
          const result = await this.callTool(toolName, args);
          return { jsonrpc: '2.0', id, result };
        }
        case 'resources/list': {
          return { jsonrpc: '2.0', id, result: { resources: this.listResources() } };
        }
        case 'resources/read': {
          const uri = typeof req.params?.uri === 'string' ? req.params.uri : '';
          if (!uri) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: "Missing required 'uri' parameter for resources/read." },
            };
          }
          const content = await this.readResource(uri);
          return { jsonrpc: '2.0', id, result: { contents: [content] } };
        }
        default: {
          if (isNotification) {
            return undefined;
          }
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: '${req.method}'.` },
          };
        }
      }
    } catch (err) {
      if (isNotification) {
        return undefined;
      }
      const code =
        typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code: unknown }).code === 'number'
          ? (err as { code: number }).code
          : -32603;
      const message = err instanceof Error ? err.message : String(err);
      return { jsonrpc: '2.0', id, error: { code, message } };
    }
  }

  attachStdio(input: Readable = process.stdin, output: Writable = process.stdout): () => void {
    const writeFrame = (payload: unknown) => {
      output.write(`${JSON.stringify(payload)}\n`);
    };

    this.setNotificationSink((notification) => writeFrame(notification));

    const rl = createInterface({ input, crlfDelay: Infinity });
    let chain = Promise.resolve();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      chain = chain.then(async () => {
        let parsed: JsonRpcRequest;
        try {
          parsed = JSON.parse(trimmed) as JsonRpcRequest;
        } catch {
          writeFrame({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON.' },
          });
          return;
        }
        const response = await this.handleRequest(parsed);
        if (response) {
          writeFrame(response);
        }
      });
    });

    return () => {
      rl.close();
    };
  }
}
