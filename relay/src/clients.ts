import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { RelayCdpBrowser, resolveChromiumBinary } from './cdp-browser.ts';
import { httpRequestJson, normalizeEtag, roundMs } from './http-utils.ts';
import type { RelayPaths } from './infra.ts';
import { startSpaProxyServer, type SpaProxyServer } from './proxy-server.ts';
import {
  RELAY_CONSTANTS,
  type ClientDescriptor,
  type ClientOperationResult,
  type CreateOrderPayload,
  type OrderDto,
} from './types.ts';

export interface RelayClientDriver {
  descriptor: ClientDescriptor;
  createOrderDraft: (
    targetBackendUrl: string,
    token: string,
    payload: CreateOrderPayload,
  ) => Promise<ClientOperationResult<OrderDto>>;
  readOrder: (
    targetBackendUrl: string,
    token: string,
    orderId: string,
  ) => Promise<ClientOperationResult<OrderDto>>;
  triggerOrderFlow: (
    targetBackendUrl: string,
    token: string,
    orderId: string,
    operationId: 'submitOrder' | 'managerApprove' | 'cancelOrder',
    ifMatch?: string,
  ) => Promise<ClientOperationResult<OrderDto>>;
  close: () => Promise<void>;
}

interface CapturedApiCall {
  method: string;
  url: string;
  status: number;
  contentType: string;
  etag: string | null;
  bodyText: string;
  latencyMs: number;
}

function buildBrowserInitScript(apiBaseUrl: string, token: string): string {
  const sessionPayload = JSON.stringify({
    authenticated: true,
    token,
    actor: {
      userId: RELAY_CONSTANTS.ACTOR_MANAGER_ID,
      tenantId: RELAY_CONSTANTS.TENANT_ACME,
      email: 'relay@portloom.dev',
      displayName: 'Relay Manager',
      roles: ['MANAGER'],
      scopes: [...RELAY_CONSTANTS.ALL_SCOPES],
    },
    scopes: [...RELAY_CONSTANTS.ALL_SCOPES],
  });

  return `(() => {
    try {
      localStorage.setItem('portloom.transport', 'http');
      localStorage.setItem('portloom.apiBaseUrl', ${JSON.stringify(apiBaseUrl)});
      localStorage.setItem('portloom.locale', 'en');
      if (!window.__portloomRelayInit) {
        window.__portloomRelayInit = true;
        sessionStorage.setItem('portloom.session.v1', ${JSON.stringify(sessionPayload)});
      }
      window.__portloomRelayCalls = [];
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const method = ((init && init.method) || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url);
        const started = performance.now();
        const resp = await origFetch(input, init);
        const latencyMs = Math.round((performance.now() - started) * 10) / 10;
        if (urlStr.includes('/api/')) {
          const clone = resp.clone();
          let bodyText = '';
          try { bodyText = await clone.text(); } catch {}
          window.__portloomRelayCalls.push({
            method,
            url: urlStr,
            status: resp.status,
            contentType: resp.headers.get('content-type') || '',
            etag: resp.headers.get('etag'),
            bodyText,
            latencyMs,
          });
        }
        return resp;
      };
    } catch {}
  })();`;
}

function toClientResult<T>(call: CapturedApiCall | undefined, domProof?: string): ClientOperationResult<T> {
  if (!call) {
    return {
      ok: false,
      status: 0,
      etag: null,
      latencyMs: 0,
      data: null,
      rawText: '',
      contentType: '',
      error: 'No matching /api/ fetch call was captured in the browser.',
      domProof,
    };
  }
  let parsed: T | null = null;
  if (call.bodyText.trim().length > 0) {
    try {
      parsed = JSON.parse(call.bodyText) as T;
    } catch {
      parsed = null;
    }
  }
  return {
    ok: call.status >= 200 && call.status < 300,
    status: call.status,
    etag: normalizeEtag(call.etag),
    latencyMs: roundMs(call.latencyMs),
    data: parsed,
    rawText: call.bodyText,
    contentType: call.contentType,
    error: call.status >= 400 ? call.bodyText : undefined,
    domProof,
  };
}

class BrowserSpaClientDriver implements RelayClientDriver {
  readonly descriptor: ClientDescriptor;
  private readonly distDir: string;
  private proxy: SpaProxyServer | undefined;
  private browser: RelayCdpBrowser | undefined;

  constructor(descriptor: ClientDescriptor, distDir: string) {
    this.descriptor = descriptor;
    this.distDir = distDir;
  }

