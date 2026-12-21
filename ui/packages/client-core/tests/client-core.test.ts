import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import {
  BrowserMockAdapter,
  Filter,
  HttpTransportAdapter,
  PortloomClient,
  PortloomProblemError,
  bindProblemErrorsToFields,
  desugarManifest,
  evaluateFilter,
  executeSearch,
  loadAndValidateManifest,
  parseOpenApiYaml,
  parseUiManifestYaml,
  validateForm,
  validateUiManifest,
  type EventSourceLike,
  type UiPortloomManifest,
} from '@portloom/client-core';

const REPO_ROOT = resolve(__dirname, '../../../..');
const SCHEMAS_DIR = resolve(REPO_ROOT, 'schemas/v1');
const CONTRACTS_DIR = resolve(__dirname, '../../../examples/orders-ui/contracts');

const uiSchemaJson = JSON.parse(readFileSync(resolve(SCHEMAS_DIR, 'ui-portloom.schema.json'), 'utf8'));
const xPortloomSchemaJson = JSON.parse(readFileSync(resolve(SCHEMAS_DIR, 'x-portloom.schema.json'), 'utf8'));
const ordersOpenApiYaml = readFileSync(resolve(CONTRACTS_DIR, 'orders.openapi.yaml'), 'utf8');
const ordersUiYaml = readFileSync(resolve(CONTRACTS_DIR, 'orders.ui.portloom.yaml'), 'utf8');

function createAjv() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addFormat('uri', /^https?:\/\/.+/);
  ajv.addFormat('duration', /^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/);
  return ajv;
}

describe('JSON Schema conformance (distilled 4-primitive v1.0)', () => {
  it('validates orders.ui.portloom.yaml and orders.openapi.yaml x-portloom against official Draft 2020-12 schemas', () => {
    const ajv = createAjv();
    const validateUi = ajv.compile(uiSchemaJson);
    const validateBackend = ajv.compile(xPortloomSchemaJson);

    const manifest = parseUiManifestYaml(ordersUiYaml);
    const openApi = parseOpenApiYaml(ordersOpenApiYaml);

    expect(validateUi(manifest), JSON.stringify(validateUi.errors, null, 2)).toBe(true);
    expect(validateBackend(openApi['x-portloom']), JSON.stringify(validateBackend.errors, null, 2)).toBe(true);
  });

  it('produces schema-valid standard pages after WorkspaceMacro desugaring', () => {
    const ajv = createAjv();
    const validateUi = ajv.compile(uiSchemaJson);
    const manifest = parseUiManifestYaml(ordersUiYaml);
    const compiled = desugarManifest(manifest);

    // Strip workspaces so the output proves pure 4-primitive pages satisfy ui-portloom.schema.json.
    const pureDocument: UiPortloomManifest = {
      version: compiled.version,
      contract: compiled.contract,
      defaultRoute: compiled.defaultRoute,
      unauthenticatedRoute: compiled.unauthenticatedRoute,
      navigation: compiled.navigation,
      schemas: compiled.schemas,
      pages: compiled.pages,
    };
    expect(validateUi(pureDocument), JSON.stringify(validateUi.errors, null, 2)).toBe(true);
    expect(Object.keys(compiled.pages).sort()).toEqual([
      'composer',
      'customersDetail',
      'customersList',
      'help',
      'login',
      'ordersDetail',
      'ordersList',
    ]);
  });
});

