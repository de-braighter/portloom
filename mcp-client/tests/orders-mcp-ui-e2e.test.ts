import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  OpenApiContractSimulator,
  PortloomMcpUiE2eRunner,
  McpStdioClient,
  DYNAMIC_OP_TOOL_PREFIX,
  loadUiE2eManifest,
  verifyUiWitnessCoverage,
  type ActResult,
  type PageSnapshot,
} from '../src/index.js';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVER_ENTRY = resolve(ROOT_DIR, 'dist/cli.js');
const CONTRACTS_DIR = resolve(ROOT_DIR, '../ui/examples/orders-ui/contracts');
const E2E_MANIFEST_PATH = resolve(CONTRACTS_DIR, 'orders.ui-e2e.portloom.yaml');
const UI_MANIFEST_PATH = resolve(CONTRACTS_DIR, 'orders.ui.portloom.yaml');
const OPENAPI_PATH = resolve(CONTRACTS_DIR, 'orders.openapi.yaml');
const E2E_SCHEMA_PATH = resolve(ROOT_DIR, '../schemas/v1/ui-e2e-portloom.schema.json');

const MANAGER_SESSION_JSON = JSON.stringify({
  authenticated: true,
  token: 'test-jwt-manager',
  actor: {
    userId: '99999999-9999-4999-8999-999999999901',
    tenantId: '88888888-8888-4888-8888-888888888801',
    displayName: 'Test Manager',
    roles: ['MANAGER'],
    scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
  },
  scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
});

