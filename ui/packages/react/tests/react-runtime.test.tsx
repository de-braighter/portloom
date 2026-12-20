// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PortloomClient,
  PortloomProblemError,
  createProblemDetail,
  loadAndValidateManifest,
  type OpenApiDocument,
} from '@portloom/client-core';
import {
  PlPage,
  PortloomProvider,
  bootstrapWidgetKit,
  coerceSchemaValue,
  evaluateRouteGuard,
  executeReaction,
  extractProblemFieldErrors,
  matchPortloomRoute,
  mountPortloomApplication,
  parseFaqMarkdown,
  renderSafeMarkdown,
  type WidgetKit,
} from '@portloom/react';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_OPENAPI = `
openapi: 3.1.0
info: { title: Sample, version: 1.0.0 }
paths:
  /api/items:
    post:
      operationId: searchItems
      requestBody:
        content:
          application/json:
            schema:
              type: object
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/ItemPage"
components:
  schemas:
    ItemDto:
      type: object
      properties:
        id: { type: string }
        title: { type: string }
        count: { type: integer }
    ItemPage:
      type: object
      properties:
        items:
          type: array
          items: { $ref: "#/components/schemas/ItemDto" }
        totalElements: { type: integer }
`;

const SAMPLE_UI = `
version: "1.0"
contract: ./sample.openapi.yaml
defaultRoute: /items
unauthenticatedRoute: /login
pages:
  login:
    route: /login
    access: anonymous-only
    shell: centered-card
    blocks:
      - { kind: content, variant: hero, titleKey: login.title }
  items:
    route: /items
    access: authenticated
    requiredScopes: [items:read]
    blocks:
      - { kind: content, variant: hero, titleKey: items.title }
  admin:
    route: /admin
    access: authenticated
    requiredScopes: [admin:write]
    blocks:
      - { kind: content, variant: hero, titleKey: admin.title }
  detail:
    route: /items/:id
    access: authenticated
    blocks:
      - { kind: content, variant: hero, titleKey: detail.title }
`;

