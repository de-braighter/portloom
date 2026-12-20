import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { desugarManifest, parseOpenApiYaml, parseUiManifestYaml, validateUiManifest } from '../src/index.js';

const uiYaml = readFileSync(new URL('../../ui/examples/orders-ui/contracts/orders.ui.portloom.yaml', import.meta.url), 'utf8');
const openApi = parseOpenApiYaml(readFileSync(new URL('../../ui/examples/orders-ui/contracts/orders.openapi.yaml', import.meta.url), 'utf8'));

describe('workspace authoring options', () => {
  it('preserves authenticated modal defaults and expands a public inline create action', () => {
    const manifest = parseUiManifestYaml(uiYaml);
    const defaultCompiled = desugarManifest(manifest);
    expect(defaultCompiled.pages.ordersList.access).toBe('authenticated');
    expect(defaultCompiled.pages.ordersList.blocks[0].variant).toBe('modal');

    const { requiredScope: _scope, ...workspace } = manifest.workspaces!.orders;
    manifest.workspaces!.orders = {
      ...workspace,
      access: 'public',
      createVariant: 'inline',
      createLabelKey: 'orders.action.createOrder',
    };
    const result = validateUiManifest(manifest, openApi);
    expect(result.valid).toBe(true);
    const create = result.compiled!.pages.ordersList.blocks[0];
    expect(create).toMatchObject({ variant: 'inline', titleKey: 'orders.action.createOrder', submitLabelKey: 'orders.action.createOrder' });
    expect(create.onSuccess?.effect).toBeUndefined();
    expect(result.compiled!.pages.ordersList.access).toBe('public');
    expect(result.compiled!.pages.ordersDetail.access).toBe('public');

    manifest.workspaces!.orders.requiredScope = 'orders:read';
    expect(validateUiManifest(manifest, openApi).valid).toBe(false);
  });
});
