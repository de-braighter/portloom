import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseOpenApiYaml, parseUiManifestYaml } from '@portloom/client-core';
import { generateUiArtifacts } from '@portloom/ui-codegen';

const CONTRACTS_DIR = resolve(__dirname, '../../../examples/orders-ui/contracts');
const openApi = parseOpenApiYaml(readFileSync(resolve(CONTRACTS_DIR, 'orders.openapi.yaml'), 'utf8'));
const manifest = parseUiManifestYaml(readFileSync(resolve(CONTRACTS_DIR, 'orders.ui.portloom.yaml'), 'utf8'));

describe('@portloom/ui-codegen', () => {
  it('generates strict TypeScript DTO models, OperationDescriptors, and Hook/I18n contracts', () => {
    const files = generateUiArtifacts(openApi, manifest);

    expect(Object.keys(files).sort()).toEqual(['hooks.ts', 'index.ts', 'models.ts', 'operations.ts']);

    expect(files['models.ts']).toContain('export interface OrderDto');
    expect(files['models.ts']).toContain('export interface CustomerDto');
    expect(files['models.ts']).toContain('WithAllowedFlows<T>');
    expect(files['models.ts']).toContain('"DRAFT" | "SUBMITTED" | "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "CANCELLED" | "EXPIRED"');

    expect(files['operations.ts']).toContain('"loginWithPassword"');
    expect(files['operations.ts']).toContain('"createOrderDraft"');
    expect(files['operations.ts']).toContain('OPERATION_DESCRIPTORS');
    expect(files['operations.ts']).toContain('OperationTypeMap');

    expect(files['hooks.ts']).toContain('export type CustomBlockHookId');
    expect(files['hooks.ts']).toContain('export type PortloomI18nKey');
    expect(files['hooks.ts']).toContain('"order.action.approve"');
    expect(files['hooks.ts']).toContain('"login.credentials.submit"');
  });

  it('refuses to generate when cross-contract validation fails', () => {
    const invalid = {
      ...manifest,
      pages: {
        broken: {
          route: '/broken',
          blocks: [{ kind: 'act' as const, operationId: 'missingOp' }],
        },
      },
    };
    expect(() => generateUiArtifacts(openApi, invalid)).toThrow(/Cross-contract validation failed/);
  });
});