describe('Portloom Headless AI-Agent / MCP-Client Proof (orders.ui.portloom.yaml)', () => {
  it('passes all checks from unchanged orders.ui-e2e.portloom.yaml strictly via stdio MCP JSON-RPC 2.0', async () => {
    const ctx = loadUiE2eManifest(E2E_MANIFEST_PATH, E2E_SCHEMA_PATH);
    expect(verifyUiWitnessCoverage(ctx)).toEqual([]);

    const runner = new PortloomMcpUiE2eRunner(ctx, { serverEntryPath: SERVER_ENTRY });
    const results = await runner.runSuite();

    expect(results.length).toBeGreaterThanOrEqual(11);
    const categories = new Set(results.map((r) => r.category));
    expect(categories.has('MCP-Witness-Coverage')).toBe(true);
    expect(categories.has('MCP-Layer-0')).toBe(true);
    expect(categories.has('MCP-ConditionRule')).toBe(true);
    expect(categories.has('MCP-i18n-Matrix')).toBe(true);
    expect(categories.has('MCP-Custom-Hook')).toBe(true);
    expect(categories.has('MCP-Journey')).toBe(true);
    expect(categories.has('MCP-Agent-Composer')).toBe(true);
  });

  it('dynamically updates tools/list on /login CREDENTIALS -> MFA_CHALLENGE and enforces schema pre-validation & confirm gates', async () => {
    const ctx = loadUiE2eManifest(E2E_MANIFEST_PATH, E2E_SCHEMA_PATH);
    const simulator = new OpenApiContractSimulator(ctx);
    const apiUrl = await simulator.start();
    const client = await McpStdioClient.spawnServer([
      SERVER_ENTRY,
      '--ui',
      UI_MANIFEST_PATH,
      '--openapi',
      OPENAPI_PATH,
      '--api',
      apiUrl,
      '--locale',
      'en',
    ]);

    try {
      // Navigate to order deep-link as anonymous -> redirects to /login w/ returnUrl
      const navRes = await client.callTool<PageSnapshot>('portloom_navigate', {
        route: '/orders/22222222-2222-4222-8222-222222222201',
      });
      expect(navRes.structuredContent?.route).toBe('/login');
      expect(navRes.structuredContent?.pageState).toBe('CREDENTIALS');
      expect(navRes.structuredContent?.returnUrl).toBe(
        '/orders/22222222-2222-4222-8222-222222222201',
      );

      const toolsCred = (await client.listTools()).map((t) => t.name);
      expect(toolsCred).toContain(`${DYNAMIC_OP_TOOL_PREFIX}loginWithPassword`);
      expect(toolsCred).not.toContain(`${DYNAMIC_OP_TOOL_PREFIX}verifyMfaCode`);

      // Invalid login payload is blocked BEFORE hitting HTTP simulator
      const beforeCount = simulator.getObservedRequests().length;
      const badLogin = await client.callTool<ActResult>('portloom_act', {
        operationId: 'loginWithPassword',
        input: { email: 'not-an-email', password: 'ab' },
      });
      expect(badLogin.isError).toBe(true);
      expect(badLogin.structuredContent?.errorCode).toBe('VALIDATION_FAILED');
      expect(badLogin.structuredContent?.fieldErrors?.email).toBeDefined();
      expect(badLogin.structuredContent?.fieldErrors?.password).toBeDefined();
      expect(simulator.getObservedRequests().length).toBe(beforeCount);

      // Valid MFA login triggers MFA_CHALLENGE and swaps dynamic MCP tools
      const mfaStep = await client.callTool<ActResult>(
        `${DYNAMIC_OP_TOOL_PREFIX}loginWithPassword`,
        { email: 'mfa@portloom.dev', password: 'demo1234' },
      );
      expect(mfaStep.structuredContent?.ok).toBe(true);
      expect(mfaStep.structuredContent?.snapshot.pageState).toBe('MFA_CHALLENGE');

      const toolsMfa = (await client.listTools()).map((t) => t.name);
      expect(toolsMfa).toContain(`${DYNAMIC_OP_TOOL_PREFIX}verifyMfaCode`);
      expect(toolsMfa).not.toContain(`${DYNAMIC_OP_TOOL_PREFIX}loginWithPassword`);
      expect(
        client.consumeNotifications().some((n) => n.method === 'notifications/tools/list_changed'),
      ).toBe(true);

      // Invalid MFA code fails OpenAPI pattern validation
      const badMfa = await client.callTool<ActResult>(`${DYNAMIC_OP_TOOL_PREFIX}verifyMfaCode`, {
        code: '12AB',
      });
      expect(badMfa.isError).toBe(true);
      expect(badMfa.structuredContent?.fieldErrors?.code).toBeDefined();

      // Valid MFA establishes session and redirects back to deep-linked order
      const verified = await client.callTool<ActResult>(
        `${DYNAMIC_OP_TOOL_PREFIX}verifyMfaCode`,
        { code: '123456' },
      );
      expect(verified.structuredContent?.ok).toBe(true);
      expect(verified.structuredContent?.snapshot.route).toBe(
        '/orders/22222222-2222-4222-8222-222222222201',
      );
      expect(verified.structuredContent?.snapshot.session.authenticated).toBe(true);
      expect('token' in (verified.structuredContent?.snapshot.session ?? {})).toBe(false);

      // Calling cancelOrder WITHOUT confirm returns CONFIRMATION_REQUIRED without mutating
      const needConfirm = await client.callTool<ActResult>('portloom_act', {
        operationId: 'cancelOrder',
      });
      expect(needConfirm.isError).toBe(true);
      expect(needConfirm.structuredContent?.confirmationRequired).toBe(true);
      expect(needConfirm.structuredContent?.errorCode).toBe('CONFIRMATION_REQUIRED');
      expect(needConfirm.structuredContent?.snapshot.badges[0]?.value).toBe('DRAFT');

      // Dynamic cancelOrder tool exposes confirm boolean in its schema
      const cancelTool = (await client.listTools()).find(
        (t) => t.name === `${DYNAMIC_OP_TOOL_PREFIX}cancelOrder`,
      );
      expect(cancelTool).toBeDefined();
      const props = cancelTool!.inputSchema.properties as Record<string, unknown>;
      expect(props.confirm).toBeDefined();

      // Executing with confirm: true succeeds
      const cancelled = await client.callTool<ActResult>(
        `${DYNAMIC_OP_TOOL_PREFIX}cancelOrder`,
        { confirm: true },
      );
      expect(cancelled.structuredContent?.ok).toBe(true);
      expect(cancelled.structuredContent?.snapshot.badges[0]?.value).toBe('CANCELLED');
      expect(cancelled.structuredContent?.snapshot.flowBar.allowedFlows).toEqual([]);
    } finally {
      await client.close();
      await simulator.stop();
    }
  });

  it('resolves lookup labelTemplates, enforces fixedFilter isolation, filters tables, selects items, and localizes en/de', async () => {
    const ctx = loadUiE2eManifest(E2E_MANIFEST_PATH, E2E_SCHEMA_PATH);
    const simulator = new OpenApiContractSimulator(ctx);
    const apiUrl = await simulator.start();
    const client = await McpStdioClient.spawnServer([
      SERVER_ENTRY,
      '--ui',
      UI_MANIFEST_PATH,
      '--openapi',
      OPENAPI_PATH,
      '--api',
      apiUrl,
      '--locale',
      'en',
      '--session-json',
      MANAGER_SESSION_JSON,
    ]);

    try {
      const ordersEn = (
        await client.callTool<PageSnapshot>('portloom_navigate', { route: '/orders', locale: 'en' })
      ).structuredContent!;
      expect(ordersEn.pageTitle).toBe('Orders');
      const ordersTableEn = ordersEn.blocks.find((b) => b.kind === 'view' && b.variant === 'table')!;
      expect(ordersTableEn.items?.[0]?.customerIdDisplay).toContain('CUST-100');

      const ordersDe = (
        await client.callTool<PageSnapshot>('portloom_navigate', { route: '/orders', locale: 'de' })
      ).structuredContent!;
      expect(ordersDe.pageTitle).toBe('Bestellungen');
      expect(ordersDe.navigation.some((n) => n.label === 'Kunden')).toBe(true);

      // Master-detail fixedFilter isolation on Acme customer page
      const acme = (
        await client.callTool<PageSnapshot>('portloom_navigate', {
          route: '/customers/11111111-1111-4111-8111-111111111101',
        })
      ).structuredContent!;
      const relatedTable = acme.blocks.find(
        (b) => b.kind === 'view' && b.variant === 'table' && b.operationId === 'searchOrders',
      )!;
      expect(relatedTable.items?.every((i) => i.customerId === '11111111-1111-4111-8111-111111111101')).toBe(true);
      expect(relatedTable.items?.some((i) => i.amount === '6400.00')).toBe(false);

      // Select order item from /orders list navigates to detail
      await client.callTool<PageSnapshot>('portloom_navigate', { route: '/orders' });
      const selected = (
        await client.callTool<PageSnapshot>('portloom_select_item', {
          id: '22222222-2222-4222-8222-222222222201',
        })
      ).structuredContent!;
      expect(selected.route).toBe('/orders/22222222-2222-4222-8222-222222222201');
      expect(selected.pageKey).toBe('ordersDetail');
    } finally {
      await client.close();
      await simulator.stop();
    }
  });

  it('runs Composer · Pages & quickFilter end-to-end against built-in In-Memory Contract Twin with ETag/If-Match', async () => {
    const client = await McpStdioClient.spawnServer([
      SERVER_ENTRY,
      '--ui',
      UI_MANIFEST_PATH,
      '--openapi',
      OPENAPI_PATH,
      '--locale',
      'en',
      '--session-json',
      MANAGER_SESSION_JSON,
    ]);

    try {
      // Filter /orders by status=SUBMITTED
      await client.callTool<PageSnapshot>('portloom_navigate', { route: '/orders' });
      const filtered = (
        await client.callTool<PageSnapshot>('portloom_filter', {
          filters: { status: 'SUBMITTED' },
        })
      ).structuredContent!;
      const table = filtered.blocks.find((b) => b.kind === 'view' && b.variant === 'table')!;
      expect(table.items?.length).toBe(1);
      expect(table.items?.[0]?.status).toBe('SUBMITTED');

      // Navigate to /composer/panel-chips, select lead-statement, then back to panel-chips
      const c0 = (
        await client.callTool<PageSnapshot>('portloom_navigate', { route: '/composer/panel-chips' })
      ).structuredContent!;
      expect(c0.etag).toBe('"1"');
      expect(c0.blockedFlows.promoteChangeSet?.blockedReason).toBe('Promote waits for a green gate');

      const switched = (
        await client.callTool<PageSnapshot>('portloom_select_item', { id: 'lead-statement' })
      ).structuredContent!;
      expect(switched.route).toBe('/composer/lead-statement');
      expect(switched.selectedItemId).toBe('lead-statement');

      await client.callTool<PageSnapshot>('portloom_select_item', { id: 'panel-chips' });
      const r1 = (
        await client.callTool<ActResult>('portloom_custom_action', {
          actionKey: 'resolveConflict',
          input: { nodeId: 'app:explore', resolution: 'MERGE_IN_TEST' },
        })
      ).structuredContent!;
      expect(r1.ok).toBe(true);
      expect(r1.etag).toBe('"2"');
      expect(r1.snapshot.toasts.some((t) => t.key === 'composer.conflictResolved')).toBe(true);

      const r2 = (
        await client.callTool<ActResult>(`${DYNAMIC_OP_TOOL_PREFIX}judgeChangeSet`, {})
      ).structuredContent!;
      expect(r2.ok).toBe(true);
      expect(r2.etag).toBe('"3"');
      expect(r2.snapshot.blockedFlows).toEqual({});

      const r3 = (
        await client.callTool<ActResult>(`${DYNAMIC_OP_TOOL_PREFIX}promoteChangeSet`, {})
      ).structuredContent!;
      expect(r3.ok).toBe(true);
      expect(r3.etag).toBe('"4"');
      const active = r3.snapshot.data.activeChange as Record<string, unknown>;
      expect(active.status).toBe('PROMOTED');
      expect(active.productiveTarget).toBe('concept-map@135');

      // JSON-RPC protocol error checks
      await expect(client.request('nonexistent/method')).rejects.toThrow('-32601');
      await expect(client.readResource('portloom://missing')).rejects.toThrow('-32002');
      await expect(client.callTool('portloom_navigate', {})).rejects.toThrow('-32602');
    } finally {
      await client.close();
    }
  });
});
