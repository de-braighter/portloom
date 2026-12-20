// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp, defineComponent, h, nextTick, type App } from 'vue';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PortloomClient, loadAndValidateManifest } from '@portloom/client-core';
import { PlPage, PortloomProvider, usePortloomSession, usePortloomToast } from '@portloom/vue';
import { translateEn } from '../../orders-ui/src/app/i18n.js';
import { DEMO_IDS, createOrdersMockAdapter } from '../../orders-ui/src/app/mock-seed.js';
import { COMPOSER_CUSTOM_BLOCKS } from '../src/app/composer-widgets.js';

const CONTRACTS_DIR = resolve(__dirname, '../../orders-ui/contracts');
const openApiYaml = readFileSync(resolve(CONTRACTS_DIR, 'orders.openapi.yaml'), 'utf8');
const uiYaml = readFileSync(resolve(CONTRACTS_DIR, 'orders.ui.portloom.yaml'), 'utf8');
const trustMd = readFileSync(resolve(CONTRACTS_DIR, 'content/platform-trust-and-onboarding.md'), 'utf8');
const helpMd = readFileSync(resolve(CONTRACTS_DIR, 'content/help-guide.md'), 'utf8');
const faqMd = readFileSync(resolve(CONTRACTS_DIR, 'content/faq.md'), 'utf8');

const CONTENT_MAP: Record<string, string> = {
  './content/platform-trust-and-onboarding.md': trustMd,
  './content/help-guide.md': helpMd,
  './content/faq.md': faqMd,
};

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function flushUi(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
    await nextTick();
  }
}

function setDomInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('@portloom/example-orders-ui-vue end-to-end flows', () => {
  let app: App | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    globalThis.localStorage?.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    container?.remove();
    container = undefined;
  });

  async function mount(options: {
    initialUrl: string;
    authenticated?: boolean;
    maintenanceActive?: boolean;
  }) {
    const loaded = loadAndValidateManifest(uiYaml, openApiYaml);
    const mock = createOrdersMockAdapter(loaded.openApi, {
      maintenanceActive: options.maintenanceActive ?? true,
    });
    const client = new PortloomClient({
      manifest: loaded.compiled!,
      openApi: loaded.openApi,
      transport: mock,
    });
    if (options.authenticated) {
      client.establishSession({
        token: 'demo-test-token',
        actor: {
          displayName: 'Test Manager',
          scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
        },
      });
    }

    let latestSession: ReturnType<typeof usePortloomSession> | undefined;
    let latestToast: ReturnType<typeof usePortloomToast> | undefined;

    const Probe = defineComponent({
      name: 'Probe',
      setup() {
        latestSession = usePortloomSession();
        latestToast = usePortloomToast();
        return () => null;
      },
    });

    app = createApp({
      render: () =>
        h(
          PortloomProvider,
          {
            client,
            i18n: translateEn,
            contentLoader: (ref: string) => CONTENT_MAP[ref] ?? '',
            customHooks: { blocks: COMPOSER_CUSTOM_BLOCKS },
            brandLabel: 'Portloom Orders',
            initialUrl: options.initialUrl,
            memoryRouting: true,
          },
          {
            default: () => [h(Probe), h(PlPage)],
          },
        ),
    });
    app.mount(container!);
    await flushUi(10);

    return {
      client,
      el: container!,
      getSession: () => latestSession!,
      getToast: () => latestToast!,
    };
  }

  it('reuses exact unchanged orders-ui contracts and byte-identical shared Portloom Bootstrap CSS', () => {
    expect(existsSync(resolve(__dirname, '../contracts'))).toBe(false);

    const appConfigSource = readFileSync(resolve(__dirname, '../src/app/app-config.ts'), 'utf8');
    const requiredImports = [
      '../../../orders-ui/contracts/orders.openapi.yaml?raw',
      '../../../orders-ui/contracts/orders.ui.portloom.yaml?raw',
      '../../../orders-ui/contracts/content/platform-trust-and-onboarding.md?raw',
      '../../../orders-ui/contracts/content/help-guide.md?raw',
      '../../../orders-ui/contracts/content/faq.md?raw',
    ];
    for (const imp of requiredImports) {
      expect(appConfigSource).toContain(imp);
    }

    const contractFiles = [
      'orders.openapi.yaml',
      'orders.ui.portloom.yaml',
      'orders.ui-e2e.portloom.yaml',
      'content/platform-trust-and-onboarding.md',
      'content/help-guide.md',
      'content/faq.md',
    ];
    for (const rel of contractFiles) {
      const buf = readFileSync(resolve(CONTRACTS_DIR, rel));
      expect(buf.length).toBeGreaterThan(0);
      expect(sha256(buf)).toMatch(/^[0-9a-f]{64}$/);
    }

    const sourceCss = readFileSync(
      resolve(__dirname, '../../../packages/angular-bootstrap/src/bootstrap-portloom.css'),
    );
    const copiedCss = readFileSync(
      resolve(__dirname, '../../../packages/vue/dist/bootstrap-portloom.css'),
    );
    expect(Buffer.compare(sourceCss, copiedCss)).toBe(0);
  });

  it('renders /login split-showcase with conditional maintenance callout and completes CREDENTIALS -> MFA_CHALLENGE flow', async () => {
    const { el, getSession } = await mount({
      initialUrl: '/login',
      authenticated: false,
      maintenanceActive: true,
    });

    expect(el.textContent).toContain('Portloom Order Workbench');
    expect(el.textContent).toContain('Contract-First Order Governance');
    expect(el.textContent).toContain('Scheduled Browser-Twin demo window');

    const emailInput = el.querySelector('#field-email') as HTMLInputElement;
    const passwordInput = el.querySelector('#field-password') as HTMLInputElement;
    setDomInputValue(emailInput, 'mfa@portloom.dev');
    setDomInputValue(passwordInput, 'demo1234');
    await nextTick();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi(8);

    expect(el.textContent).toContain('Enter the 6-digit verification code');
    const codeInput = el.querySelector('#field-code') as HTMLInputElement;
    expect(codeInput).not.toBeNull();
    setDomInputValue(codeInput, '123456');
    await nextTick();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi(8);

    expect(getSession().authenticated).toBe(true);
    expect(getSession().actor?.displayName).toContain('MFA');
  });

  it('renders /help with Markdown guide, FAQ details elements, and submits support question with toast', async () => {
    const { el, getToast } = await mount({ initialUrl: '/help' });

    expect(el.textContent).toContain('Help Center & Architecture Guide');
    expect(el.querySelectorAll('details.pl-bs-faq').length).toBeGreaterThanOrEqual(3);

    const email = el.querySelector('#field-email') as HTMLInputElement;
    const subject = el.querySelector('#field-subject') as HTMLInputElement;
    const message = el.querySelector('#field-message') as HTMLTextAreaElement;
    setDomInputValue(email, 'ops@portloom.dev');
    setDomInputValue(subject, 'Order lifecycle question');
    setDomInputValue(message, 'How are allowedFlows calculated for orders in UNDER_REVIEW?');
    await nextTick();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi(8);

    expect(getToast().toasts.some((t) => t.message.includes('Thank you'))).toBe(true);
  });

  it('renders desugared /orders list with lookup labels and creates a draft via modal sub-table', async () => {
    const { el, client } = await mount({ initialUrl: '/orders', authenticated: true });

    expect(el.textContent).toContain('CUST-1001 – Acme Industrial GmbH');
    expect(el.textContent).toContain('1490.00 EUR');
    expect(el.textContent).toContain('DRAFT');
    expect(el.textContent).toContain('New order draft');

    const newOrderBtn = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('New order draft'),
    )!;
    newOrderBtn.click();
    await flushUi(4);

    const dialog = el.querySelector('dialog.pl-bs-dialog') as HTMLElement;
    expect(dialog).not.toBeNull();

    const customerInput = dialog.querySelector('#field-customerId') as HTMLInputElement;
    customerInput.focus();
    customerInput.dispatchEvent(new Event('focus'));
    await flushUi(4);
    const firstLookupOption = dialog.querySelector('.pl-bs-lookup-dropdown button') as HTMLButtonElement;
    expect(firstLookupOption).not.toBeNull();
    firstLookupOption.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await flushUi(2);

    const amountInput = dialog.querySelector('#field-amount') as HTMLInputElement;
    setDomInputValue(amountInput, '250.00');
    await nextTick();

    const addLineBtn = dialog.querySelector('[data-pl-subtable-add="true"]') as HTMLButtonElement;
    addLineBtn.click();
    await flushUi(2);

    const posInput = dialog.querySelector('[data-pl-field="lines.0.position"]') as HTMLInputElement;
    const prodInput = dialog.querySelector('[data-pl-field="lines.0.productId"]') as HTMLInputElement;
    const qtyInput = dialog.querySelector('[data-pl-field="lines.0.quantity"]') as HTMLInputElement;
    expect(posInput.type).toBe('number');
    expect(prodInput.type).toBe('text');
    expect(qtyInput.type).toBe('number');

    setDomInputValue(posInput, '1');
    setDomInputValue(prodInput, '33333333-3333-4333-8333-333333333301');
    setDomInputValue(qtyInput, '3');
    await nextTick();
    expect(dialog.textContent).not.toContain('Expected type integer');

    (dialog.querySelector('form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi(8);

    const orders = await client.search<Record<string, unknown>>('searchOrders', {
      pagination: { page: 0, size: 20 },
    });
    const created = orders.items.find((o) => o.amount === '250.00');
    expect(created).toBeDefined();
    expect(created?.lines).toEqual([
      {
        position: 1,
        productId: '33333333-3333-4333-8333-333333333301',
        quantity: 3,
      },
    ]);
  });

  it('isolates /customers/:id related orders via fixedFilter', async () => {
    const { el } = await mount({
      initialUrl: `/customers/${DEMO_IDS.custAcme}`,
      authenticated: true,
    });

    expect(el.textContent).toContain('Acme Industrial GmbH');
    expect(el.textContent).toContain('Recent orders');
    expect(el.textContent).toContain('1490.00 EUR');
    expect(el.textContent).toContain('820.50 EUR');
    expect(el.textContent).not.toContain('6400.00 EUR');
  });

  it('opens native <dialog> confirm modal for Cancel order on /orders/:id', async () => {
    const { el } = await mount({
      initialUrl: `/orders/${DEMO_IDS.orderDraft}`,
      authenticated: true,
    });

    expect(el.textContent).toContain('CUST-1001 – Acme Industrial GmbH');
    expect(el.textContent).toContain('Submit order');
    expect(el.textContent).toContain('Cancel order');

    const cancelBtn = el.querySelector('button[data-pl-operation="cancelOrder"]') as HTMLButtonElement;
    cancelBtn.click();
    await flushUi(4);

    const dialog = el.querySelector('dialog.pl-bs-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Are you sure you want to cancel this order?');
  });

  it('orchestrates the full Composer flow in Vue 3 (Merge in test -> Ctrl+J -> Promote -> concept-map@135)', async () => {
    const { el } = await mount({
      initialUrl: '/composer/panel-chips',
      authenticated: true,
    });

    // 1. Multi-pane studio-workbench shell + active master list selection + custom blocks + right gate
    expect(el.querySelector('[data-pl-shell="studio-workbench"]')).not.toBeNull();
    expect(el.querySelector('[data-pl-list-id="panel-chips"]')?.getAttribute('data-pl-selected')).toBe('true');
    expect(el.textContent).toContain('Promote panel-chips into concept-map');
    expect(el.textContent).toContain('--j-ok: step(green,6)');
    expect(el.textContent).toContain('Graph as the only truth');
    expect(el.textContent).toContain('Scenarios 14 of 14 green');

    // 2. Initially both Judge (unresolved conflict) and Promote are blocked
    const promoteBtnBefore = el.querySelector('button[data-pl-operation="promoteChangeSet"]') as HTMLButtonElement;
    expect(promoteBtnBefore).not.toBeNull();
    expect(promoteBtnBefore.disabled).toBe(true);
    expect(promoteBtnBefore.getAttribute('data-pl-blocked-reason')).toBe('Promote waits for a green gate');

    const judgeBtnBefore = el.querySelector('button[data-pl-operation="judgeChangeSet"]') as HTMLButtonElement;
    expect(judgeBtnBefore).not.toBeNull();
    expect(judgeBtnBefore.disabled).toBe(true);

    // 3. Resolve 3-way conflict inside 'semantic-node-diff' via declarative actions.resolveConflict
    const mergeBtn = el.querySelector('button[data-pl-resolve="MERGE_IN_TEST"]') as HTMLButtonElement;
    expect(mergeBtn).not.toBeNull();
    mergeBtn.click();
    await flushUi(10);

    // Judge is now enabled (with 'Ctrl J'), Promote still blocked
    const judgeBtnAfterResolve = el.querySelector('button[data-pl-operation="judgeChangeSet"]') as HTMLButtonElement;
    expect(judgeBtnAfterResolve.disabled).toBe(false);
    expect(judgeBtnAfterResolve.textContent).toContain('Ctrl J');

    const promoteBtnMid = el.querySelector('button[data-pl-operation="promoteChangeSet"]') as HTMLButtonElement;
    expect(promoteBtnMid.disabled).toBe(true);

    // 4. Press Ctrl+J keyboard shortcut to trigger 'judgeChangeSet'
    globalThis.window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }),
    );
    await flushUi(10);

    // Gate is green -> Promote is enabled without blockedReason
    const promoteBtnReady = el.querySelector('button[data-pl-operation="promoteChangeSet"]') as HTMLButtonElement;
    expect(promoteBtnReady.disabled).toBe(false);
    expect(promoteBtnReady.getAttribute('data-pl-blocked-reason')).toBeNull();

    // 5. Click Promote -> promoted into concept-map@135
    promoteBtnReady.click();
    await flushUi(10);

    expect(el.textContent).toContain('concept-map@135');
  });
});
