import { Fragment, type ComponentType } from 'react';
import type { CustomBlockProps } from '@portloom/react';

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

interface SemanticNodeDiffProps extends CustomBlockProps {
  changeSet?: ComposerChangeSetView;
  onAction?: CustomBlockActionFn;
}

/**
 * Pure presentation custom block #1: Portloom Studio 3-Way Semantic Node Diff + inline conflict resolver.
 * Contains zero HTTP, router, or session logic — emits declarative `onAction('resolveConflict', ...)` back to Portloom.
 */
export function SemanticNodeDiff({ changeSet: cs, onAction }: SemanticNodeDiffProps) {
  if (!cs) {
    return null;
  }

  const resolve = (
    nodeId: string,
    resolution: 'TAKE_TEST' | 'TAKE_PRODUCTION' | 'MERGE_IN_TEST',
  ) => {
    void onAction?.('resolveConflict', { nodeId, resolution });
  };

  return (
    <section className="card shadow-sm" data-pl-custom="semantic-node-diff">
      <div className="card-header py-3 px-4">
        <h2 className="h5 fw-bold mb-1">Promote {cs.id} into concept-map</h2>
        <div className="small text-body-secondary">
          {cs.reason} · test revision {cs.testRevision} against production {cs.productiveRevision}{' '}
          · fork {cs.forkRevision}
        </div>
      </div>
      <div className="table-responsive">
        <table className="table align-middle mb-0">
          <thead>
            <tr>
              <th className="ps-4">Node</th>
              <th>Test (To Promote)</th>
              <th className="text-end pe-4">Production Now</th>
            </tr>
          </thead>
          <tbody>
            {(cs.nodes ?? []).map((node) => {
              const statusColor =
                node.conflicted && (!node.resolution || node.resolution === 'UNRESOLVED')
                  ? '#fb923c'
                  : node.resolution && node.resolution !== 'UNRESOLVED'
                    ? '#4ade80'
                    : '#94a3b8';

              return (
                <Fragment key={node.nodeId}>
                  <tr data-pl-diff-node={node.nodeId}>
                    <td className="ps-4 py-3">
                      <div className="fw-semibold pl-jq-node-id">{node.nodeId}</div>
                      <div className="small text-body-secondary">{node.nodeKind}</div>
                    </td>
                    <td className="font-monospace small py-3">
                      {node.removedLine && (
                        <div className="pl-jq-diff-removed">{node.removedLine}</div>
                      )}
                      {node.addedLine && (
                        <div className="pl-jq-diff-added fw-semibold">{node.addedLine}</div>
                      )}
                      <div className="text-body-secondary">{node.testSummary}</div>
                    </td>
                    <td className="text-end small pe-4 py-3">
                      <span style={{ color: statusColor }} className="fw-medium">
                        {node.productionStatus}
                      </span>
                    </td>
                  </tr>
                  {node.conflicted && (
                    <tr>
                      <td colSpan={3} className="px-4 pb-4 pt-1 border-top-0">
                        <div className="pl-jq-subcard p-3">
                          <div className="row g-2 mb-3 font-monospace small">
                            <div className="col-md-4">
                              <div className="pl-jq-code-box p-2 h-100">
                                <div
                                  className="text-uppercase text-body-secondary fw-semibold mb-1"
                                  style={{ fontSize: '0.7rem' }}
                                >
                                  Fork {cs.forkRevision}
                                </div>
                                <div>{node.forkValue}</div>
                              </div>
                            </div>
                            <div className="col-md-4">
                              <div className="pl-jq-code-box p-2 h-100">
                                <div
                                  className="text-uppercase text-body-secondary fw-semibold mb-1"
                                  style={{ fontSize: '0.7rem' }}
                                >
                                  Test {cs.testRevision}
                                </div>
                                <div>{node.testValue}</div>
                              </div>
                            </div>
                            <div className="col-md-4">
                              <div className="pl-jq-code-box p-2 h-100">
                                <div
                                  className="text-uppercase text-body-secondary fw-semibold mb-1"
                                  style={{ fontSize: '0.7rem' }}
                                >
                                  Production {cs.productiveRevision}
                                </div>
                                <div style={{ whiteSpace: 'pre-line' }}>{node.productionValue}</div>
                              </div>
                            </div>
                          </div>
                          <div className="d-flex flex-wrap align-items-center gap-2">
                            <button
                              type="button"
                              className={`btn btn-sm ${
                                node.resolution === 'TAKE_TEST'
                                  ? 'btn-primary'
                                  : 'btn-outline-secondary'
                              }`}
                              data-pl-resolve="TAKE_TEST"
                              onClick={() => resolve(node.nodeId, 'TAKE_TEST')}
                            >
                              Take test
                            </button>
                            <button
                              type="button"
                              className={`btn btn-sm ${
                                node.resolution === 'TAKE_PRODUCTION'
                                  ? 'btn-primary'
                                  : 'btn-outline-secondary'
                              }`}
                              data-pl-resolve="TAKE_PRODUCTION"
                              onClick={() => resolve(node.nodeId, 'TAKE_PRODUCTION')}
                            >
                              Take production
                            </button>
                            <button
                              type="button"
                              className={`btn btn-sm ${
                                node.resolution === 'MERGE_IN_TEST'
                                  ? 'btn-primary'
                                  : 'btn-outline-primary'
                              }`}
                              data-pl-resolve="MERGE_IN_TEST"
                              onClick={() => resolve(node.nodeId, 'MERGE_IN_TEST')}
                            >
                              Merge in test
                            </button>
                            {node.resolution && node.resolution !== 'UNRESOLVED' && (
                              <span className="pl-jq-chip pl-jq-chip-green ms-auto">
                                resolved · {node.resolution}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

interface ConceptLivePreviewProps extends CustomBlockProps {
  changeSet?: ComposerChangeSetView;
}

/**
 * Pure presentation custom block #2: Side-by-side live rendering of concept:C08 with signature neon-cyan glow on Test 57.
 */
export function ConceptLivePreview({ changeSet: cs }: ConceptLivePreviewProps) {
  if (!cs) {
    return null;
  }
  const isPromoted = cs.status === 'PROMOTED';

  return (
    <section className="card shadow-sm" data-pl-custom="concept-live-preview">
      <div className="card-header py-3 px-4">
        <h3 className="h6 fw-semibold mb-0">
          Preview · test definitions over production data · concept:C08
        </h3>
      </div>
      <div className="card-body p-4">
        <div className="row g-3">
          <div className="col-md-6">
            <div className="small text-body-secondary mb-2">
              Production {cs.productiveRevision}
            </div>
            <div className="pl-jq-subcard p-4 h-100">
              <div className="small text-body-secondary font-monospace mb-2">concept · C08</div>
              <div className="h5 fw-bold mb-2">Graph as the only truth</div>
              <p className="small text-body-secondary mb-3">
                The store holds every promise; files are views.
              </p>
              <div className="d-flex flex-wrap gap-2">
                {isPromoted ? (
                  <>
                    <span className="pl-jq-chip pl-jq-chip-green">accepted</span>
                    <span className="pl-jq-chip pl-jq-chip-cyan">core</span>
                    <span className="pl-jq-chip">north star</span>
                  </>
                ) : (
                  <>
                    <span className="pl-jq-chip">accepted</span>
                    <span className="pl-jq-chip">core</span>
                    <span className="pl-jq-chip">north star</span>
                  </>
                )}
              </div>
            </div>
          </div>
          <div className="col-md-6">
            <div className="small text-body-secondary mb-2">
              Test {cs.testRevision} · after promotion
            </div>
            <div className="pl-jq-glow-card p-4 h-100">
              <div className="small text-body-secondary font-monospace mb-2">concept · C08</div>
              <div className="h5 fw-bold mb-2">Graph as the only truth</div>
              <p className="small text-body-secondary mb-3">
                The store holds every promise; files are views.
              </p>
              <div className="d-flex flex-wrap gap-2">
                <span className="pl-jq-chip pl-jq-chip-green">accepted</span>
                <span className="pl-jq-chip pl-jq-chip-cyan">core</span>
                <span className="pl-jq-chip">north star</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

interface PromotionLineageBarProps extends CustomBlockProps {
  changeSet?: ComposerChangeSetView;
}

/**
 * Pure presentation custom block #3: Centered bottom promotion pipeline card with neon-cyan Test node -> Productive node.
 */
export function PromotionLineageBar({ changeSet: cs }: PromotionLineageBarProps) {
  if (!cs) {
    return null;
  }

  return (
    <div
      className="card p-3"
      role="region"
      aria-label="Promotion lineage"
      data-pl-custom="promotion-lineage-bar"
    >
      <div className="d-flex flex-column flex-md-row align-items-stretch align-items-md-center justify-content-between gap-3">
        <div className="pl-jq-glow-card px-4 py-3 flex-grow-1">
          <div className="fw-bold">Test</div>
          <div className="small font-monospace text-body-secondary">{cs.testTarget}</div>
          <div className="small text-body-secondary mt-1">
            definitions here, data read from production
          </div>
        </div>
        <div className="text-center small text-body-secondary px-2 flex-shrink-0">
          <div className="fw-semibold" style={{ color: '#67e8f9' }}>
            Judge → Promote
          </div>
          <div className="my-1" style={{ color: '#38bdf8' }}>
            ──────▶
          </div>
          <div>one guarded commit</div>
        </div>
        <div className="pl-jq-subcard px-4 py-3 flex-grow-1">
          <div className="fw-bold">Productive</div>
          <div className="small font-monospace text-body-secondary">{cs.productiveTarget}</div>
          <div className="small text-body-secondary mt-1">
            pages redraw live on promotion
          </div>
        </div>
      </div>
    </div>
  );
}

export const COMPOSER_CUSTOM_BLOCKS: Record<string, ComponentType<CustomBlockProps>> = {
  'semantic-node-diff': SemanticNodeDiff,
  'concept-live-preview': ConceptLivePreview,
  'promotion-lineage-bar': PromotionLineageBar,
};
