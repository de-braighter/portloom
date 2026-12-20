// @vitest-environment jsdom
import 'zone.js';
import '@angular/compiler';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getTestBed, TestBed } from '@angular/core/testing';
import {
  BrowserTestingModule,
  platformBrowserTesting,
} from '@angular/platform-browser/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PortloomClient, loadAndValidateManifest } from '@portloom/client-core';
import {
  PlPageComponent,
  PortloomSessionService,
  PortloomToastService,
  buildPortloomRoutes,
  providePortloom,
} from '@portloom/angular';
import { provideBootstrapWidgetKit } from '@portloom/angular-bootstrap';
import { translateEn } from '../src/app/i18n.js';
import { DEMO_IDS, createOrdersMockAdapter } from '../src/app/mock-seed.js';
import { COMPOSER_CUSTOM_BLOCKS } from '../src/app/composer-widgets.js';

const CONTRACTS_DIR = resolve(__dirname, '../contracts');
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

async function flushUi(fixture: { detectChanges(): void }, ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 10));
    fixture.detectChanges();
  }
}

describe('@portloom/example-orders-ui end-to-end flows', () => {
  beforeAll(() => {
    const testBed = getTestBed();
    if (!testBed.platform) {
      testBed.initTestEnvironment(
        BrowserTestingModule,
        platformBrowserTesting(),
      );
    }
  });

  beforeEach(() => {
    globalThis.localStorage?.clear();
  });

  async function setup(options?: { authenticated?: boolean; maintenanceActive?: boolean }) {
    const loaded = loadAndValidateManifest(uiYaml, openApiYaml);
    const mock = createOrdersMockAdapter(loaded.openApi, {
      maintenanceActive: options?.maintenanceActive ?? true,
    });
    const client = new PortloomClient({
      manifest: loaded.compiled!,
      openApi: loaded.openApi,
      transport: mock,
    });
    if (options?.authenticated) {
      client.establishSession({
        token: 'demo-test-token',
        actor: {
          displayName: 'Test Manager',
          scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
        },
      });
    }

    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [PlPageComponent],
      providers: [
        provideRouter(buildPortloomRoutes(loaded.compiled!)),
        providePortloom({
          client,
          i18n: translateEn,
          contentLoader: (ref) => CONTENT_MAP[ref] ?? '',
          customHooks: { blocks: COMPOSER_CUSTOM_BLOCKS },
        }),
        provideBootstrapWidgetKit(),
      ],
    }).compileComponents();

    return {
      client,
      router: TestBed.inject(Router),
      session: TestBed.inject(PortloomSessionService),
      toast: TestBed.inject(PortloomToastService),
    };
  }

  it('renders /login split-showcase with conditional maintenance callout and completes CREDENTIALS -> MFA_CHALLENGE flow', async () => {
    const { session } = await setup({ authenticated: false, maintenanceActive: true });
    const fixture = TestBed.createComponent(PlPageComponent);
    fixture.componentRef.setInput('pageKey', 'login');
    await flushUi(fixture);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Portloom Order Workbench');
    expect(el.textContent).toContain('Contract-First Order Governance');
    expect(el.textContent).toContain('Scheduled Browser-Twin demo window');

    const emailInput = el.querySelector('#field-email') as HTMLInputElement;
    const passwordInput = el.querySelector('#field-password') as HTMLInputElement;
    emailInput.value = 'mfa@portloom.dev';
    emailInput.dispatchEvent(new Event('input'));
    passwordInput.value = 'demo1234';
    passwordInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await flushUi(fixture);

    // Local UI state switched to MFA_CHALLENGE
    expect(el.textContent).toContain('Enter the 6-digit verification code');
    const codeInput = el.querySelector('#field-code') as HTMLInputElement;
    expect(codeInput).not.toBeNull();
    codeInput.value = '123456';
    codeInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await flushUi(fixture);

    expect(session.authenticated()).toBe(true);
    expect(session.actor()?.displayName).toContain('MFA');
  });

  it('renders /help with Markdown guide, FAQ details elements, and submits support question with toast', async () => {
    const { toast } = await setup();
    const fixture = TestBed.createComponent(PlPageComponent);
    fixture.componentRef.setInput('pageKey', 'help');
    await flushUi(fixture);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Help Center & Architecture Guide');
    expect(el.querySelectorAll('details.pl-bs-faq').length).toBeGreaterThanOrEqual(3);

    const email = el.querySelector('#field-email') as HTMLInputElement;
    const subject = el.querySelector('#field-subject') as HTMLInputElement;
    const message = el.querySelector('#field-message') as HTMLTextAreaElement;
    email.value = 'ops@portloom.dev';
    email.dispatchEvent(new Event('input'));
    subject.value = 'Order lifecycle question';
    subject.dispatchEvent(new Event('input'));
    message.value = 'How are allowedFlows calculated for orders in UNDER_REVIEW?';
    message.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await flushUi(fixture);

    expect(toast.toasts().some((t) => t.message.includes('Thank you'))).toBe(true);
  });

  it('renders desugared /orders list with resolved Customer lookup labels and /orders/:id FSM flow bar', async () => {
    const { client } = await setup({ authenticated: true });
    const listFixture = TestBed.createComponent(PlPageComponent);
    listFixture.componentRef.setInput('pageKey', 'ordersList');
    await flushUi(listFixture, 10);

    const listEl = listFixture.nativeElement as HTMLElement;
    expect(listEl.textContent).toContain('CUST-1001 – Acme Industrial GmbH');
    expect(listEl.textContent).toContain('1490.00 EUR');
    expect(listEl.textContent).toContain('DRAFT');
    expect(listEl.textContent).toContain('New order draft');

    // Verify FSM transitions via client directly match ordersDetail flow bar contracts
    const draft = await client.read<Record<string, unknown>>('getOrder', DEMO_IDS.orderDraft);
    expect(draft.data._allowedFlows).toEqual(['submitOrder', 'cancelOrder']);

    const submitted = await client.invoke<Record<string, unknown>>('submitOrder', {
      pathParams: { id: DEMO_IDS.orderDraft },
    });
    expect(submitted.data.status).toBe('SUBMITTED');
    expect(submitted.data._allowedFlows).toEqual(['managerApprove', 'cancelOrder']);

    const approved = await client.invoke<Record<string, unknown>>('managerApprove', {
      pathParams: { id: DEMO_IDS.orderDraft },
    });
    expect(approved.data.status).toBe('APPROVED');
    expect(approved.data._allowedFlows).toEqual([]);
  });

  it('renders desugared /customers list directory and /customers/:id master-detail related orders', async () => {
    await setup({ authenticated: true });
    const fixture = TestBed.createComponent(PlPageComponent);
    fixture.componentRef.setInput('pageKey', 'customersList');
    await flushUi(fixture, 8);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('CUST-1001');
    expect(el.textContent).toContain('Acme Industrial GmbH');
    expect(el.textContent).toContain('Nordic Robotics AB');

    // Now render /customers/:id detail with related orders filtered by customerId: $self.id
    const loaded = loadAndValidateManifest(uiYaml, openApiYaml);
    const mock = createOrdersMockAdapter(loaded.openApi);
    const client = new PortloomClient({ manifest: loaded.compiled!, openApi: loaded.openApi, transport: mock });
    client.establishSession({
      token: 'demo-token',
      actor: { displayName: 'Manager', scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'] },
    });

    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [PlPageComponent],
      providers: [
        provideRouter(buildPortloomRoutes(loaded.compiled!)),
        {
          provide: ActivatedRoute,
          useValue: {
            data: new BehaviorSubject({ portloomPageKey: 'customersDetail' }),
            paramMap: new BehaviorSubject(convertToParamMap({ id: DEMO_IDS.custAcme })),
            queryParamMap: new BehaviorSubject(convertToParamMap({})),
          },
        },
        providePortloom({
          client,
          i18n: translateEn,
          contentLoader: (ref) => CONTENT_MAP[ref] ?? '',
          customHooks: { blocks: COMPOSER_CUSTOM_BLOCKS },
        }),
        provideBootstrapWidgetKit(),
      ],
    }).compileComponents();

    const detailFixture = TestBed.createComponent(PlPageComponent);
    await flushUi(detailFixture, 10);
    const detailEl = detailFixture.nativeElement as HTMLElement;
    expect(detailEl.textContent).toContain('Acme Industrial GmbH');
    expect(detailEl.textContent).toContain('Recent orders');
    expect(detailEl.textContent).toContain('1490.00 EUR');
    expect(detailEl.textContent).toContain('820.50 EUR');
    // Order belonging to Nordic Robotics must NOT appear in Acme's related table.
    expect(detailEl.textContent).not.toContain('6400.00 EUR');
  });

  it('renders /orders/:id FSM flow bar and opens native <dialog> confirm modal for Cancel order', async () => {
    const loaded = loadAndValidateManifest(uiYaml, openApiYaml);
    const mock = createOrdersMockAdapter(loaded.openApi);
    const client = new PortloomClient({ manifest: loaded.compiled!, openApi: loaded.openApi, transport: mock });
    client.establishSession({
      token: 'demo-token',
      actor: { displayName: 'Manager', scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'] },
    });

    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [PlPageComponent],
      providers: [
        provideRouter(buildPortloomRoutes(loaded.compiled!)),
        {
          provide: ActivatedRoute,
          useValue: {
            data: new BehaviorSubject({ portloomPageKey: 'ordersDetail' }),
            paramMap: new BehaviorSubject(convertToParamMap({ id: DEMO_IDS.orderDraft })),
            queryParamMap: new BehaviorSubject(convertToParamMap({})),
          },
        },
        providePortloom({
          client,
          i18n: translateEn,
          contentLoader: (ref) => CONTENT_MAP[ref] ?? '',
          customHooks: { blocks: COMPOSER_CUSTOM_BLOCKS },
        }),
        provideBootstrapWidgetKit(),
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(PlPageComponent);
    await flushUi(fixture, 10);
    const el = fixture.nativeElement as HTMLElement;

    expect(el.textContent).toContain('CUST-1001 – Acme Industrial GmbH');
    expect(el.textContent).toContain('Submit order');
    expect(el.textContent).toContain('Cancel order');

    const cancelBtn = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Cancel order'),
    )!;
    cancelBtn.click();
    await flushUi(fixture, 4);

    const dialog = el.querySelector('dialog.pl-bs-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Are you sure you want to cancel this order?');
  });

  it('creates a new order draft via modal sub-table with integer position and quantity inputs', async () => {
    const { client } = await setup({ authenticated: true });
    const fixture = TestBed.createComponent(PlPageComponent);
    fixture.componentRef.setInput('pageKey', 'ordersList');
    await flushUi(fixture, 10);

    const el = fixture.nativeElement as HTMLElement;
    const newOrderBtn = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('New order draft'),
    )!;
    newOrderBtn.click();
    await flushUi(fixture, 4);

    const dialog = el.querySelector('dialog.pl-bs-dialog') as HTMLElement;
    expect(dialog).not.toBeNull();

    // Select customer via lookup
    const customerInput = dialog.querySelector('#field-customerId') as HTMLInputElement;
    customerInput.dispatchEvent(new Event('focus'));
    await flushUi(fixture, 4);
    const firstLookupOption = dialog.querySelector('.pl-bs-lookup-dropdown button') as HTMLButtonElement;
    expect(firstLookupOption).not.toBeNull();
    firstLookupOption.dispatchEvent(new MouseEvent('mousedown'));
    await flushUi(fixture, 2);

    // Fill decimal amount
    const amountInput = dialog.querySelector('#field-amount') as HTMLInputElement;
    amountInput.value = '250.00';
    amountInput.dispatchEvent(new Event('input'));

    // Add sub-table order line and type numeric strings into DOM inputs
    const addLineBtn = [...dialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('+ Add line'),
    )!;
    addLineBtn.click();
    await flushUi(fixture, 2);

    const rowInputs = [...dialog.querySelectorAll('tbody tr input')] as HTMLInputElement[];
    expect(rowInputs.length).toBe(3);
    expect(rowInputs[0]!.type).toBe('number');
    expect(rowInputs[1]!.type).toBe('text');
    expect(rowInputs[2]!.type).toBe('number');

    rowInputs[0]!.value = '1';
    rowInputs[0]!.dispatchEvent(new Event('input'));
    rowInputs[1]!.value = '33333333-3333-4333-8333-333333333301';
    rowInputs[1]!.dispatchEvent(new Event('input'));
    rowInputs[2]!.value = '3';
    rowInputs[2]!.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(dialog.textContent).not.toContain('Expected type integer');

    (dialog.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await flushUi(fixture, 8);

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

  it('orchestrates the 4-zone Composer Studio Promotion Workbench (view:list, custom actions, blockedFlows, Ctrl+J shortcut, promote)', async () => {
    const loaded = loadAndValidateManifest(uiYaml, openApiYaml);
    const mock = createOrdersMockAdapter(loaded.openApi);
    const client = new PortloomClient({ manifest: loaded.compiled!, openApi: loaded.openApi, transport: mock });
    client.establishSession({
      token: 'demo-token',
      actor: {
        displayName: 'Studio Lead',
        scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
      },
    });

    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [PlPageComponent],
      providers: [
        provideRouter(buildPortloomRoutes(loaded.compiled!)),
        {
          provide: ActivatedRoute,
          useValue: {
            data: new BehaviorSubject({ portloomPageKey: 'composer' }),
            paramMap: new BehaviorSubject(convertToParamMap({ id: 'panel-chips' })),
            queryParamMap: new BehaviorSubject(convertToParamMap({})),
          },
        },
        providePortloom({
          client,
          i18n: translateEn,
          contentLoader: (ref) => CONTENT_MAP[ref] ?? '',
          customHooks: { blocks: COMPOSER_CUSTOM_BLOCKS },
        }),
        provideBootstrapWidgetKit(),
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(PlPageComponent);
    await flushUi(fixture, 10);
    const el = fixture.nativeElement as HTMLElement;

    // 1. Multi-pane studio-workbench shell + active master list selection + custom blocks + right gate
    expect(el.querySelector('[data-pl-shell="studio-workbench"]')).not.toBeNull();
    expect(el.querySelector('[data-pl-list-id="panel-chips"]')?.getAttribute('data-pl-selected')).toBe('true');
    expect(el.textContent).toContain('Promote panel-chips into concept-map');
    expect(el.textContent).toContain('--j-ok: step(green,6)');
    expect(el.textContent).toContain('Graph as the only truth');
    expect(el.textContent).toContain('Scenarios 14 of 14 green');

    // 2. Initially both Judge (unresolved conflict) and Promote ('Promote waits for a green gate') are blocked
    const promoteBtnBefore = el.querySelector('button[data-pl-operation="promoteChangeSet"]') as HTMLButtonElement;
    expect(promoteBtnBefore).not.toBeNull();
    expect(promoteBtnBefore.disabled).toBe(true);
    expect(promoteBtnBefore.getAttribute('data-pl-blocked-reason')).toBe('Promote waits for a green gate');

    const judgeBtnBefore = el.querySelector('button[data-pl-operation="judgeChangeSet"]') as HTMLButtonElement;
    expect(judgeBtnBefore).not.toBeNull();
    expect(judgeBtnBefore.disabled).toBe(true);

    // 3. Resolve 3-way conflict inside 'semantic-node-diff' custom block via declarative 'actions.resolveConflict'
    const mergeBtn = el.querySelector('button[data-pl-resolve="MERGE_IN_TEST"]') as HTMLButtonElement;
    expect(mergeBtn).not.toBeNull();
    mergeBtn.click();
    await flushUi(fixture, 10);

    // Judge is now enabled (showing shortcut 'Ctrl J'), while Promote still waits for a green gate
    const judgeBtnAfterResolve = el.querySelector('button[data-pl-operation="judgeChangeSet"]') as HTMLButtonElement;
    expect(judgeBtnAfterResolve.disabled).toBe(false);
    expect(judgeBtnAfterResolve.textContent).toContain('Ctrl J');

    const promoteBtnMid = el.querySelector('button[data-pl-operation="promoteChangeSet"]') as HTMLButtonElement;
    expect(promoteBtnMid.disabled).toBe(true);

    // 4. Press Ctrl+J keyboard shortcut to trigger 'judgeChangeSet'
    globalThis.window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }),
    );
    await flushUi(fixture, 10);

    // Gate is green -> Promote is now enabled without blockedReason!
    const promoteBtnReady = el.querySelector('button[data-pl-operation="promoteChangeSet"]') as HTMLButtonElement;
    expect(promoteBtnReady.disabled).toBe(false);
    expect(promoteBtnReady.getAttribute('data-pl-blocked-reason')).toBeNull();

    // 5. Click Promote -> promoted into concept-map@135!
    promoteBtnReady.click();
    await flushUi(fixture, 10);

    expect(el.textContent).toContain('concept-map@135');
  });
});