  private async ensureReady(targetBackendUrl: string): Promise<{ proxy: SpaProxyServer; browser: RelayCdpBrowser }> {
    if (!this.proxy) {
      this.proxy = await startSpaProxyServer(this.distDir, targetBackendUrl);
    } else {
      this.proxy.setTargetBackend(targetBackendUrl);
    }
    if (!this.browser) {
      this.browser = await RelayCdpBrowser.launch(true);
    }
    return { proxy: this.proxy, browser: this.browser };
  }

  async createOrderDraft(
    targetBackendUrl: string,
    token: string,
    payload: CreateOrderPayload,
  ): Promise<ClientOperationResult<OrderDto>> {
    const started = performance.now();
    const { proxy, browser } = await this.ensureReady(targetBackendUrl);
    await browser.createFreshPage(buildBrowserInitScript(proxy.baseUrl, token));
    const url = `${proxy.baseUrl}/orders?transport=http&apiBaseUrl=${encodeURIComponent(proxy.baseUrl)}`;
    await browser.goto(url);

    // Open createOrderDraft modal/dialog
    await browser.evaluate(`(() => {
      const inlineForm = document.querySelector('[data-pl-operation="createOrderDraft"] form');
      if (!inlineForm) {
        const btn = document.querySelector('button[data-pl-operation="createOrderDraft"]');
        if (!btn) throw new Error('createOrderDraft button not found on /orders');
        btn.click();
      }
    })()`);
    await browser.waitForUiQuiescence();

    // Fill asymmetric CreateOrderDto fields including dynamic sub-table lines
    const payloadJson = JSON.stringify(payload);
    await browser.evaluate(`(async () => {
      const data = ${payloadJson};
      const container =
        document.querySelector('dialog[open]') ||
        document.querySelector('[data-pl-operation="createOrderDraft"]') ||
        document;

      const setCtrl = (ctrl, val) => {
        if (!ctrl) return false;
        const proto =
          ctrl.tagName === 'TEXTAREA'
            ? HTMLTextAreaElement.prototype
            : ctrl.tagName === 'SELECT'
              ? HTMLSelectElement.prototype
              : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        ctrl.focus();
        if (desc && desc.set) {
          desc.set.call(ctrl, String(val ?? ''));
        } else {
          ctrl.value = String(val ?? '');
        }
        ctrl.dispatchEvent(new Event('input', { bubbles: true }));
        ctrl.dispatchEvent(new Event('change', { bubbles: true }));
        ctrl.blur();
        return true;
      };

      // Lookup field: customerId — wait for async searchCustomers dropdown option before selecting
      const custWrap = container.querySelector('[data-pl-field="customerId"]');
      if (custWrap) {
        const inp = custWrap.querySelector('input');
        if (inp) {
          inp.focus();
          inp.dispatchEvent(new Event('focus', { bubbles: true }));
          const optDeadline = Date.now() + 4000;
          let opt = null;
          while (Date.now() < optDeadline) {
            opt = custWrap.querySelector('[data-pl-option-value="' + data.customerId + '"]');
            if (opt) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          if (!opt) {
            const available = [...custWrap.querySelectorAll('[data-pl-option-value]')]
              .map((el) => el.getAttribute('data-pl-option-value'));
            const custCalls = (window.__portloomRelayCalls || [])
              .filter((c) => c.url.includes('/customers/search'))
              .map((c) => c.status + ':' + c.bodyText.slice(0, 300));
            throw new Error('Customer lookup option ' + data.customerId + ' did not appear. Available: ' + JSON.stringify(available) + ' | searchCalls=' + JSON.stringify(custCalls));
          }
          opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          opt.click();
          await new Promise((r) => setTimeout(r, 80));
        }
      }

      // Amount & currency select inside currency widget (or standalone currency field)
      const amountWrap = container.querySelector('[data-pl-field="amount"]');
      if (amountWrap) {
        setCtrl(amountWrap.querySelector('input'), data.amount);
        const curSel = amountWrap.querySelector('select');
        if (curSel && data.currency) {
          setCtrl(curSel, data.currency);
        }
      }
      const currencyWrap = container.querySelector('[data-pl-field="currency"]');
      if (currencyWrap) {
        setCtrl(currencyWrap.querySelector('input, select'), data.currency);
      }

      // Sub-table lines
      const linesWrap = container.querySelector('[data-pl-field="lines"]');
      if (linesWrap && Array.isArray(data.lines)) {
        for (let i = 0; i < data.lines.length; i++) {
          const line = data.lines[i];
          if (!container.querySelector('[data-pl-field="lines.' + i + '.position"]')) {
            const addBtn = linesWrap.querySelector('[data-pl-subtable-add="true"]');
            if (!addBtn) throw new Error('Sub-table add button missing for lines');
            addBtn.click();
            await new Promise((r) => setTimeout(r, 80));
          }
          setCtrl(container.querySelector('[data-pl-field="lines.' + i + '.position"]'), line.position);
          setCtrl(container.querySelector('[data-pl-field="lines.' + i + '.productId"]'), line.productId);
          setCtrl(container.querySelector('[data-pl-field="lines.' + i + '.quantity"]'), line.quantity);
        }
      }

      const submitBtn = container.querySelector('button[type="submit"]');
      if (!submitBtn) throw new Error('Submit button not found inside createOrderDraft form');
      submitBtn.click();
    })()`);

    const call = await waitForCapturedCall(browser, (c) => c.method === 'POST' && /\/api\/orders\/?$/.test(new URL(c.url).pathname), 8000);
    await browser.waitForUiQuiescence();
    const expectedStatus = extractOrderStatus(call?.bodyText);
    const domProof = await captureBrowserStatusProof(browser, expectedStatus, false);

    const result = toClientResult<OrderDto>(call, domProof);
    if (!call) {
      const diag = await browser.evaluate<string>(`(() => {
        const calls = (window.__portloomRelayCalls || []).map((c) => c.method + ' ' + c.url + ' -> ' + c.status);
        const invalid = [...document.querySelectorAll('[aria-invalid="true"], [role="alert"]')]
          .map((el) => el.getAttribute('data-pl-field') || el.textContent?.trim() || el.tagName);
        const fields = [...document.querySelectorAll('dialog[open] [data-pl-field]')]
          .map((el) => el.getAttribute('data-pl-field'));
        return 'calls=' + JSON.stringify(calls) + ' | invalid=' + JSON.stringify(invalid) + ' | dialogFields=' + JSON.stringify(fields);
      })()`);
      result.error = `${result.error ?? ''} | ${diag} | pageErrors=${JSON.stringify(browser.pageErrors)} | consoleErrors=${JSON.stringify(browser.consoleErrors)}`;
    }
    if (result.latencyMs === 0) {
      result.latencyMs = roundMs(performance.now() - started);
    }
    return result;
  }