describe('Cross-contract validator & WorkspaceMacro desugarer', () => {
  it('accepts public workspaces with an inline create presentation and preserves default access', () => {
    const manifest = parseUiManifestYaml(ordersUiYaml);
    const original = manifest.workspaces!.orders!;
    const { requiredScope: _requiredScope, ...publicWorkspace } = original;
    manifest.workspaces!.orders = {
      ...publicWorkspace,
      access: 'public',
      createVariant: 'inline',
      createLabelKey: 'order.action.createOrder',
    };
    const validateUi = createAjv().compile(uiSchemaJson);
    expect(validateUi(manifest), JSON.stringify(validateUi.errors, null, 2)).toBe(true);
    const compiled = validateUiManifest(manifest, parseOpenApiYaml(ordersOpenApiYaml)).compiled!;
    expect(compiled.pages.ordersList?.access).toBe('public');
    expect(compiled.pages.ordersDetail?.access).toBe('public');
    expect(compiled.pages.ordersList?.blocks[0]).toMatchObject({
      variant: 'inline',
      titleKey: 'order.action.createOrder',
      submitLabelKey: 'order.action.createOrder',
    });
    expect(compiled.pages.customersList?.access).toBe('authenticated');
    const defaultCompiled = desugarManifest(parseUiManifestYaml(ordersUiYaml));
    expect(defaultCompiled.pages.ordersList?.access).toBe('authenticated');
    expect(defaultCompiled.pages.ordersList?.blocks[0]?.variant).toBe('modal');

    manifest.workspaces!.orders.requiredScope = 'orders:read';
    expect(validateUi(manifest)).toBe(false);
    expect(validateUiManifest(manifest, parseOpenApiYaml(ordersOpenApiYaml)).diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ severity: 'error', code: 'PUBLIC_WORKSPACE_SCOPE' })]),
    );
  });

  it('accepts the orders reference manifest cleanly', () => {
    const result = loadAndValidateManifest(ordersUiYaml, ordersOpenApiYaml);
    expect(result.valid).toBe(true);
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(result.compiled?.pages.ordersDetail?.blocks.map((b) => b.kind)).toEqual(['act', 'view']);
    expect(result.compiled?.pages.ordersList?.blocks.map((b) => b.kind)).toEqual(['act', 'view']);
    expect(result.compiled?.pages.customersDetail?.blocks.map((b) => b.kind)).toEqual(['act', 'view', 'view']);
  });

  it('reports unknown operationId, unknown field, non-exhaustive switchOn, bad setState, and lookup mismatch', () => {
    const openApi = parseOpenApiYaml(ordersOpenApiYaml);
    const broken: UiPortloomManifest = {
      version: '1.0',
      contract: './orders.openapi.yaml',
      schemas: {
        OrderDto: {
          fields: {
            nonExistentField: { widget: 'text' },
            customerId: {
              widget: 'lookup',
              lookup: { schema: 'CustomerDto', searchOperationId: 'searchOrders' },
            },
          },
        },
      },
      pages: {
        login: {
          route: '/login',
          states: { initial: 'CREDENTIALS', values: ['CREDENTIALS', 'MFA_CHALLENGE'] },
          blocks: [
            {
              kind: 'act',
              operationId: 'loginWithPassword',
              onSuccess: {
                switchOn: 'step',
                cases: {
                  // Missing MFA_REQUIRED!
                  AUTHENTICATED: { setState: 'MISSING_STATE' },
                },
              },
            },
            {
              kind: 'act',
              operationId: 'doesNotExist',
            },
          ],
        },
      },
    };

    const res = validateUiManifest(broken, openApi);
    expect(res.valid).toBe(false);
    const codes = res.diagnostics.map((d) => d.code);
    expect(codes).toContain('UNKNOWN_SCHEMA_FIELD');
    expect(codes).toContain('LOOKUP_SCHEMA_MISMATCH');
    expect(codes).toContain('SWITCH_ENUM_NOT_EXHAUSTIVE');
    expect(codes).toContain('UNKNOWN_LOCAL_STATE');
    expect(codes).toContain('UNKNOWN_OPERATION_ID');
  });
});

describe('JSON Schema validator & RFC 9457 ProblemDetail binder', () => {
  it('validates nested arrays, uuid, decimal, minItems, and additionalProperties synchronously', () => {
    const openApi = parseOpenApiYaml(ordersOpenApiYaml);
    const createSchema = openApi.components!.schemas!.CreateOrderDto!;

    const bad = validateForm(
      {
        customerId: 'not-a-uuid',
        amount: 'abc',
        currency: 'EU',
        lines: [{ position: 0, productId: 'bad', quantity: 0 }],
      },
      createSchema,
      openApi,
    );
    expect(bad.valid).toBe(false);
    expect(bad.errors.map((e) => e.field)).toEqual(
      expect.arrayContaining(['customerId', 'amount', 'currency', 'lines[0].position', 'lines[0].productId', 'lines[0].quantity']),
    );

    const ok = validateForm(
      {
        customerId: '11111111-1111-4111-8111-111111111101',
        amount: '125.50',
        currency: 'EUR',
        lines: [{ position: 1, productId: '33333333-3333-4333-8333-333333333301', quantity: 2 }],
      },
      createSchema,
      openApi,
    );
    expect(ok.valid).toBe(true);
  });

  it('normalizes RFC 9457 fieldErrors, errors, violations, and invalidParams', () => {
    const mapped = bindProblemErrorsToFields({
      status: 400,
      title: 'Validation Failed',
      fieldErrors: { amount: 'Must be positive' },
      errors: [{ pointer: '/lines/0/quantity', message: 'Minimum quantity is 1' }],
      violations: [{ propertyPath: 'customerId', message: 'Customer is blocked' }],
      invalidParams: [{ name: 'currency', reason: 'Unsupported currency' }],
    });
    expect(mapped).toEqual({
      amount: ['Must be positive'],
      'lines[0].quantity': ['Minimum quantity is 1'],
      customerId: ['Customer is blocked'],
      currency: ['Unsupported currency'],
    });
  });
});

