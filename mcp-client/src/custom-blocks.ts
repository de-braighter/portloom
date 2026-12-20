export interface SemanticAriaNode {
  role: string;
  name: string;
  text?: string;
  actionKey?: string;
  payload?: Record<string, unknown>;
}

export type CustomBlockDescriptorFn = (
  inputs: Record<string, unknown>,
) => {
  summary: string;
  ariaNodes: SemanticAriaNode[];
  data: Record<string, unknown>;
};

function describeSemanticNodeDiff(inputs: Record<string, unknown>) {
  const cs = (inputs.changeSet ?? {}) as Record<string, unknown>;
  const id = String(cs.id ?? 'unknown');
  const nodes = Array.isArray(cs.nodes) ? (cs.nodes as Array<Record<string, unknown>>) : [];
  const ariaNodes: SemanticAriaNode[] = [
    {
      role: 'heading',
      name: `Promote ${id} into concept-map`,
      text: `${String(cs.reason ?? '')} · test revision ${String(cs.testRevision ?? '')} against production ${String(cs.productiveRevision ?? '')} · fork ${String(cs.forkRevision ?? '')}`,
    },
  ];
  for (const node of nodes) {
    const nodeId = String(node.nodeId ?? '');
    if (node.conflicted) {
      ariaNodes.push(
        {
          role: 'button',
          name: 'Take test',
          actionKey: 'resolveConflict',
          payload: { nodeId, resolution: 'TAKE_TEST' },
        },
        {
          role: 'button',
          name: 'Take production',
          actionKey: 'resolveConflict',
          payload: { nodeId, resolution: 'TAKE_PRODUCTION' },
        },
        {
          role: 'button',
          name: 'Merge in test',
          actionKey: 'resolveConflict',
          payload: { nodeId, resolution: 'MERGE_IN_TEST' },
        },
      );
    }
  }
  const unresolvedCount = nodes.filter(
    (n) => Boolean(n.conflicted) && (!n.resolution || n.resolution === 'UNRESOLVED'),
  ).length;
  return {
    summary: `3-way semantic diff for '${id}' (${nodes.length} nodes, ${unresolvedCount} unresolved conflicts)`,
    ariaNodes,
    data: {
      id,
      status: cs.status,
      forkRevision: cs.forkRevision,
      testRevision: cs.testRevision,
      productiveRevision: cs.productiveRevision,
      unresolvedCount,
      nodes,
    },
  };
}

function describeConceptLivePreview(inputs: Record<string, unknown>) {
  const cs = (inputs.changeSet ?? {}) as Record<string, unknown>;
  const promoted = cs.status === 'PROMOTED';
  return {
    summary: `Live preview for concept:C08 (production ${String(cs.productiveRevision ?? '')} vs test ${String(cs.testRevision ?? '')}, promoted=${promoted})`,
    ariaNodes: [
      {
        role: 'heading',
        name: 'Preview · test definitions over production data · concept:C08',
      },
    ],
    data: {
      conceptId: 'concept:C08',
      productiveRevision: cs.productiveRevision,
      testRevision: cs.testRevision,
      promoted,
    },
  };
}

function describePromotionLineageBar(inputs: Record<string, unknown>) {
  const cs = (inputs.changeSet ?? {}) as Record<string, unknown>;
  return {
    summary: `Promotion lineage: ${String(cs.testTarget ?? '')} -> ${String(cs.productiveTarget ?? '')}`,
    ariaNodes: [
      {
        role: 'region',
        name: 'Promotion lineage',
        text: `${String(cs.testTarget ?? '')} -> ${String(cs.productiveTarget ?? '')}`,
      },
    ],
    data: {
      testTarget: cs.testTarget,
      productiveTarget: cs.productiveTarget,
      status: cs.status,
    },
  };
}

export const DEFAULT_CUSTOM_BLOCK_DESCRIPTORS: Record<string, CustomBlockDescriptorFn> = {
  'semantic-node-diff': describeSemanticNodeDiff,
  'concept-live-preview': describeConceptLivePreview,
  'promotion-lineage-bar': describePromotionLineageBar,
};