  async readOrder(
    targetBackendUrl: string,
    token: string,
    orderId: string,
  ): Promise<ClientOperationResult<OrderDto>> {
    const { proxy, browser } = await this.ensureReady(targetBackendUrl);
    await browser.createFreshPage(buildBrowserInitScript(proxy.baseUrl, token));
    const url = `${proxy.baseUrl}/orders/${encodeURIComponent(orderId)}?transport=http&apiBaseUrl=${encodeURIComponent(proxy.baseUrl)}`;
    await browser.goto(url);

    const call = await waitForCapturedCall(
      browser,
      (c) => c.method === 'GET' && new URL(c.url).pathname.endsWith(`/api/orders/${orderId}`),
      8000,
    );
    await browser.waitForUiQuiescence();
    const expectedStatus = extractOrderStatus(call?.bodyText);
    const domProof = await captureBrowserStatusProof(browser, expectedStatus, true);
    return toClientResult<OrderDto>(call, domProof);
  }

  async triggerOrderFlow(
    targetBackendUrl: string,
    token: string,
    orderId: string,
    operationId: 'submitOrder' | 'managerApprove' | 'cancelOrder',
  ): Promise<ClientOperationResult<OrderDto>> {
    const { proxy, browser } = await this.ensureReady(targetBackendUrl);
    await browser.createFreshPage(buildBrowserInitScript(proxy.baseUrl, token));
    const url = `${proxy.baseUrl}/orders/${encodeURIComponent(orderId)}?transport=http&apiBaseUrl=${encodeURIComponent(proxy.baseUrl)}`;
    await browser.goto(url);

    await waitForCapturedCall(
      browser,
      (c) => c.method === 'GET' && new URL(c.url).pathname.endsWith(`/api/orders/${orderId}`),
      8000,
    );
    await browser.waitForUiQuiescence();

    // Wait briefly until flow button renders
    const clicked = await browser.evaluate<boolean>(`(async () => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const btn = document.querySelector('button[data-pl-operation="${operationId}"]');
        if (btn) {
          btn.click();
          return true;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    })()`);

    if (!clicked) {
      return {
        ok: false,
        status: 0,
        etag: null,
        latencyMs: 0,
        data: null,
        rawText: '',
        contentType: '',
        error: `Flow button [data-pl-operation="${operationId}"] not found in ${this.descriptor.label} for order ${orderId}`,
      };
    }

    if (operationId === 'cancelOrder') {
      await browser.waitForUiQuiescence();
      await browser.evaluate(`(() => {
        const dlg = document.querySelector('dialog[open][data-pl-dialog="confirm"]');
        const accept = dlg?.querySelector('button[data-pl-confirm="accept"]');
        if (accept) accept.click();
      })()`);
    }

    const suffix = operationId === 'submitOrder' ? '/submit' : operationId === 'managerApprove' ? '/approve' : '/cancel';
    const call = await waitForCapturedCall(
      browser,
      (c) => c.method === 'POST' && new URL(c.url).pathname.endsWith(`/api/orders/${orderId}${suffix}`),
      8000,
    );
    await browser.waitForUiQuiescence();

    const expectedStatus = extractOrderStatus(call?.bodyText);
    const domProof = await captureBrowserStatusProof(browser, expectedStatus, true);
    return toClientResult<OrderDto>(call, domProof);
  }

