import { Fragment, defineComponent, h, type Component, type PropType } from 'vue';

export interface ComposerNodeDiff {
  nodeId: string;
  nodeKind: string;
  removedLine?: string;
  addedLine?: string;
  testSummary: string;
  productionStatus: string;
  conflicted: boolean;
  resolution?: 'UNRESOLVED' | 'TAKE_TEST' | 'TAKE_PRODUCTION' | 'MERGE_IN_TEST';
  forkValue?: string;
  testValue?: string;
  productionValue?: string;
}

export interface ComposerChangeSetView {
  id?: string;
  status?: string;
  reason?: string;
  testTarget?: string;
  productiveTarget?: string;
  forkRevision?: number;
  testRevision?: number;
  productiveRevision?: number;
  nodes?: ComposerNodeDiff[];
}

export type CustomBlockActionFn = (
  actionKey: string,
  payload?: Record<string, unknown>,
) => Promise<boolean>;

/**
 * Pure presentation custom block #1: Portloom Studio 3-Way Semantic Node Diff + inline conflict resolver.
 * Contains zero HTTP, router, or session logic — emits declarative `onAction('resolveConflict', ...)` back to Portloom.
 */
export const SemanticNodeDiff = defineComponent({
  name: 'SemanticNodeDiff',
  props: {
    changeSet: {
      type: Object as PropType<ComposerChangeSetView>,
      default: undefined,
    },
    onAction: {
      type: Function as PropType<CustomBlockActionFn>,
      default: undefined,
    },
  },
  setup(props) {
    const resolve = (
      nodeId: string,
      resolution: 'TAKE_TEST' | 'TAKE_PRODUCTION' | 'MERGE_IN_TEST',
    ) => {
      void props.onAction?.('resolveConflict', { nodeId, resolution });
    };

    return () => {
      const cs = props.changeSet;
      if (!cs) {
        return null;
      }

      return h('section', { class: 'card shadow-sm', 'data-pl-custom': 'semantic-node-diff' }, [
        h('div', { class: 'card-header py-3 px-4' }, [
          h('h2', { class: 'h5 fw-bold mb-1' }, `Promote ${cs.id} into concept-map`),
          h(
            'div',
            { class: 'small text-body-secondary' },
            `${cs.reason} · test revision ${cs.testRevision} against production ${cs.productiveRevision} · fork ${cs.forkRevision}`,
          ),
        ]),
        h('div', { class: 'table-responsive' }, [
          h('table', { class: 'table align-middle mb-0' }, [
            h('thead', null, [
              h('tr', null, [
                h('th', { class: 'ps-4' }, 'Node'),
                h('th', null, 'Test (To Promote)'),
                h('th', { class: 'text-end pe-4' }, 'Production Now'),
              ]),
            ]),
            h(
              'tbody',
              null,
              (cs.nodes ?? []).map((node) => {
                const statusColor =
                  node.conflicted && (!node.resolution || node.resolution === 'UNRESOLVED')
                    ? '#fb923c'
                    : node.resolution && node.resolution !== 'UNRESOLVED'
                      ? '#4ade80'
                      : '#94a3b8';

                return h(Fragment, { key: node.nodeId }, [
                  h('tr', { 'data-pl-diff-node': node.nodeId }, [
                    h('td', { class: 'ps-4 py-3' }, [
                      h('div', { class: 'fw-semibold pl-jq-node-id' }, node.nodeId),
                      h('div', { class: 'small text-body-secondary' }, node.nodeKind),
                    ]),
                    h('td', { class: 'font-monospace small py-3' }, [
                      node.removedLine
                        ? h('div', { class: 'pl-jq-diff-removed' }, node.removedLine)
                        : null,
                      node.addedLine
                        ? h('div', { class: 'pl-jq-diff-added fw-semibold' }, node.addedLine)
                        : null,
                      h('div', { class: 'text-body-secondary' }, node.testSummary),
                    ]),
                    h('td', { class: 'text-end small pe-4 py-3' }, [
                      h(
                        'span',
                        { style: { color: statusColor }, class: 'fw-medium' },
                        node.productionStatus,
                      ),
                    ]),
                  ]),
                  node.conflicted
                    ? h('tr', null, [
                        h('td', { colspan: 3, class: 'px-4 pb-4 pt-1 border-top-0' }, [
                          h('div', { class: 'pl-jq-subcard p-3' }, [
                            h('div', { class: 'row g-2 mb-3 font-monospace small' }, [
                              h('div', { class: 'col-md-4' }, [
                                h('div', { class: 'pl-jq-code-box p-2 h-100' }, [
                                  h(
                                    'div',
                                    {
                                      class: 'text-uppercase text-body-secondary fw-semibold mb-1',
                                      style: { fontSize: '0.7rem' },
                                    },
                                    `Fork ${cs.forkRevision}`,
                                  ),
                                  h('div', null, node.forkValue),
                                ]),
                              ]),
                              h('div', { class: 'col-md-4' }, [
                                h('div', { class: 'pl-jq-code-box p-2 h-100' }, [
                                  h(
                                    'div',
                                    {
                                      class: 'text-uppercase text-body-secondary fw-semibold mb-1',
                                      style: { fontSize: '0.7rem' },
                                    },
                                    `Test ${cs.testRevision}`,
                                  ),
                                  h('div', null, node.testValue),
                                ]),
                              ]),
                              h('div', { class: 'col-md-4' }, [
                                h('div', { class: 'pl-jq-code-box p-2 h-100' }, [
                                  h(
                                    'div',
                                    {
                                      class: 'text-uppercase text-body-secondary fw-semibold mb-1',
                                      style: { fontSize: '0.7rem' },
                                    },
                                    `Production ${cs.productiveRevision}`,
                                  ),
                                  h('div', { style: { whiteSpace: 'pre-line' } }, node.productionValue),
                                ]),
                              ]),
                            ]),
                            h('div', { class: 'd-flex flex-wrap align-items-center gap-2' }, [
                              h(
                                'button',
                                {
                                  type: 'button',
                                  class: `btn btn-sm ${
                                    node.resolution === 'TAKE_TEST'
                                      ? 'btn-primary'
                                      : 'btn-outline-secondary'
                                  }`,
                                  'data-pl-resolve': 'TAKE_TEST',
                                  onClick: () => resolve(node.nodeId, 'TAKE_TEST'),
                                },
                                'Take test',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  class: `btn btn-sm ${
                                    node.resolution === 'TAKE_PRODUCTION'
                                      ? 'btn-primary'
                                      : 'btn-outline-secondary'
                                  }`,
                                  'data-pl-resolve': 'TAKE_PRODUCTION',
                                  onClick: () => resolve(node.nodeId, 'TAKE_PRODUCTION'),
                                },
                                'Take production',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  class: `btn btn-sm ${
                                    node.resolution === 'MERGE_IN_TEST'
                                      ? 'btn-primary'
                                      : 'btn-outline-primary'
                                  }`,
                                  'data-pl-resolve': 'MERGE_IN_TEST',
                                  onClick: () => resolve(node.nodeId, 'MERGE_IN_TEST'),
                                },
                                'Merge in test',
                              ),
                              node.resolution && node.resolution !== 'UNRESOLVED'
                                ? h(
                                    'span',
                                    { class: 'pl-jq-chip pl-jq-chip-green ms-auto' },
                                    `resolved · ${node.resolution}`,
                                  )
                                : null,
                            ]),
                          ]),
                        ]),
                      ])
                    : null,
                ]);
              }),
            ),
          ]),
        ]),
      ]);
    };
  },
});