describe('Driver-neutral FilterExpression engine', () => {
  const orders = [
    { id: '1', status: 'DRAFT', amount: '100.00', customer: { name: 'Acme GmbH' }, lines: [{ productId: 'p1' }] },
    { id: '2', status: 'SUBMITTED', amount: '550.00', customer: { name: 'Nordic AB' }, lines: [{ productId: 'p2' }] },
    { id: '3', status: 'APPROVED', amount: '1200.00', customer: { name: 'ACME Corp' }, lines: [{ productId: 'p1' }, { productId: 'p3' }] },
  ];

  it('supports eq, neq, in, gt, gte, lt, lte, containsIgnoreCase, and dotted array traversal', () => {
    expect(orders.filter((o) => evaluateFilter(o, Filter.eq('status', 'DRAFT'))).map((o) => o.id)).toEqual(['1']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.neq('status', 'DRAFT'))).map((o) => o.id)).toEqual(['2', '3']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.in('status', ['DRAFT', 'APPROVED']))).map((o) => o.id)).toEqual(['1', '3']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.gt('amount', '200'))).map((o) => o.id)).toEqual(['2', '3']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.gte('amount', '550'))).map((o) => o.id)).toEqual(['2', '3']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.lt('amount', '600'))).map((o) => o.id)).toEqual(['1', '2']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.lte('amount', '550'))).map((o) => o.id)).toEqual(['1', '2']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.containsIgnoreCase('customer.name', 'acme'))).map((o) => o.id)).toEqual(['1', '3']);
    expect(orders.filter((o) => evaluateFilter(o, Filter.eq('lines.productId', 'p1'))).map((o) => o.id)).toEqual(['1', '3']);
  });

  it('sorts and paginates deterministically', () => {
    const page = executeSearch(orders, {
      filter: Filter.gte('amount', 100),
      sort: [{ field: 'amount', direction: 'DESC' }],
      pagination: { page: 0, size: 2 },
    });
    expect(page.items.map((o) => o.id)).toEqual(['3', '2']);
    expect(page.totalElements).toBe(3);
    expect(page.totalPages).toBe(2);
    expect(page.hasNext).toBe(true);
  });
});