  async close(): Promise<void> {
    await this.browser?.close();
    await this.proxy?.close();
    this.browser = undefined;
    this.proxy = undefined;
  }
}

function extractOrderStatus(bodyText: string | undefined): string | undefined {
  if (!bodyText || !bodyText.trim().startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(bodyText) as { status?: unknown };
    return typeof parsed.status === 'string' && parsed.status.length > 0 ? parsed.status : undefined;
  } catch {
    return undefined;
  }
}

async function captureBrowserStatusProof(
  browser: RelayCdpBrowser,
  expectedStatus: string | undefined,
  includeFlows: boolean,
): Promise<string> {
  const wantJson = JSON.stringify(expectedStatus ? expectedStatus.toUpperCase() : '');
  return browser.evaluate<string>(`(async () => {
    const want = ${wantJson};
    const deadline = Date.now() + (want ? 2500 : 0);
    let badgeText = 'none';
    while (true) {
      const badges = [...document.querySelectorAll('[data-pl-field="status"][data-pl-tone]')]
        .map((el) => (el.textContent || '').trim())
        .filter((t) => t.length > 0);
      if (want) {
        const match = badges.find((t) => t.toUpperCase() === want);
        if (match) {
          badgeText = match;
          break;
        }
      } else if (badges[0]) {
        badgeText = badges[0];
        break;
      }
      if (Date.now() >= deadline) {
        if (badges[0]) badgeText = badges[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!${String(includeFlows)}) {
      return 'route=' + window.location.pathname + ', badge=' + badgeText;
    }
    const flowBtns = [...document.querySelectorAll('[data-pl-flow-bar="true"] button[data-pl-operation]:not([data-pl-blocked-reason])')]
      .map((b) => b.getAttribute('data-pl-operation'));
    return 'route=' + window.location.pathname + ', badge=' + badgeText + ', flows=' + JSON.stringify(flowBtns);
  })()`);
}

async function waitForCapturedCall(
  browser: RelayCdpBrowser,
  predicate: (call: CapturedApiCall) => boolean,
  timeoutMs: number,
): Promise<CapturedApiCall | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const calls = await browser.evaluate<CapturedApiCall[]>('window.__portloomRelayCalls || []');
    const matched = [...(calls ?? [])].reverse().find((c) => {
      try {
        return predicate(c);
      } catch {
        return false;
      }
    });
    if (matched) return matched;
    await new Promise((r) => setTimeout(r, 60));
  }
  return undefined;
}

class CompiledGoUiClientDriver implements RelayClientDriver {
  readonly descriptor: ClientDescriptor;
  private readonly driverExe: string;
  private readonly contractsDir: string;

  constructor(descriptor: ClientDescriptor, driverExe: string, contractsDir: string) {
    this.descriptor = descriptor;
    this.driverExe = driverExe;
    this.contractsDir = contractsDir;
  }

