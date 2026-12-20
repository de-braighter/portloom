// @vitest-environment jsdom
import '@angular/compiler';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FormArray } from '@angular/forms';
import {
  PortloomProblemError,
  createProblemDetail,
  loadAndValidateManifest,
} from '@portloom/client-core';
import {
  applyProblemErrorsToForm,
  buildSchemaFormGroup,
  executeReaction,
  resolveRouteTemplate,
} from '@portloom/angular';

const CONTRACTS_DIR = resolve(__dirname, '../../../examples/orders-ui/contracts');
const loaded = loadAndValidateManifest(
  readFileSync(resolve(CONTRACTS_DIR, 'orders.ui.portloom.yaml'), 'utf8'),
  readFileSync(resolve(CONTRACTS_DIR, 'orders.openapi.yaml'), 'utf8'),
);

describe('@portloom/angular headless primitives', () => {
  it('executes switchOn reactions for AUTHENTICATED vs MFA_REQUIRED and blocks external returnUrl redirects', async () => {
    const reaction = loaded.compiled!.pages.login!.blocks.find(
      (b) => b.kind === 'act' && b.operationId === 'loginWithPassword',
    )!.onSuccess!;

    const ctx = {
      pageContext: {},
      returnUrl: 'https://evil.example.com/phish',
      i18n: (k: string) => k,
      customHooks: {},
      establishSession: vi.fn(),
      clearSession: vi.fn(),
      refreshData: vi.fn(),
      setState: vi.fn(),
      openDialog: vi.fn(),
      closeDialog: vi.fn(),
      showToast: vi.fn(),
      navigate: vi.fn(),
    };

    await executeReaction(reaction, { step: 'MFA_REQUIRED' }, ctx);
    expect(ctx.setState).toHaveBeenCalledWith('MFA_CHALLENGE');
    expect(ctx.establishSession).not.toHaveBeenCalled();

    await executeReaction(reaction, { step: 'AUTHENTICATED', token: 't1' }, ctx);
    expect(ctx.establishSession).toHaveBeenCalledWith({ step: 'AUTHENTICATED', token: 't1' });
    expect(ctx.navigate).toHaveBeenCalledWith('/orders');
  });

  it('resolves route param templates cleanly', () => {
    expect(resolveRouteTemplate('/orders/:id', { id: 'id' }, { id: 'abc-123' }, {})).toBe('/orders/abc-123');
  });

  it('builds Reactive Forms with merged currency field, FormArray lines, sync validation, and RFC 9457 error binding', () => {
    const createSchema = loaded.openApi.components!.schemas!.CreateOrderDto!;
    const { form, mergedCurrencyFields } = buildSchemaFormGroup(
      'CreateOrderDto',
      createSchema,
      loaded.compiled!,
      loaded.openApi,
      undefined,
      {
        customerId: '11111111-1111-4111-8111-111111111101',
        amount: '100.00',
        currency: 'EUR',
        lines: [{ position: 1, productId: '33333333-3333-4333-8333-333333333301', quantity: 2 }],
      },
    );

    expect(mergedCurrencyFields.has('currency')).toBe(true);
    expect(form.valid).toBe(true);
    expect(form.get('lines')).toBeInstanceOf(FormArray);

    applyProblemErrorsToForm(
      form,
      new PortloomProblemError(
        createProblemDetail(400, 'Bad Request', 'Validation failed', {
          errors: [{ pointer: '/lines/0/quantity', message: 'Exceeds stock limit' }],
        }),
      ),
    );
    expect(form.get(['lines', 0, 'quantity'])?.errors?.['portloomServer']).toBe('Exceeds stock limit');
  });
});