describe('HttpTransportAdapter & BrowserMockAdapter', () => {
  it('handles Bearer auth, ETag/If-Match replay, legacy allowedTransitions normalization, RFC 9457 errors, and SSE', async () => {
    const { openApi, compiled } = loadAndValidateManifest(ordersUiYaml, ordersOpenApiYaml);
    const seenRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenRequests.push({ url: String(input), headers });
      if (String(input).endsWith('/submit')) {
        return new Response(
          JSON.stringify({ id: 'o1', status: 'SUBMITTED', _allowedFlows: ['managerApprove', 'cancelOrder'] }),
          { status: 200, headers: { 'content-type': 'application/json', etag: '"2"' } },
        );
      }
      if (String(input).endsWith('/approve')) {
        return new Response(
          JSON.stringify({
            type: 'https://portloom.dev/problems/invalid-state',
            title: 'Invalid State',
            status: 409,
            detail: 'Conflict',
            errorCode: 'INVALID_STATE',
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        );
      }
      return new Response(
        JSON.stringify({ id: 'o1', status: 'DRAFT', allowedTransitions: ['submitOrder', 'cancelOrder'] }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"1"' } },
      );
    });

    let capturedListener: ((ev: MessageEvent) => void) | undefined;
    const fakeEs: EventSourceLike = {
      addEventListener: (type, listener) => {
        if (type === 'invalidate') capturedListener = listener;
      },
      close: vi.fn(),
    };

    const transport = new HttpTransportAdapter({
      baseUrl: 'http://localhost:8080',
      fetchFn: fetchMock,
      eventSourceFactory: () => fakeEs,
    });
    const client = new PortloomClient({ manifest: compiled!, openApi, transport });
    client.establishSession({ token: 'tok-123', actor: { scopes: ['orders:read', 'orders:write'] } });

    const readRes = await client.read<Record<string, unknown>>('getOrder', 'o1');
    expect(readRes.etag).toBe('"1"');
    expect(readRes.data._allowedFlows).toEqual(['submitOrder', 'cancelOrder']);
    expect(seenRequests[0]?.headers.Authorization).toBe('Bearer tok-123');

    const submitRes = await client.invoke('submitOrder', { pathParams: { id: 'o1' } });
    expect(submitRes.etag).toBe('"2"');
    expect(seenRequests[1]?.headers['If-Match']).toBe('"1"');

    await expect(client.invoke('managerApprove', { pathParams: { id: 'o1' } })).rejects.toBeInstanceOf(
      PortloomProblemError,
    );

    const events: string[] = [];
    const sub = client.subscribeLive(['OrderDto'], (ev) => events.push(ev.topic));
    capturedListener?.({ data: JSON.stringify({ topic: 'OrderDto', id: 'o1' }) } as MessageEvent);
    expect(events).toEqual(['OrderDto']);
    sub.unsubscribe();
    expect(fakeEs.close).toHaveBeenCalledTimes(1);
  });

  it('executes schema validation, storage persistence, optimistic locking, and FSM transitions in BrowserMockAdapter', async () => {
    const { openApi, compiled } = loadAndValidateManifest(ordersUiYaml, ordersOpenApiYaml);
    const backing = new Map<string, string>();
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
    };

    const mock = new BrowserMockAdapter({
      openApi,
      storage,
      storageKey: 'test-mock',
      seed: {
        OrderDto: [
          {
            id: '22222222-2222-4222-8222-222222222299',
            customerId: '11111111-1111-4111-8111-111111111101',
            status: 'DRAFT',
            amount: '99.00',
            currency: 'EUR',
            lines: [{ position: 1, productId: '33333333-3333-4333-8333-333333333301', quantity: 1 }],
          },
        ],
      },
      fsms: [
        {
          collection: 'OrderDto',
          stateField: 'status',
          initialState: 'DRAFT',
          readOperationId: 'getOrder',
          searchOperationId: 'searchOrders',
          createOperationId: 'createOrderDraft',
          transitions: [
            { operationId: 'submitOrder', stateIn: ['DRAFT'], toState: 'SUBMITTED' },
            { operationId: 'managerApprove', stateIn: ['SUBMITTED'], toState: 'APPROVED' },
            { operationId: 'cancelOrder', stateIn: ['DRAFT', 'SUBMITTED'], toState: 'CANCELLED' },
          ],
        },
      ],
    });

    const client = new PortloomClient({ manifest: compiled!, openApi, transport: mock });

    // Schema validation error
    await expect(
      client.invoke('createOrderDraft', { body: { customerId: 'bad', amount: '1', currency: 'EU', lines: [] } }),
    ).rejects.toMatchObject({ status: 400 });

    const id = '22222222-2222-4222-8222-222222222299';
    const r1 = await client.read<Record<string, unknown>>('getOrder', id);
    expect(r1.data._allowedFlows).toEqual(['submitOrder', 'cancelOrder']);
    expect(r1.etag).toBe('"1"');

    // Stale ETag -> 409 optimistic lock conflict
    await expect(
      client.invoke('submitOrder', { pathParams: { id }, ifMatch: '"99"' }),
    ).rejects.toMatchObject({ status: 409, errorCode: 'OPTIMISTIC_LOCK_CONFLICT' });

    // Valid transition -> version 2
    const r2 = await client.invoke<Record<string, unknown>>('submitOrder', { pathParams: { id } });
    expect(r2.data.status).toBe('SUBMITTED');
    expect(r2.data._allowedFlows).toEqual(['managerApprove', 'cancelOrder']);
    expect(r2.etag).toBe('"2"');

    // Disallowed transition -> 409 invalid state
    await expect(client.invoke('submitOrder', { pathParams: { id } })).rejects.toMatchObject({
      status: 409,
      errorCode: 'INVALID_STATE_TRANSITION',
    });

    // Persisted in storage across re-instantiation
    const rehydrated = new BrowserMockAdapter({ openApi, storage, storageKey: 'test-mock' });
    const client2 = new PortloomClient({ manifest: compiled!, openApi, transport: rehydrated });
    const search = await client2.search<Record<string, unknown>>('searchOrders', {
      filters: { status: 'SUBMITTED' },
    });
    expect(search.totalElements).toBe(1);
    expect(search.items[0]?.id).toBe(id);
  });
});
