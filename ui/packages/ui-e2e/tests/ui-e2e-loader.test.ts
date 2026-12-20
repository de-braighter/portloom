import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OpenApiContractSimulator,
  loadUiE2eManifest,
  verifyUiWitnessCoverage,
} from '../src/index.js';

const ORDERS_UI_E2E_MANIFEST = resolve(
  __dirname,
  '../../../examples/orders-ui/contracts/orders.ui-e2e.portloom.yaml',
);

describe('@portloom/ui-e2e loader, coverage checker, and contract simulator', () => {
  it('validates orders.ui-e2e.portloom.yaml against Draft 2020-12 schema with 0 witness coverage gaps', () => {
    const ctx = loadUiE2eManifest(ORDERS_UI_E2E_MANIFEST);
    expect(ctx.manifest.locales).toEqual(['en', 'de']);
    expect((ctx.resolvedFixtures.nordicOrder as Record<string, unknown>).currency).toBe('EUR');
    expect((ctx.resolvedFixtures.nordicOrder as Record<string, unknown>).amount).toBe('6400.00');
    expect(ctx.declaredI18nKeys.has('order.action.cancel')).toBe(true);
    expect(verifyUiWitnessCoverage(ctx)).toEqual([]);
  });

  it('rejects invalid ui-e2e manifests violating mutual-exclusion step rules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portloom-ui-e2e-schema-'));
    try {
      const invalidPath = join(dir, 'invalid.ui-e2e.portloom.yaml');
      writeFileSync(
        invalidPath,
        [
          'version: "1.0"',
          'uiContract: ./orders.ui.portloom.yaml',
          'journeys:',
          '  bad:',
          '    steps:',
          '      - goto: "/orders"',
          '        advanceClock: "PT1H"',
        ].join('\n'),
        'utf8',
      );
      expect(() => loadUiE2eManifest(invalidPath)).toThrow(/Invalid ui-e2e\.portloom\.yaml/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves live OpenAPI-validated search fixedFilters and rejects invalid payloads with RFC 9457 400', async () => {
    const ctx = loadUiE2eManifest(ORDERS_UI_E2E_MANIFEST);
    const sim = new OpenApiContractSimulator(ctx);
    const baseUrl = await sim.start();
    try {
      // Filtered search returns only Acme's order
      const searchRes = await fetch(`${baseUrl}/api/orders/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filters: { customerId: '11111111-1111-4111-8111-111111111101' },
          page: 0,
          size: 20,
        }),
      });
      expect(searchRes.status).toBe(200);
      const page = (await searchRes.json()) as { items: Array<{ amount: string }>; totalElements: number };
      expect(page.totalElements).toBe(1);
      expect(page.items[0]?.amount).toBe('1490.00');

      // Invalid support question (message too short < 10 chars) -> 400 ProblemDetail
      const badRes = await fetch(`${baseUrl}/api/public/support-questions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email', subject: 'Hi', message: 'short' }),
      });
      expect(badRes.status).toBe(400);
      expect(badRes.headers.get('content-type')).toContain('application/problem+json');
    } finally {
      await sim.stop();
    }
  });
});