/**
 * Pure presentation custom block #2: Side-by-side live rendering of concept:C08 with signature neon-cyan glow on Test 57.
 */
export const ConceptLivePreview = defineComponent({
  name: 'ConceptLivePreview',
  props: {
    changeSet: {
      type: Object as PropType<ComposerChangeSetView>,
      default: undefined,
    },
  },
  setup(props) {
    return () => {
      const cs = props.changeSet;
      if (!cs) {
        return null;
      }
      const isPromoted = cs.status === 'PROMOTED';

      return h('section', { class: 'card shadow-sm', 'data-pl-custom': 'concept-live-preview' }, [
        h('div', { class: 'card-header py-3 px-4' }, [
          h(
            'h3',
            { class: 'h6 fw-semibold mb-0' },
            'Preview · test definitions over production data · concept:C08',
          ),
        ]),
        h('div', { class: 'card-body p-4' }, [
          h('div', { class: 'row g-3' }, [
            h('div', { class: 'col-md-6' }, [
              h('div', { class: 'small text-body-secondary mb-2' }, `Production ${cs.productiveRevision}`),
              h('div', { class: 'pl-jq-subcard p-4 h-100' }, [
                h('div', { class: 'small text-body-secondary font-monospace mb-2' }, 'concept · C08'),
                h('div', { class: 'h5 fw-bold mb-2' }, 'Graph as the only truth'),
                h(
                  'p',
                  { class: 'small text-body-secondary mb-3' },
                  'The store holds every promise; files are views.',
                ),
                h(
                  'div',
                  { class: 'd-flex flex-wrap gap-2' },
                  isPromoted
                    ? [
                        h('span', { class: 'pl-jq-chip pl-jq-chip-green' }, 'accepted'),
                        h('span', { class: 'pl-jq-chip pl-jq-chip-cyan' }, 'core'),
                        h('span', { class: 'pl-jq-chip' }, 'north star'),
                      ]
                    : [
                        h('span', { class: 'pl-jq-chip' }, 'accepted'),
                        h('span', { class: 'pl-jq-chip' }, 'core'),
                        h('span', { class: 'pl-jq-chip' }, 'north star'),
                      ],
                ),
              ]),
            ]),
            h('div', { class: 'col-md-6' }, [
              h(
                'div',
                { class: 'small text-body-secondary mb-2' },
                `Test ${cs.testRevision} · after promotion`,
              ),
              h('div', { class: 'pl-jq-glow-card p-4 h-100' }, [
                h('div', { class: 'small text-body-secondary font-monospace mb-2' }, 'concept · C08'),
                h('div', { class: 'h5 fw-bold mb-2' }, 'Graph as the only truth'),
                h(
                  'p',
                  { class: 'small text-body-secondary mb-3' },
                  'The store holds every promise; files are views.',
                ),
                h('div', { class: 'd-flex flex-wrap gap-2' }, [
                  h('span', { class: 'pl-jq-chip pl-jq-chip-green' }, 'accepted'),
                  h('span', { class: 'pl-jq-chip pl-jq-chip-cyan' }, 'core'),
                  h('span', { class: 'pl-jq-chip' }, 'north star'),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]);
    };
  },
});

/**
 * Pure presentation custom block #3: Centered bottom promotion pipeline card with neon-cyan Test node -> Productive node.
 */
export const PromotionLineageBar = defineComponent({
  name: 'PromotionLineageBar',
  props: {
    changeSet: {
      type: Object as PropType<ComposerChangeSetView>,
      default: undefined,
    },
  },
  setup(props) {
    return () => {
      const cs = props.changeSet;
      if (!cs) {
        return null;
      }

      return h(
        'div',
        {
          class: 'card p-3',
          role: 'region',
          'aria-label': 'Promotion lineage',
          'data-pl-custom': 'promotion-lineage-bar',
        },
        [
          h(
            'div',
            {
              class:
                'd-flex flex-column flex-md-row align-items-stretch align-items-md-center justify-content-between gap-3',
            },
            [
              h('div', { class: 'pl-jq-glow-card px-4 py-3 flex-grow-1' }, [
                h('div', { class: 'fw-bold' }, 'Test'),
                h('div', { class: 'small font-monospace text-body-secondary' }, cs.testTarget),
                h(
                  'div',
                  { class: 'small text-body-secondary mt-1' },
                  'definitions here, data read from production',
                ),
              ]),
              h('div', { class: 'text-center small text-body-secondary px-2 flex-shrink-0' }, [
                h('div', { class: 'fw-semibold', style: { color: '#67e8f9' } }, 'Judge → Promote'),
                h('div', { class: 'my-1', style: { color: '#38bdf8' } }, '──────▶'),
                h('div', null, 'one guarded commit'),
              ]),
              h('div', { class: 'pl-jq-subcard px-4 py-3 flex-grow-1' }, [
                h('div', { class: 'fw-bold' }, 'Productive'),
                h('div', { class: 'small font-monospace text-body-secondary' }, cs.productiveTarget),
                h(
                  'div',
                  { class: 'small text-body-secondary mt-1' },
                  'pages redraw live on promotion',
                ),
              ]),
            ],
          ),
        ],
      );
    };
  },
});

export const COMPOSER_CUSTOM_BLOCKS: Record<string, Component> = {
  'semantic-node-diff': SemanticNodeDiff,
  'concept-live-preview': ConceptLivePreview,
  'promotion-lineage-bar': PromotionLineageBar,
};
