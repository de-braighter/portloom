import type {
  Block,
  CompiledUiManifest,
  PageDefinition,
  UiPortloomManifest,
  WorkspaceMacro,
  WorkspacePageMeta,
} from './types.js';

function normalizeBasePath(basePath: string): string {
  const trimmed = basePath.trim();
  if (trimmed === '/') {
    return '/';
  }
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

function buildDetailRoute(basePath: string): string {
  return basePath === '/' ? '/:id' : `${basePath}/:id`;
}

/**
 * Deterministically expands every `workspaces.<name>` macro into two standard `PageDefinition`s
 * (`<name>List` at `basePath` and `<name>Detail` at `basePath/:id`) composed solely of the
 * orthogonal `view` and `act` block primitives.
 */
export function desugarWorkspaceMacro(
  workspaceName: string,
  macro: WorkspaceMacro,
): {
  listPageKey: string;
  detailPageKey: string;
  listPage: PageDefinition;
  detailPage: PageDefinition;
  listMeta: WorkspacePageMeta;
  detailMeta: WorkspacePageMeta;
} {
  const basePath = normalizeBasePath(macro.basePath);
  const detailRoute = buildDetailRoute(basePath);
  const requiredScopes = macro.requiredScope ? [macro.requiredScope] : undefined;
  const listPageKey = `${workspaceName}List`;
  const detailPageKey = `${workspaceName}Detail`;

  const listBlocks: Block[] = [];
  if (macro.createOperationId) {
    const variant = macro.createVariant ?? 'modal';
    listBlocks.push({
      slot: 'main',
      kind: 'act',
      variant,
      operationId: macro.createOperationId,
      titleKey: macro.createLabelKey ?? `${workspaceName}.create.title`,
      submitLabelKey: macro.createLabelKey ?? `${workspaceName}.create.submit`,
      onSuccess: {
        ...(variant === 'modal' ? { effect: 'close-dialog' as const } : {}),
        toastKey: `${workspaceName}.create.success`,
        toastTone: 'success',
        navigate: {
          to: detailRoute,
          params: { id: 'id' },
        },
      },
    });
  }

  listBlocks.push({
    slot: 'main',
    kind: 'view',
    variant: 'table',
    titleKey: `${workspaceName}.list.title`,
    schema: macro.schema,
    operationId: macro.searchOperationId,
    ...(macro.columns ? { columns: [...macro.columns] } : {}),
    ...(macro.quickFilters ? { quickFilters: [...macro.quickFilters] } : {}),
  });

  const listPage: PageDefinition = {
    route: basePath,
    titleKey: `${workspaceName}.list.pageTitle`,
    access: macro.access ?? 'authenticated',
    ...(requiredScopes ? { requiredScopes } : {}),
    shell: 'app-workspace',
    blocks: listBlocks,
  };

  const detailBlocks: Block[] = [
    {
      slot: 'main',
      kind: 'act',
      variant: 'flow-bar',
      allowedFlowsFrom: '$self.allowedFlows',
    },
    {
      slot: 'main',
      kind: 'view',
      variant: 'detail',
      titleKey: `${workspaceName}.detail.title`,
      schema: macro.schema,
      dataFrom: '$self',
      ...(macro.sections ? { sections: macro.sections.map((s) => ({ ...s, fields: [...s.fields] })) } : {}),
    },
  ];

  for (const rel of macro.related ?? []) {
    detailBlocks.push({
      slot: 'main',
      kind: 'view',
      variant: 'table',
      ...(rel.titleKey ? { titleKey: rel.titleKey } : {}),
      ...(rel.schema ? { schema: rel.schema } : {}),
      operationId: rel.searchOperationId,
      ...(rel.columns ? { columns: [...rel.columns] } : {}),
      fixedFilter: { ...rel.fixedFilter },
    });
  }

  const detailPage: PageDefinition = {
    route: detailRoute,
    titleKey: `${workspaceName}.detail.pageTitle`,
    access: macro.access ?? 'authenticated',
    ...(requiredScopes ? { requiredScopes } : {}),
    shell: 'app-workspace',
    load: {
      self: {
        operationId: macro.readOperationId,
        params: { id: '$params.id' },
        required: true,
        liveRefresh: macro.liveRefresh ?? true,
      },
    },
    blocks: detailBlocks,
  };

  const sharedMeta = {
    workspaceName,
    basePath,
    detailRoute,
    schema: macro.schema,
    ...(macro.flowUx ? { flowUx: macro.flowUx } : {}),
  };

  return {
    listPageKey,
    detailPageKey,
    listPage,
    detailPage,
    listMeta: { ...sharedMeta, role: 'list' },
    detailMeta: { ...sharedMeta, role: 'detail' },
  };
}

export function desugarManifest(manifest: UiPortloomManifest): CompiledUiManifest {
  const pages: Record<string, PageDefinition> = {};
  const workspaceMetaByPage: Record<string, WorkspacePageMeta> = {};

  for (const [pageKey, page] of Object.entries(manifest.pages ?? {})) {
    pages[pageKey] = page;
  }

  for (const [workspaceName, macro] of Object.entries(manifest.workspaces ?? {})) {
    const expanded = desugarWorkspaceMacro(workspaceName, macro);
    pages[expanded.listPageKey] = expanded.listPage;
    pages[expanded.detailPageKey] = expanded.detailPage;
    workspaceMetaByPage[expanded.listPageKey] = expanded.listMeta;
    workspaceMetaByPage[expanded.detailPageKey] = expanded.detailMeta;
  }

  return {
    version: manifest.version,
    contract: manifest.contract,
    defaultRoute: manifest.defaultRoute ?? '/',
    unauthenticatedRoute: manifest.unauthenticatedRoute ?? '/login',
    navigation: manifest.navigation ?? [],
    schemas: manifest.schemas ?? {},
    pages,
    workspaceMetaByPage,
    sourceWorkspaces: manifest.workspaces ?? {},
  };
}
