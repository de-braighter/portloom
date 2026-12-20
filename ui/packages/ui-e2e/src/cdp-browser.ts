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

export function resolveChromiumBinary(): string {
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
  throw new Error(
    'No Chromium/Chrome/Edge binary found. Set PORTLOOM_BROWSER_PATH to a Chrome or Edge executable.',
  );
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

export interface HygieneAuditReport {
  violations: string[];
  route: string;
  pageKey: string | null;
  pageState: string | null;
}

/**
 * Zero-dependency real headless Chromium driver speaking Chrome DevTools Protocol (CDP)
 * over Node's built-in WebSocket client.
 */
export class CdpBrowserSession {
  private proc: ChildProcess | undefined;
  private ws: WebSocket | undefined;
  private userDataDir: string | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private sessionId: string | undefined;
  private targetId: string | undefined;
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  static async launch(headless = true): Promise<CdpBrowserSession> {
    const session = new CdpBrowserSession();
    await session.startBrowser(headless);
    return session;
  }

  private async startBrowser(headless: boolean): Promise<void> {
    const binary = resolveChromiumBinary();
    this.userDataDir = mkdtempSync(join(tmpdir(), 'portloom-ui-e2e-'));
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
      }, 12000);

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
        rejectWs(new Error(`Chromium exited early with code ${String(code)}: ${stderrBuf}`));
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
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        if (msg.params?.type === 'error') {
          const argsArr = (msg.params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
          const text = argsArr.map((a) => a.description ?? String(a.value ?? '')).join(' ');
          this.consoleErrors.push(text);
        }
      }
    });

    await this.createFreshPage();
  }

  async createFreshPage(initScript?: string): Promise<void> {
    if (this.targetId) {
      try {
        await this.sendBrowserCommand('Target.closeTarget', { targetId: this.targetId });
      } catch {
        // Ignore already closed target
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

  async setViewport(width: number, height: number): Promise<void> {
    await this.sendPageCommand('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 768,
    });
  }

  async goto(url: string): Promise<void> {
    await this.sendPageCommand('Page.navigate', { url });
    await this.waitForUiQuiescence();
  }

  async waitForUiQuiescence(timeoutMs = 6000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ready = await this.evaluate<boolean>(`(() => {
        if (document.readyState !== 'complete') return false;
        const main = document.querySelector('main[data-pl-page]');
        if (!main) return false;
        const spinners = document.querySelectorAll('.spinner-border');
        return spinners.length === 0;
      })()`);
      if (ready) {
        // Give microtasks & Angular signals one final frame to settle
        await new Promise((r) => setTimeout(r, 60));
        return;
      }
      await new Promise((r) => setTimeout(r, 40));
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
      throw new Error(
        `Browser evaluation failed: ${details.exception?.description ?? details.text ?? 'unknown error'}`,
      );
    }
    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  async captureScreenshotBase64(): Promise<string> {
    const res = await this.sendPageCommand('Page.captureScreenshot', { format: 'png' });
    return String(res.data ?? '');
  }

  /**
   * Executes real in-browser WCAG-AA semantic, label, landmark, color-contrast,
   * i18n-leak, template-leak, and responsive horizontal-overflow checks.
   */
  async auditWcagAndHygiene(declaredI18nKeys: Iterable<string>): Promise<HygieneAuditReport> {
    const keysJson = JSON.stringify([...declaredI18nKeys]);
    const browserAudit = await this.evaluate<HygieneAuditReport>(`(() => {
      const violations = [];
      const main = document.querySelector('main[data-pl-page]');
      if (!main) {
        violations.push('WCAG Landmark: Missing <main data-pl-page="..."> landmark.');
      }

      // 1. Duplicate IDs check (WCAG 4.1.1)
      const seenIds = new Set();
      for (const el of document.querySelectorAll('[id]')) {
        if (el.id) {
          if (seenIds.has(el.id)) {
            violations.push('Duplicate DOM id="' + el.id + '"');
          }
          seenIds.add(el.id);
        }
      }

      const isVisible = (el) => {
        if (!el || el.closest('[hidden]') || el.closest('dialog:not([open])') || el.classList.contains('visually-hidden')) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const accessibleName = (el) => {
        const ariaLabel = el.getAttribute('aria-label');
        if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const txt = labelledBy
            .split(/\\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() || '')
            .join(' ')
            .trim();
          if (txt) return txt;
        }
        if (el.id) {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl && lbl.textContent?.trim()) return lbl.textContent.trim();
        }
        const parentLbl = el.closest('label');
        if (parentLbl && parentLbl.textContent?.trim()) return parentLbl.textContent.trim();
        return (el.textContent || el.getAttribute('title') || '').trim();
      };

      // 2. Form controls & buttons accessible names (WCAG 1.3.1 / 4.1.2)
      for (const ctrl of document.querySelectorAll('input, select, textarea, button')) {
        if (!isVisible(ctrl)) continue;
        if (ctrl.tagName === 'INPUT' && ctrl.getAttribute('type') === 'hidden') continue;
        if (!accessibleName(ctrl)) {
          violations.push('WCAG 4.1.2: Visible <' + ctrl.tagName.toLowerCase() + '> missing accessible name.');
        }
      }

      // 3. Open dialogs must carry role="dialog" or "alertdialog" and accessible name
      for (const dlg of document.querySelectorAll('dialog[open]')) {
        const role = dlg.getAttribute('role') || 'dialog';
        if (role !== 'dialog' && role !== 'alertdialog') {
          violations.push('Open <dialog> has invalid role="' + role + '"');
        }
        if (!accessibleName(dlg)) {
          violations.push('Open <dialog> missing accessible name (aria-label / aria-labelledby).');
        }
      }

      // 4. WCAG 1.4.3 Color Contrast (4.5:1 normal text, 3.0:1 large text) on interactive controls, labels, headers, and badges
      const parseRgba = (str) => {
        const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([0-9.]+))?\\)/.exec(str || '');
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
      };
      const effectiveBg = (el) => {
        let cur = el;
        while (cur && cur !== document.documentElement) {
          const c = parseRgba(window.getComputedStyle(cur).backgroundColor);
          if (c && c[3] >= 0.85) return c;
          cur = cur.parentElement;
        }
        return [255, 255, 255, 1];
      };
      const luminance = (rgb) => {
        const chan = (v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * chan(rgb[0]) + 0.7152 * chan(rgb[1]) + 0.0722 * chan(rgb[2]);
      };
      for (const item of document.querySelectorAll('button, a, label, th, [role="status"], [data-pl-tone], [data-pl-nav]')) {
        if (!isVisible(item) || item.hasAttribute('disabled') || item.getAttribute('aria-disabled') === 'true') continue;
        const txt = (item.textContent || '').trim();
        if (!txt) continue;
        const cs = window.getComputedStyle(item);
        const fg = parseRgba(cs.color);
        const bg = effectiveBg(item);
        if (fg && bg && fg[3] >= 0.85) {
          const fontSize = parseFloat(cs.fontSize) || 16;
          const fontWeight = parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 400);
          const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
          const minRatio = isLargeText ? 3.0 : 4.5;
          const l1 = luminance(fg);
          const l2 = luminance(bg);
          const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          if (ratio < minRatio) {
            violations.push(
              'WCAG 1.4.3 Contrast too low (' +
                ratio.toFixed(2) +
                ':1 < ' +
                minRatio.toFixed(1) +
                ':1) on "' +
                txt.slice(0, 30) +
                '"',
            );
          }
        }
      }

      // 5. i18n-Key & Mustache template leak checks
      const visibleText = document.body?.innerText || '';
      if (/\\{\\{[^}]+\\}\\}/.test(visibleText)) {
        violations.push('Unresolved Mustache template {{...}} leaked into visible DOM text.');
      }
      const i18nKeys = ${keysJson};
      for (const k of i18nKeys) {
        if (visibleText.includes(k)) {
          violations.push('Untranslated raw I18nKey "' + k + '" leaked into visible DOM text.');
        }
      }

      // 6. Responsive horizontal viewport overflow check
      if (document.documentElement.scrollWidth > window.innerWidth + 4) {
        violations.push(
          'Responsive overflow: scrollWidth (' +
            document.documentElement.scrollWidth +
            'px) exceeds viewport width (' +
            window.innerWidth +
            'px).',
        );
      }

      return {
        violations,
        route: window.location.pathname,
        pageKey: main ? main.getAttribute('data-pl-page') : null,
        pageState: main ? main.getAttribute('data-pl-state') : null,
      };
    })()`);

    for (const pe of this.pageErrors) {
      browserAudit.violations.push(`Uncaught page error: ${pe}`);
    }
    for (const ce of this.consoleErrors) {
      browserAudit.violations.push(`Console error: ${ce}`);
    }
    return browserAudit;
  }

  async close(): Promise<void> {
    try {
      this.ws?.close();
    } catch {
      // Ignore close error
    }
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
    if (this.userDataDir) {
      try {
        rmSync(this.userDataDir, { recursive: true, force: true });
      } catch {
        // Ignore Windows temp file lock race on exit
      }
    }
  }

  private sendBrowserCommand(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.sendRaw({ method, params });
  }

  private sendPageCommand(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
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
