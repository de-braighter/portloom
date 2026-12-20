import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { McpResourceDefinition, McpToolDefinition } from './mcp-server.js';

export interface McpToolCallResult<T = unknown> {
  content: Array<{ type: string; text: string }>;
  structuredContent?: T;
  isError?: boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * Stdio JSON-RPC 2.0 client spawning the real Portloom MCP server child process
 * and communicating strictly via newline-delimited MCP frames.
 */
export class McpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly notifications: Array<{ method: string; params?: unknown }> = [];
  private readonly stderrLines: string[] = [];
  private nextId = 1;
  private closed = false;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.id === undefined) {
        if (typeof msg.method === 'string') {
          this.notifications.push({ method: msg.method, params: msg.params });
        }
        return;
      }
      const id = Number(msg.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string };
        entry.reject(
          new Error(`MCP RPC Error [${String(errObj.code ?? -32603)}]: ${errObj.message ?? 'unknown'}`),
        );
      } else {
        entry.resolve(msg.result);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrLines.push(chunk.toString('utf8'));
    });

    child.on('exit', (code, signal) => {
      this.closed = true;
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        entry.reject(
          new Error(
            `MCP server exited unexpectedly (code=${String(code)}, signal=${String(signal)}). stderr=${this.stderrLines.join('')}`,
          ),
        );
      }
    });
  }

  static async spawnServer(args: string[]): Promise<McpStdioClient> {
    const child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const client = new McpStdioClient(child);
    await client.initialize();
    return client;
  }

  async initialize(): Promise<{
    protocolVersion: string;
    capabilities: Record<string, unknown>;
    serverInfo: { name: string; version: string };
  }> {
    const result = await this.request<{
      protocolVersion: string;
      capabilities: Record<string, unknown>;
      serverInfo: { name: string; version: string };
    }>('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'portloom-mcp-e2e-runner', version: '1.0.0' },
    });
    this.notify('notifications/initialized');
    return result;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const result = await this.request<{ tools: McpToolDefinition[] }>('tools/list', {});
    return result.tools;
  }

  async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<McpToolCallResult<T>> {
    return this.request<McpToolCallResult<T>>('tools/call', {
      name,
      arguments: args,
    });
  }

  async listResources(): Promise<McpResourceDefinition[]> {
    const result = await this.request<{ resources: McpResourceDefinition[] }>('resources/list', {});
    return result.resources;
  }

  async readResource(uri: string): Promise<{ uri: string; mimeType: string; text: string }> {
    const result = await this.request<{
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    }>('resources/read', { uri });
    const first = result.contents[0];
    if (!first) {
      throw new Error(`Empty response for resource '${uri}'.`);
    }
    return first;
  }

  consumeNotifications(): Array<{ method: string; params?: unknown }> {
    return this.notifications.splice(0, this.notifications.length);
  }

  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('MCP server process is already closed.'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      this.child.stdin.write(`${frame}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const frame = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.child.stdin.write(`${frame}\n`);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolveDone) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolveDone();
      }, 1500);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolveDone();
      });
      this.child.stdin.end();
    });
  }
}
