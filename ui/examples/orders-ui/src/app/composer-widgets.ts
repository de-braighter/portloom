import { Component, computed, signal, type Type } from '@angular/core';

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
@Component({
  selector: 'pl-demo-semantic-node-diff',
  standalone: true,
  inputs: ['changeSet', 'onAction'],
  template: `
    @if (cs(); as cs) {
      <section class="card shadow-sm" data-pl-custom="semantic-node-diff">
        <div class="card-header py-3 px-4">
          <h2 class="h5 fw-bold mb-1">Promote {{ cs.id }} into concept-map</h2>
          <div class="small text-body-secondary">
            {{ cs.reason }} · test revision {{ cs.testRevision }} against production {{ cs.productiveRevision }} · fork {{ cs.forkRevision }}
          </div>
        </div>
        <div class="table-responsive">
          <table class="table align-middle mb-0">
            <thead>
              <tr>
                <th class="ps-4">Node</th>
                <th>Test (To Promote)</th>
                <th class="text-end pe-4">Production Now</th>
              </tr>
            </thead>
            <tbody>
              @for (node of cs.nodes || []; track node.nodeId) {
                <tr [attr.data-pl-diff-node]="node.nodeId">
                  <td class="ps-4 py-3">
                    <div class="fw-semibold pl-jq-node-id">{{ node.nodeId }}</div>
                    <div class="small text-body-secondary">{{ node.nodeKind }}</div>
                  </td>
                  <td class="font-monospace small py-3">
                    @if (node.removedLine) {
                      <div class="pl-jq-diff-removed">{{ node.removedLine }}</div>
                    }
                    @if (node.addedLine) {
                      <div class="pl-jq-diff-added fw-semibold">{{ node.addedLine }}</div>
                    }
                    <div class="text-body-secondary">{{ node.testSummary }}</div>
                  </td>
                  <td class="text-end small pe-4 py-3">
                    <span
                      [style.color]="
                        node.conflicted && (!node.resolution || node.resolution === 'UNRESOLVED')
                          ? '#fb923c'
                          : node.resolution && node.resolution !== 'UNRESOLVED'
                            ? '#4ade80'
                            : '#94a3b8'
                      "
                      class="fw-medium"
                    >
                      {{ node.productionStatus }}
                    </span>
                  </td>
                </tr>
                @if (node.conflicted) {
                  <tr>
                    <td colspan="3" class="px-4 pb-4 pt-1 border-top-0">
                      <div class="pl-jq-subcard p-3">
                        <div class="row g-2 mb-3 font-monospace small">
                          <div class="col-md-4">
                            <div class="pl-jq-code-box p-2 h-100">
                              <div class="text-uppercase text-body-secondary fw-semibold mb-1" style="font-size: 0.7rem">
                                Fork {{ cs.forkRevision }}
                              </div>
                              <div>{{ node.forkValue }}</div>
                            </div>
                          </div>
                          <div class="col-md-4">
                            <div class="pl-jq-code-box p-2 h-100">
                              <div class="text-uppercase text-body-secondary fw-semibold mb-1" style="font-size: 0.7rem">
                                Test {{ cs.testRevision }}
                              </div>
                              <div>{{ node.testValue }}</div>
                            </div>
                          </div>
                          <div class="col-md-4">
                            <div class="pl-jq-code-box p-2 h-100">
                              <div class="text-uppercase text-body-secondary fw-semibold mb-1" style="font-size: 0.7rem">
                                Production {{ cs.productiveRevision }}
                              </div>
                              <div style="white-space: pre-line">{{ node.productionValue }}</div>
                            </div>
                          </div>
                        </div>
                        <div class="d-flex flex-wrap align-items-center gap-2">
                          <button
                            type="button"
                            class="btn btn-sm"
                            [class.btn-primary]="node.resolution === 'TAKE_TEST'"
                            [class.btn-outline-secondary]="node.resolution !== 'TAKE_TEST'"
                            data-pl-resolve="TAKE_TEST"
                            (click)="resolve(node.nodeId, 'TAKE_TEST')"
                          >
                            Take test
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            [class.btn-primary]="node.resolution === 'TAKE_PRODUCTION'"
                            [class.btn-outline-secondary]="node.resolution !== 'TAKE_PRODUCTION'"
                            data-pl-resolve="TAKE_PRODUCTION"
                            (click)="resolve(node.nodeId, 'TAKE_PRODUCTION')"
                          >
                            Take production
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            [class.btn-primary]="node.resolution === 'MERGE_IN_TEST'"
                            [class.btn-outline-primary]="node.resolution !== 'MERGE_IN_TEST'"
                            data-pl-resolve="MERGE_IN_TEST"
                            (click)="resolve(node.nodeId, 'MERGE_IN_TEST')"
                          >
                            Merge in test
                          </button>
                          @if (node.resolution && node.resolution !== 'UNRESOLVED') {
                            <span class="pl-jq-chip pl-jq-chip-green ms-auto">
                              resolved · {{ node.resolution }}
                            </span>
                          }
                        </div>
                      </div>
                    </td>
                  </tr>
                }
              }
            </tbody>
          </table>
        </div>
      </section>
    }
  `,
})
export class SemanticNodeDiffComponent {
  protected readonly cs = signal<ComposerChangeSetView | undefined>(undefined);
  onAction: CustomBlockActionFn | undefined;