  private async invoke(args: string[]): Promise<ClientOperationResult<OrderDto>> {
    const proc = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveProc) => {
      const child = spawn(this.driverExe, ['-contracts-dir', this.contractsDir, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
      const timer = setTimeout(() => {
        child.kill();
      }, 20000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolveProc({
          status: code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolveProc({ status: -1, stdout: '', stderr: String(err) });
      });
    });
    const stdout = proc.stdout.trim();
    if (!stdout) {
      return {
        ok: false,
        status: 0,
        etag: null,
        latencyMs: 0,
        data: null,
        rawText: '',
        contentType: '',
        error: `${this.descriptor.id} driver failed (status=${String(proc.status)}): ${proc.stderr ?? ''}`,
      };
    }
    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      status: number;
      etag?: string;
      latencyMs: number;
      data?: OrderDto;
      domProof?: string;
      error?: { title?: string; detail?: string; errorCode?: string };
    };
    const domProof = typeof parsed.domProof === 'string' && parsed.domProof.trim().length > 0
      ? parsed.domProof.trim()
      : undefined;
    if (parsed.ok && !domProof) {
      return {
        ok: false,
        status: parsed.status,
        etag: normalizeEtag(parsed.etag),
        latencyMs: roundMs(parsed.latencyMs),
        data: parsed.data ?? null,
        rawText: stdout,
        contentType: 'application/json',
        error: `${this.descriptor.id} driver returned ok=true without rendered UI domProof`,
      };
    }
    return {
      ok: parsed.ok,
      status: parsed.status,
      etag: normalizeEtag(parsed.etag),
      latencyMs: roundMs(parsed.latencyMs),
      data: parsed.data ?? null,
      rawText: stdout,
      contentType: parsed.ok ? 'application/json' : 'application/problem+json',
      error: parsed.error ? `${parsed.error.errorCode ?? parsed.error.title}: ${parsed.error.detail}` : undefined,
      domProof,
    };
  }

  async createOrderDraft(targetBackendUrl: string, token: string, payload: CreateOrderPayload): Promise<ClientOperationResult<OrderDto>> {
    return this.invoke([
      '-api-url',
      targetBackendUrl,
      '-token',
      token,
      '-operation',
      'createOrderDraft',
      '-navigate',
      '/orders',
      '-body',
      JSON.stringify(payload),
    ]);
  }

  async readOrder(targetBackendUrl: string, token: string, orderId: string): Promise<ClientOperationResult<OrderDto>> {
    return this.invoke([
      '-api-url',
      targetBackendUrl,
      '-token',
      token,
      '-operation',
      'getOrder',
      '-navigate',
      `/orders/${orderId}`,
      '-id',
      orderId,
    ]);
  }

  async triggerOrderFlow(
    targetBackendUrl: string,
    token: string,
    orderId: string,
    operationId: 'submitOrder' | 'managerApprove' | 'cancelOrder',
    ifMatch?: string,
  ): Promise<ClientOperationResult<OrderDto>> {
    const args = [
      '-api-url',
      targetBackendUrl,
      '-token',
      token,
      '-operation',
      operationId,
      '-navigate',
      `/orders/${orderId}`,
      '-id',
      orderId,
    ];
    if (ifMatch) {
      args.push('-if-match', ifMatch);
    }
    return this.invoke(args);
  }

  async close(): Promise<void> {
    // Stateless per invocation; Win32 HWNDs and TUI ScreenBuffers are cleanly destroyed before driver exit
  }
}

class Win32UiClientDriver extends CompiledGoUiClientDriver {}

class TuiScreenClientDriver extends CompiledGoUiClientDriver {}

class McpStdioClientDriver implements RelayClientDriver {
  readonly descriptor: ClientDescriptor;
  private readonly cliPath: string;
  private readonly contractsDir: string;

  constructor(descriptor: ClientDescriptor, cliPath: string, contractsDir: string) {
    this.descriptor = descriptor;
    this.cliPath = cliPath;
    this.contractsDir = contractsDir;
  }

