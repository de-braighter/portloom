import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATE_BROWSERS_WIN = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const CANDIDATE_BROWSERS_MAC = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const CANDIDATE_BROWSERS_LINUX = [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
];

export function resolveChromiumBinary(): string | null {
  const fromEnv = process.env.PORTLOOM_BROWSER_PATH;
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }
  const candidates =
    process.platform === 'win32'
      ? CANDIDATE_BROWSERS_WIN
      : process.platform === 'darwin'
        ? CANDIDATE_BROWSERS_MAC
        : CANDIDATE_BROWSERS_LINUX;
  for (const c of candidates) {
    if (existsSync(c)) {
      return c;
    }
  }
  return null;
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

/**
 * Zero-dependency real headless Chromium/Edge driver speaking CDP over Node 24's built-in WebSocket.
 */
export class RelayCdpBrowser {
  private proc: ChildProcess | undefined;
  private ws: WebSocket | undefined;
  private userDataDir: string | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private sessionId: string | undefined;
  private targetId: string | undefined;
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  static async launch(headless = true): Promise<RelayCdpBrowser> {
    const browser = new RelayCdpBrowser();
    await browser.start(headless);
    return browser;
  }

  private async start(headless: boolean): Promise<void> {
    const binary = resolveChromiumBinary();
    if (!binary) {
      throw new Error('No Chromium/Chrome/Edge executable found. Set PORTLOOM_BROWSER_PATH.');
    }
    this.userDataDir = mkdtempSync(join(tmpdir(), 'portloom-relay-cdp-'));
    const args = [
      ...(headless ? ['--headless=new'] : []),
      ...(process.platform === 'linux' && process.env.CI
        ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        : []),
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      `--user-data-dir=${this.userDataDir}`,
      'about:blank',
    ];

    this.proc = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });

    const wsEndpoint = await new Promise<string>((resolveWs, rejectWs) => {
      let stderrBuf = '';
      const timer = setTimeout(() => {
        rejectWs(new Error(`Timed out waiting for Chromium CDP endpoint. Stderr: ${stderrBuf}`));
      }, 15000);

      this.proc!.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const match = /DevTools listening on (ws:\/\/[^\r\n]+)/.exec(stderrBuf);
        if (match?.[1]) {
          clearTimeout(timer);
          resolveWs(match[1].trim());
        }
      });

      this.proc!.once('exit', (code) => {
        clearTimeout(timer);
        rejectWs(new Error(`Chromium exited early (${String(code)}): ${stderrBuf}`));
      });
    });

    this.ws = new WebSocket(wsEndpoint);
    await new Promise<void>((res, rej) => {
      this.ws!.addEventListener('open', () => res(), { once: true });
      this.ws!.addEventListener('error', (ev) => rej(new Error(`CDP WebSocket error: ${String(ev)}`)), {
        once: true,
      });
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
        error?: { message: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description ?? details?.text ?? 'Uncaught page exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const argsArr = (msg.params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
        this.consoleErrors.push(argsArr.map((a) => a.description ?? String(a.value ?? '')).join(' '));
      }
    });

    await this.createFreshPage();
  }

  async createFreshPage(initScript?: string): Promise<void> {
    if (this.targetId) {
      try {
        await this.sendBrowserCommand('Target.closeTarget', { targetId: this.targetId });
      } catch {
        // Target may already be closed
      }
    }
    this.consoleErrors.length = 0;
    this.pageErrors.length = 0;

    const created = await this.sendBrowserCommand('Target.createTarget', { url: 'about:blank' });
    this.targetId = String(created.targetId);
    const attached = await this.sendBrowserCommand('Target.attachToTarget', {
      targetId: this.targetId,
      flatten: true,
    });
    this.sessionId = String(attached.sessionId);

    await this.sendPageCommand('Page.enable', {});
    await this.sendPageCommand('Runtime.enable', {});
    await this.sendPageCommand('DOM.enable', {});

    if (initScript) {
      await this.sendPageCommand('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
    }
  }

  async goto(url: string, timeoutMs = 8000): Promise<void> {
    await this.sendPageCommand('Page.navigate', { url });
    await this.waitForUiQuiescence(timeoutMs);
  }

  async waitForUiQuiescence(timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ready = await this.evaluate<boolean>(`(() => {
        if (document.readyState !== 'complete') return false;
        const main = document.querySelector('main[data-pl-page]');
        if (!main) return false;
        return document.querySelectorAll('.spinner-border').length === 0;
      })()`);
      if (ready) {
        await new Promise((r) => setTimeout(r, 80));
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const res = await this.sendPageCommand('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const details = res.exceptionDetails as { text?: string; exception?: { description?: string } };
      throw new Error(`Browser eval failed: ${details.exception?.description ?? details.text ?? 'unknown error'}`);
    }
    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  async close(): Promise<void> {
    try {
      this.ws?.close();
    } catch {
      // Ignore close race
    }
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
    if (this.userDataDir) {
      try {
        rmSync(this.userDataDir, { recursive: true, force: true });
      } catch {
        // Ignore Windows temp file lock race
      }
    }
  }

  private sendBrowserCommand(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.sendRaw({ method, params });
  }

  private sendPageCommand(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.sessionId) {
      throw new Error('No active CDP page session.');
    }
    return this.sendRaw({ sessionId: this.sessionId, method, params });
  }

  private sendRaw(payload: {
    sessionId?: string;
    method: string;
    params: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP WebSocket is not open.');
    }
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      this.ws!.send(JSON.stringify({ id, ...payload }));
    });
  }
}