describe('@portloom/react runtime primitives', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  it('matches static and parameterized routes and enforces access/scope guards with returnUrl', () => {
    const loaded = loadAndValidateManifest(SAMPLE_UI, SAMPLE_OPENAPI);
    expect(loaded.valid).toBe(true);
    const manifest = loaded.compiled!;

    expect(matchPortloomRoute(manifest, '/items')?.pageKey).toBe('items');
    expect(matchPortloomRoute(manifest, '/items/abc-123')).toMatchObject({
      pageKey: 'detail',
      params: { id: 'abc-123' },
    });

    const anonSession = { authenticated: false, scopes: [] };
    expect(
      evaluateRouteGuard(manifest, manifest.pages.detail!, anonSession, '/items/abc-123'),
    ).toEqual({
      allow: false,
      redirectTo: '/login?returnUrl=%2Fitems%2Fabc-123',
    });

    const userSession = { authenticated: true, scopes: ['items:read'] };
    expect(evaluateRouteGuard(manifest, manifest.pages.login!, userSession, '/login')).toEqual({
      allow: false,
      redirectTo: '/items',
    });
    expect(evaluateRouteGuard(manifest, manifest.pages.admin!, userSession, '/admin')).toEqual({
      allow: false,
      redirectTo: '/items',
    });
    expect(evaluateRouteGuard(manifest, manifest.pages.items!, userSession, '/items')).toEqual({
      allow: true,
    });
  });

  it('coerces schema values and binds RFC-9457 ProblemDetail field errors cleanly', () => {
    const openApi: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Test', version: '1.0.0' },
      paths: {},
      components: {
        schemas: {
          Order: {
            type: 'object',
            required: ['quantity', 'amount'],
            properties: {
              quantity: { type: 'integer' },
              amount: { type: 'string', format: 'decimal' },
              active: { type: 'boolean' },
              note: { type: 'string' },
            },
          },
        },
      },
    };

    const coerced = coerceSchemaValue(
      { quantity: '4', amount: 12.5, active: 'true', note: '' },
      { $ref: '#/components/schemas/Order' },
      openApi,
    );
    expect(coerced).toEqual({ quantity: 4, amount: '12.5', active: true });

    const err = new PortloomProblemError(
      createProblemDetail(400, 'Validation Failed', 'Invalid payload', {
        fieldErrors: {
          code: ['Must be 6 digits'],
          'lines[0].quantity': ['Must be positive'],
        },
      }),
    );
    expect(extractProblemFieldErrors(err)).toEqual({
      fieldErrors: {
        code: 'Must be 6 digits',
        'lines.0.quantity': 'Must be positive',
      },
      bannerMessage: 'Invalid payload',
    });
  });

  it('executes Reaction switchOn branches and safe returnUrl redirects', async () => {
    const setState = vi.fn();
    const navigate = vi.fn();
    const establishSession = vi.fn();

    await executeReaction(
      {
        switchOn: 'step',
        cases: {
          MFA_REQUIRED: { setState: 'MFA_CHALLENGE' },
          AUTHENTICATED: {
            effect: 'establish-session',
            navigate: { toReturnUrlOr: '/orders' },
          },
        },
      },
      { step: 'MFA_REQUIRED' },
      {
        pageContext: {},
        returnUrl: '/orders/42',
        i18n: (k) => k,
        establishSession,
        clearSession: vi.fn(),
        refreshData: vi.fn(),
        setState,
        openDialog: vi.fn(),
        closeDialog: vi.fn(),
        showToast: vi.fn(),
        navigate,
      },
    );
    expect(setState).toHaveBeenCalledWith('MFA_CHALLENGE');
    expect(navigate).not.toHaveBeenCalled();

    await executeReaction(
      {
        effect: 'establish-session',
        navigate: { toReturnUrlOr: '/orders' },
      },
      { token: 'tok' },
      {
        pageContext: {},
        returnUrl: '//evil.example/phish',
        i18n: (k) => k,
        establishSession,
        clearSession: vi.fn(),
        refreshData: vi.fn(),
        setState,
        openDialog: vi.fn(),
        closeDialog: vi.fn(),
        showToast: vi.fn(),
        navigate,
      },
    );
    expect(establishSession).toHaveBeenCalledWith({ token: 'tok' });
    expect(navigate).toHaveBeenCalledWith('/orders');
  });

  it('escapes raw HTML in Markdown and parses FAQ entries safely', () => {
    const rendered = renderSafeMarkdown(
      '# Title\n\n<script>alert(1)</script> [bad](javascript:alert(1)) **bold**',
    );
    expect(rendered).not.toContain('<script>');
    expect(rendered).toContain('&lt;script&gt;');
    expect(rendered).not.toContain('javascript:');
    expect(rendered).toContain('<strong>bold</strong>');

    const faq = parseFaqMarkdown('## First?\nAnswer one.\n\n## Second?\nAnswer two.');
    expect(faq).toHaveLength(2);
    expect(faq[0]?.question).toBe('First?');
  });

  it('supports swapping WidgetKit via PortloomProvider prop', async () => {
    const loaded = loadAndValidateManifest(SAMPLE_UI, SAMPLE_OPENAPI);
    const client = new PortloomClient({
      manifest: loaded.compiled!,
      openApi: loaded.openApi,
      transport: {
        kind: 'custom',
        execute: async () => ({ status: 200, data: { items: [], totalElements: 0 } }),
      },
    });
    const customKit: WidgetKit = {
      ...bootstrapWidgetKit,
      content: ({ title }) => <div data-testid="custom-hero">CUSTOM:{title}</div>,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <PortloomProvider
          client={client}
          widgetKit={customKit}
          initialUrl="/login"
          i18n={(k) => (k === 'login.title' ? 'Hello Swap' : k)}
        >
          <PlPage />
        </PortloomProvider>,
      );
    });

    expect(container.querySelector('[data-testid="custom-hero"]')?.textContent).toBe(
      'CUSTOM:Hello Swap',
    );
  });

  it('renders enum quick filters through component schema references', async () => {
    const loaded = loadAndValidateManifest(SAMPLE_UI, SAMPLE_OPENAPI);
    const openApi = loaded.openApi;
    openApi.components!.schemas!.Status = { type: 'string', enum: ['READY', 'COLLECTED'] };
    openApi.paths['/api/items']!.post!.requestBody!.content!['application/json']!.schema = {
      type: 'object',
      properties: { status: { $ref: '#/components/schemas/Status' } },
    };
    const client = new PortloomClient({
      manifest: {
        version: '1.0',
        contract: './sample.openapi.yaml',
        pages: {
          items: {
            route: '/items',
            access: 'public',
            blocks: [{ kind: 'view', variant: 'table', operationId: 'searchItems', quickFilters: ['status'] }],
          },
        },
      },
      openApi,
      transport: {
        kind: 'custom',
        execute: async () => ({ status: 200, data: { items: [], totalElements: 0 } }),
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<PortloomProvider client={client} initialUrl="/items"><PlPage /></PortloomProvider>);
    });
    const values = Array.from(container.querySelectorAll<HTMLSelectElement>('select[data-pl-quick-filter="status"] option'))
      .map((option) => option.value);
    expect(values).toEqual(['', 'READY', 'COLLECTED']);
  });

  it('mounts a validated HTTP application without application-specific startup code', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ items: [{ id: '1', title: 'A book', count: 0 }], totalElements: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const manifest = {
      version: '1.0' as const,
      contract: './sample.openapi.yaml',
      defaultRoute: '/items',
      pages: {
        items: {
          route: '/items',
          access: 'public' as const,
          blocks: [{ kind: 'view' as const, variant: 'table', operationId: 'searchItems' }],
        },
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = mountPortloomApplication({
        element: container!,
        openapi: SAMPLE_OPENAPI,
        manifest,
        baseUrl: 'https://api.example.test',
        transportOptions: { fetchFn: fetch },
        initialUrl: '/items',
      });
    });
    expect(fetch).toHaveBeenCalledWith('https://api.example.test/api/items', expect.objectContaining({ method: 'POST' }));
    expect(container.textContent).toContain('A book');
  });
});