  private async runMcpSession(
    targetBackendUrl: string,
    token: string,
    initialRoute: string,
    calls: Array<{ name: string; args: Record<string, unknown> }>,
  ): Promise<Array<{ isError: boolean; data: Record<string, unknown>; latencyMs: number; rawText: string }>> {
    const sessionJson = JSON.stringify({
      authenticated: true,
      token,
      actor: {
        userId: RELAY_CONSTANTS.ACTOR_MANAGER_ID,
        tenantId: RELAY_CONSTANTS.TENANT_ACME,
        email: 'relay@portloom.dev',
        displayName: 'Relay MCP Agent',
        roles: ['MANAGER'],
        scopes: [...RELAY_CONSTANTS.ALL_SCOPES],
      },
      scopes: [...RELAY_CONSTANTS.ALL_SCOPES],
    });

    const proc = spawn(
      process.execPath,
      [
        this.cliPath,
        '--ui',
        join(this.contractsDir, 'orders.ui.portloom.yaml'),
        '--openapi',
        join(this.contractsDir, 'orders.openapi.yaml'),
        '--api',
        targetBackendUrl,
        '--locale',
        'en',
        '--initial-route',
        initialRoute,
        '--session-json',
        sessionJson,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const pending = new Map<number, (msg: { result?: unknown; error?: { message: string } }) => void>();
    const rl = createInterface({ input: proc.stdout! });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        const msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: { message: string } };
        if (typeof msg.id === 'number') {
          const resolve = pending.get(msg.id);
          if (resolve) {
            pending.delete(msg.id);
            resolve(msg);
          }
        }
      } catch {
        // Ignore non-JSON stdout noise
      }
    });

    let nextId = 1;
    const rpc = (method: string, params: Record<string, unknown>): Promise<{ result?: unknown; error?: { message: string } }> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP RPC ${method} timed out`));
        }, 12000);
        pending.set(id, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    };

    try {
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'portloom-relay', version: '1.0.0' },
      });
      const results: Array<{ isError: boolean; data: Record<string, unknown>; latencyMs: number; rawText: string }> = [];
      for (const call of calls) {
        const started = performance.now();
        const resp = await rpc('tools/call', { name: call.name, arguments: call.args });
        const latencyMs = roundMs(performance.now() - started);
        if (resp.error) {
          results.push({ isError: true, data: { error: resp.error.message }, latencyMs, rawText: JSON.stringify(resp.error) });
          continue;
        }
        const toolRes = (resp.result ?? {}) as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
        const rawText = toolRes.content?.[0]?.text ?? JSON.stringify(toolRes.structuredContent ?? {});
        const data = (toolRes.structuredContent ?? {}) as Record<string, unknown>;
        results.push({ isError: Boolean(toolRes.isError), data, latencyMs, rawText });
      }
      return results;
    } finally {
      rl.close();
      try {
        proc.stdin?.end();
        proc.kill();
      } catch {
        // Already exited
      }
    }
  }

  async createOrderDraft(targetBackendUrl: string, token: string, payload: CreateOrderPayload): Promise<ClientOperationResult<OrderDto>> {
    const [res] = await this.runMcpSession(targetBackendUrl, token, '/orders', [
      { name: 'portloom_act', args: { operationId: 'createOrderDraft', input: payload } },
    ]);
    const actRes = res?.data ?? {};
    const ok = Boolean(res && !res.isError && actRes.ok !== false);
    const data = (actRes.data ?? actRes.entity ?? null) as OrderDto | null;
    const status = Number(actRes.status ?? (ok ? 201 : 0));
    const etag = normalizeEtag(typeof actRes.etag === 'string' ? actRes.etag : null);
    return {
      ok,
      status,
      etag,
      latencyMs: res?.latencyMs ?? 0,
      data,
      rawText: res?.rawText ?? '',
      contentType: ok ? 'application/json' : 'application/problem+json',
      error: ok ? undefined : res?.rawText,
      domProof: 'MCP tools/call portloom_act(createOrderDraft)',
    };
  }

  async readOrder(targetBackendUrl: string, token: string, orderId: string): Promise<ClientOperationResult<OrderDto>> {
    const [res] = await this.runMcpSession(targetBackendUrl, token, `/orders/${orderId}`, [
      { name: 'portloom_navigate', args: { route: `/orders/${orderId}` } },
    ]);
    const snap = res?.data ?? {};
    const entity = (snap.entity ?? (snap.data as Record<string, unknown> | undefined)?.self ?? null) as OrderDto | null;
    const ok = Boolean(res && !res.isError && entity && typeof entity.id === 'string');
    return {
      ok,
      status: ok ? 200 : Number(snap.status ?? 0),
      etag: normalizeEtag(typeof snap.etag === 'string' ? snap.etag : null),
      latencyMs: res?.latencyMs ?? 0,
      data: entity,
      rawText: res?.rawText ?? '',
      contentType: 'application/json',
      error: ok ? undefined : res?.rawText,
      domProof: 'MCP tools/call portloom_navigate',
    };
  }

  async triggerOrderFlow(
    targetBackendUrl: string,
    token: string,
    orderId: string,
    operationId: 'submitOrder' | 'managerApprove' | 'cancelOrder',
    ifMatch?: string,
  ): Promise<ClientOperationResult<OrderDto>> {
    const args: Record<string, unknown> = { operationId };
    if (operationId === 'cancelOrder') args.confirm = true;
    if (ifMatch) args.ifMatch = ifMatch;
    const [res] = await this.runMcpSession(targetBackendUrl, token, `/orders/${orderId}`, [
      { name: 'portloom_act', args },
    ]);
    const actRes = res?.data ?? {};
    const ok = Boolean(res && !res.isError && actRes.ok !== false);
    const data = (actRes.data ?? actRes.entity ?? null) as OrderDto | null;
    const status = Number(actRes.status ?? (ok ? 200 : 0));
    const etag = normalizeEtag(typeof actRes.etag === 'string' ? actRes.etag : null);
    return {
      ok,
      status,
      etag,
      latencyMs: res?.latencyMs ?? 0,
      data,
      rawText: res?.rawText ?? '',
      contentType: ok ? 'application/json' : 'application/problem+json',
      error: ok ? undefined : res?.rawText,
      domProof: `MCP tools/call portloom_act(${operationId})`,
    };
  }

  async close(): Promise<void> {
    // Stateless per call
  }
}

class HttpDirectClientDriver implements RelayClientDriver {
  readonly descriptor: ClientDescriptor = {
    id: 'http-direct',
    kind: 'http',
    label: 'Direct OpenAPI HTTP/JSON Probe',
    status: 'ACTIVE',
  };

  async createOrderDraft(targetBackendUrl: string, token: string, payload: CreateOrderPayload): Promise<ClientOperationResult<OrderDto>> {
    return httpRequestJson<OrderDto>({
      url: `${targetBackendUrl}/api/orders`,
      method: 'POST',
      token,
      body: payload,
    });
  }

  async readOrder(targetBackendUrl: string, token: string, orderId: string): Promise<ClientOperationResult<OrderDto>> {
    return httpRequestJson<OrderDto>({
      url: `${targetBackendUrl}/api/orders/${encodeURIComponent(orderId)}`,
      method: 'GET',
      token,
    });
  }

  async triggerOrderFlow(
    targetBackendUrl: string,
    token: string,
    orderId: string,
    operationId: 'submitOrder' | 'managerApprove' | 'cancelOrder',
    ifMatch?: string,
  ): Promise<ClientOperationResult<OrderDto>> {
    const suffix = operationId === 'submitOrder' ? 'submit' : operationId === 'managerApprove' ? 'approve' : 'cancel';
    return httpRequestJson<OrderDto>({
      url: `${targetBackendUrl}/api/orders/${encodeURIComponent(orderId)}/${suffix}`,
      method: 'POST',
      token,
      ifMatch,
    });
  }

  async close(): Promise<void> {
    // No persistent resources
  }
}

function buildWin32RelayDriver(paths: RelayPaths): string {
  const driverDir = join(paths.relayRoot, 'win32-driver');
  const binDir = join(paths.relayRoot, '.cache');
  mkdirSync(binDir, { recursive: true });
  const exeName = process.platform === 'win32' ? 'win32-relay-driver.exe' : 'win32-relay-driver';
  const outPath = join(binDir, exeName);
  rmSync(outPath, { force: true });
  execFileSync('go', ['build', '-o', outPath, '.'], {
    cwd: driverDir,
    stdio: 'pipe',
  });
  return outPath;
}

function buildTuiRelayDriver(paths: RelayPaths): string {
  const driverDir = join(paths.relayRoot, 'tui-driver');
  const binDir = join(paths.relayRoot, '.cache');
  mkdirSync(binDir, { recursive: true });
  const exeName = process.platform === 'win32' ? 'tui-relay-driver.exe' : 'tui-relay-driver';
  const outPath = join(binDir, exeName);
  rmSync(outPath, { force: true });
  execFileSync('go', ['build', '-o', outPath, '.'], {
    cwd: driverDir,
    stdio: 'pipe',
  });
  return outPath;
}

export function discoverClients(paths: RelayPaths): {
  active: RelayClientDriver[];
  inventory: ClientDescriptor[];
} {
  const active: RelayClientDriver[] = [];
  const inventory: ClientDescriptor[] = [];
  const browserBinary = resolveChromiumBinary();

  // 1. Web SPA Browser Clients (Angular, React, Vue 3)
  const webClients: Array<{ id: string; label: string; distDir: string }> = [
    { id: 'angular', label: 'Angular 19 UI (Headless CDP)', distDir: join(paths.portloomRoot, 'ui', 'examples', 'orders-ui', 'dist') },
    { id: 'react', label: 'React 19 UI (Headless CDP)', distDir: join(paths.portloomRoot, 'ui', 'examples', 'orders-ui-react', 'dist') },
    { id: 'vue', label: 'Vue 3 UI (Headless CDP)', distDir: join(paths.portloomRoot, 'ui', 'examples', 'orders-ui-vue', 'dist') },
  ];

  for (const wc of webClients) {
    if (!browserBinary) {
      inventory.push({
        id: wc.id,
        kind: 'browser',
        label: wc.label,
        status: 'UNAVAILABLE',
        reason: 'No Chromium/Chrome/Edge executable found',
        targetPath: wc.distDir,
      });
      continue;
    }
    if (!existsSync(join(wc.distDir, 'index.html'))) {
      inventory.push({
        id: wc.id,
        kind: 'browser',
        label: wc.label,
        status: 'UNAVAILABLE',
        reason: `${join(wc.distDir, 'index.html')} not built`,
        targetPath: wc.distDir,
      });
      continue;
    }
    const descriptor: ClientDescriptor = {
      id: wc.id,
      kind: 'browser',
      label: wc.label,
      status: 'ACTIVE',
      targetPath: wc.distDir,
    };
    active.push(new BrowserSpaClientDriver(descriptor, wc.distDir));
    inventory.push(descriptor);
  }

  // 2. Native Win32 Go UI Engine (real win32/pkg/win32kit offscreen HWND + uiclient.HttpTransport)
  if (process.platform === 'win32' && existsSync(join(paths.portloomRoot, 'win32', 'pkg', 'win32kit', 'appwindow.go'))) {
    try {
      const driverExe = buildWin32RelayDriver(paths);
      const descriptor: ClientDescriptor = {
        id: 'win32-uiclient',
        kind: 'native',
        label: 'Windows Native Win32 HWND UI (win32kit.AppWindow)',
        status: 'ACTIVE',
        targetPath: driverExe,
      };
      active.push(new Win32UiClientDriver(descriptor, driverExe, paths.uiContractsDir));
      inventory.push(descriptor);
    } catch (err) {
      inventory.push({
        id: 'win32-uiclient',
        kind: 'native',
        label: 'Windows Native Win32 HWND UI (win32kit.AppWindow)',
        status: 'FAILED_START',
        reason: err instanceof Error ? err.message.slice(0, 400) : String(err),
      });
    }
  } else {
    inventory.push({
      id: 'win32-uiclient',
      kind: 'native',
      label: 'Windows Native Win32 HWND UI (win32kit.AppWindow)',
      status: 'UNAVAILABLE',
      reason: process.platform !== 'win32' ? 'Win32 HWND client requires Windows OS' : 'win32/pkg/win32kit not found',
    });
  }

  // 3. TUI client (real tui/pkg/tuikit 120x40 ScreenBuffer + uiclient.HttpTransport)
  const tuiExe = join(paths.portloomRoot, 'tui', process.platform === 'win32' ? 'orders-tui.exe' : 'orders-tui');
  if (existsSync(join(paths.portloomRoot, 'tui', 'pkg', 'tuikit', 'app.go'))) {
    try {
      const tuiDriverExe = buildTuiRelayDriver(paths);
      const descriptor: ClientDescriptor = {
        id: 'tui',
        kind: 'cli',
        label: 'Terminal TUI (tuikit 120x40 ScreenBuffer)',
        status: 'ACTIVE',
        targetPath: tuiDriverExe,
      };
      active.push(new TuiScreenClientDriver(descriptor, tuiDriverExe, paths.uiContractsDir));
      inventory.push(descriptor);
    } catch (err) {
      inventory.push({
        id: 'tui',
        kind: 'cli',
        label: 'Terminal TUI (tuikit 120x40 ScreenBuffer)',
        status: 'FAILED_START',
        reason: err instanceof Error ? err.message.slice(0, 400) : String(err),
        targetPath: tuiExe,
      });
    }
  } else {
    inventory.push({
      id: 'tui',
      kind: 'cli',
      label: 'Terminal TUI (tuikit 120x40 ScreenBuffer)',
      status: 'UNAVAILABLE',
      reason: 'tui/pkg/tuikit/app.go not found',
      targetPath: tuiExe,
    });
  }

  // 4. MCP AI-Agent client (real stdio JSON-RPC 2.0 server from mcp-client/dist/cli.js)
  const mcpCli = join(paths.portloomRoot, 'mcp-client', 'dist', 'cli.js');
  if (existsSync(mcpCli)) {
    const descriptor: ClientDescriptor = {
      id: 'mcp-client',
      kind: 'mcp',
      label: 'Headless MCP AI-Agent Client (stdio JSON-RPC 2.0)',
      status: 'ACTIVE',
      targetPath: mcpCli,
    };
    active.push(new McpStdioClientDriver(descriptor, mcpCli, paths.uiContractsDir));
    inventory.push(descriptor);
  } else {
    inventory.push({
      id: 'mcp-client',
      kind: 'mcp',
      label: 'Headless MCP AI-Agent Client (stdio JSON-RPC 2.0)',
      status: 'UNAVAILABLE',
      reason: 'mcp-client/dist/cli.js not built',
      targetPath: mcpCli,
    });
  }

  // 5. Direct OpenAPI HTTP/JSON control probe
  const httpDriver = new HttpDirectClientDriver();
  active.push(httpDriver);
  inventory.push(httpDriver.descriptor);

  return { active, inventory };
}