  set changeSet(value: ComposerChangeSetView | undefined) {
    this.cs.set(value);
  }

  protected resolve(
    nodeId: string,
    resolution: 'TAKE_TEST' | 'TAKE_PRODUCTION' | 'MERGE_IN_TEST',
  ): void {
    void this.onAction?.('resolveConflict', { nodeId, resolution });
  }
}

/**
 * Pure presentation custom block #2: Side-by-side live rendering of concept:C08 with signature neon-cyan glow on Test 57.
 */
@Component({
  selector: 'pl-demo-concept-live-preview',
  standalone: true,
  inputs: ['changeSet'],
  template: `
    @if (cs(); as cs) {
      <section class="card shadow-sm" data-pl-custom="concept-live-preview">
        <div class="card-header py-3 px-4">
          <h3 class="h6 fw-semibold mb-0">
            Preview · test definitions over production data · concept:C08
          </h3>
        </div>
        <div class="card-body p-4">
          <div class="row g-3">
            <div class="col-md-6">
              <div class="small text-body-secondary mb-2">Production {{ cs.productiveRevision }}</div>
              <div class="pl-jq-subcard p-4 h-100">
                <div class="small text-body-secondary font-monospace mb-2">concept · C08</div>
                <div class="h5 fw-bold mb-2">Graph as the only truth</div>
                <p class="small text-body-secondary mb-3">
                  The store holds every promise; files are views.
                </p>
                <div class="d-flex flex-wrap gap-2">
                  @if (isPromoted()) {
                    <span class="pl-jq-chip pl-jq-chip-green">accepted</span>
                    <span class="pl-jq-chip pl-jq-chip-cyan">core</span>
                    <span class="pl-jq-chip">north star</span>
                  } @else {
                    <span class="pl-jq-chip">accepted</span>
                    <span class="pl-jq-chip">core</span>
                    <span class="pl-jq-chip">north star</span>
                  }
                </div>
              </div>
            </div>
            <div class="col-md-6">
              <div class="small text-body-secondary mb-2">
                Test {{ cs.testRevision }} · after promotion
              </div>
              <div class="pl-jq-glow-card p-4 h-100">
                <div class="small text-body-secondary font-monospace mb-2">concept · C08</div>
                <div class="h5 fw-bold mb-2">Graph as the only truth</div>
                <p class="small text-body-secondary mb-3">
                  The store holds every promise; files are views.
                </p>
                <div class="d-flex flex-wrap gap-2">
                  <span class="pl-jq-chip pl-jq-chip-green">accepted</span>
                  <span class="pl-jq-chip pl-jq-chip-cyan">core</span>
                  <span class="pl-jq-chip">north star</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    }
  `,
})
export class ConceptLivePreviewComponent {
  protected readonly cs = signal<ComposerChangeSetView | undefined>(undefined);
  protected readonly isPromoted = computed(() => this.cs()?.status === 'PROMOTED');

  set changeSet(value: ComposerChangeSetView | undefined) {
    this.cs.set(value);
  }
}

/**
 * Pure presentation custom block #3: Centered bottom promotion pipeline card with neon-cyan Test node -> Productive node.
 */
@Component({
  selector: 'pl-demo-promotion-lineage-bar',
  standalone: true,
  inputs: ['changeSet'],
  template: `
    @if (cs(); as cs) {
      <div
        class="card p-3"
        role="region"
        aria-label="Promotion lineage"
        data-pl-custom="promotion-lineage-bar"
      >
        <div class="d-flex flex-column flex-md-row align-items-stretch align-items-md-center justify-content-between gap-3">
          <div class="pl-jq-glow-card px-4 py-3 flex-grow-1">
            <div class="fw-bold">Test</div>
            <div class="small font-monospace text-body-secondary">{{ cs.testTarget }}</div>
            <div class="small text-body-secondary mt-1">definitions here, data read from production</div>
          </div>
          <div class="text-center small text-body-secondary px-2 flex-shrink-0">
            <div class="fw-semibold" style="color: #67e8f9">Judge → Promote</div>
            <div class="my-1" style="color: #38bdf8">──────▶</div>
            <div>one guarded commit</div>
          </div>
          <div class="pl-jq-subcard px-4 py-3 flex-grow-1">
            <div class="fw-bold">Productive</div>
            <div class="small font-monospace text-body-secondary">{{ cs.productiveTarget }}</div>
            <div class="small text-body-secondary mt-1">pages redraw live on promotion</div>
          </div>
        </div>
      </div>
    }
  `,
})
export class PromotionLineageBarComponent {
  protected readonly cs = signal<ComposerChangeSetView | undefined>(undefined);

  set changeSet(value: ComposerChangeSetView | undefined) {
    this.cs.set(value);
  }
}

export const COMPOSER_CUSTOM_BLOCKS: Record<string, Type<unknown>> = {
  'semantic-node-diff': SemanticNodeDiffComponent,
  'concept-live-preview': ConceptLivePreviewComponent,
  'promotion-lineage-bar': PromotionLineageBarComponent,
};
