import { Component, computed, signal, type OnDestroy } from '@angular/core';
import {
  loadAndValidateManifest,
  type CompiledUiManifest,
  type OpenApiDocument,
  type ValidationDiagnostic,
} from '@portloom/client-core';
import { PLAYGROUND_PRESETS, type PlaygroundPreset } from './playground-presets.js';
import { PlaygroundPreviewComponent } from './playground-preview.component.js';
import { activeSkinSignal } from '../site-skin.js';
import { PlChalkBoxComponent, PlChalkFrameComponent } from './chalk-box.component.js';
import { chalkArrowheadPath, chalkLinePath } from './chalk-svg.js';
import {
  extractPortloomTopology,
  synthesizeE2eMatrix,
  type ExtractedTopology,
  type SynthesizedE2eCheck,
} from './topology-analyzer.js';

const PLAYGROUND_FLOW_ARROW = [
  chalkLinePath(2, 22, 34, 22, 2609, 1.2, 1.1),
  chalkArrowheadPath(36, 22, 1, 0, 2621, 8.2),
].join(' ');

interface ValidationSnapshot {
  valid: boolean;
  diagnostics: ValidationDiagnostic[];
  compiled?: CompiledUiManifest;
  openApi?: OpenApiDocument;
  syntaxError?: string;
}

function runValidation(uiYaml: string, openApiYaml: string): ValidationSnapshot {
  try {
    const result = loadAndValidateManifest(uiYaml, openApiYaml);
    return {
      valid: result.valid,
      diagnostics: result.diagnostics,
      compiled: result.compiled,
      openApi: result.openApi,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      diagnostics: [
        {
          severity: 'error',
          code: 'YAML_SYNTAX_ERROR',
          path: 'yaml',
          message,
        },
      ],
      syntaxError: message,
    };
  }
}

@Component({
  selector: 'pl-live-yaml-playground',
  standalone: true,
  imports: [PlaygroundPreviewComponent, PlChalkBoxComponent, PlChalkFrameComponent],
  template: `
    <section
      id="live-playground"
      class="d-flex flex-column gap-4"
      data-pl-custom="live-yaml-playground"
      aria-label="Interactive Live YAML Playground"
    >
      @if (isBlueprint()) {
        <div class="d-flex flex-column gap-5 mb-2">
          <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
            <div class="col-12 col-lg-5">
              <div class="pl-bp-doc-kicker mb-2">05 · INTERACTIVE ZERO-BACKEND SANDBOX</div>
              <h1 class="pl-bp-headline mb-3">Live YAML Playground.</h1>
              <p class="pl-bp-lead mb-4">
                Edit <code class="pl-site-inline-code">ui.portloom.yaml</code> or <code class="pl-site-inline-code">openapi.yaml</code> live in the browser — watch Draft 2020-12 diagnostics, the rendered Portloom app, FSM topology, and synthesized E2E matrix update in real time.
              </p>
              <div class="d-flex flex-wrap gap-2" role="group" aria-label="Playground presets">
                @for (p of presets; track p.id) {
                  <button
                    type="button"
                    class="btn btn-sm"
                    [class.btn-primary]="activePresetId() === p.id"
                    [class.btn-outline-secondary]="activePresetId() !== p.id"
                    [attr.data-pl-preset]="p.id"
                    (click)="selectPreset(p.id)"
                  >
                    {{ p.label }}
                  </button>
                }
              </div>
            </div>

            <div class="col-12 col-lg-7">
              <pl-chalk-frame [seed]="2633">
                <div class="p-4 pl-chalk-canvas">
                  <div class="pl-bp-stacks-diagram">
                    <pl-chalk-box variant="single" [seed]="2647" class="h-100">
                      <div class="p-2 px-3 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>1. Edit YAML</div>
                        <div class="pl-chalk-sub">ui.portloom.yaml + openapi.yaml</div>
                      </div>
                    </pl-chalk-box>

                    <svg viewBox="0 0 40 44" class="d-none d-sm-block mx-auto" width="40" height="44" fill="none" aria-hidden="true">
                      <path [attr.d]="pgArrowPath" stroke="rgba(250,253,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="5 1.5 8 1.8" />
                    </svg>

                    <pl-chalk-box variant="hatched" [seed]="2663" class="h-100">
                      <div class="p-2 px-3 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>2. Validate</div>
                        <div class="pl-chalk-sub">Draft 2020-12 + Desugar AST</div>
                      </div>
                    </pl-chalk-box>

                    <svg viewBox="0 0 40 44" class="d-none d-sm-block mx-auto" width="40" height="44" fill="none" aria-hidden="true">
                      <path [attr.d]="pgArrowPath" stroke="rgba(250,253,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="5 1.5 8 1.8" />
                    </svg>

                    <pl-chalk-box variant="hatched" [seed]="2683" class="h-100">
                      <div class="p-2 px-3 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>3. Live Twin</div>
                        <div class="pl-chalk-sub">Browser App + FSM + E2E Matrix</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                </div>
              </pl-chalk-frame>
            </div>
          </div>

          <div class="pl-bp-metric-band" role="region" aria-label="Playground metrics">
            <div class="pl-bp-metric-cell">
              <span class="pl-bp-metric-num">3</span>
              <span class="pl-bp-metric-label">LIVE CONTRACT PRESETS</span>
            </div>
            <div class="pl-bp-metric-cell">
              <span class="pl-bp-metric-num">0</span>
              <span class="pl-bp-metric-label">BACKEND REQUIRED</span>
            </div>
            <div class="pl-bp-metric-cell">
              <span class="pl-bp-metric-num">LIVE</span>
              <span class="pl-bp-metric-label">APP + FSM + E2E MATRIX</span>
            </div>
          </div>
        </div>
      } @else {
        <div class="pt-1">
          <div class="d-flex flex-wrap align-items-end justify-content-between gap-3">
            <div>
              <span class="pl-jq-chip pl-jq-chip-cyan mb-2">Interactive Zero-Backend Sandbox</span>
              <h1 class="pl-bp-h2 mb-1">Live YAML Playground.</h1>
              <p class="mb-0 pl-ink-secondary">
                Edit <code class="pl-site-inline-code">ui.portloom.yaml</code> or <code class="pl-site-inline-code">openapi.yaml</code> on the left — watch live validation, the rendered Portloom app, FSM topology, and synthesized E2E matrix update on the right.
              </p>
            </div>
            <div class="d-flex flex-wrap gap-2" role="group" aria-label="Playground presets">
              @for (p of presets; track p.id) {
                <button
                  type="button"
                  class="btn btn-sm"
                  [class.btn-primary]="activePresetId() === p.id"
                  [class.btn-outline-secondary]="activePresetId() !== p.id"
                  [attr.data-pl-preset]="p.id"
                  (click)="selectPreset(p.id)"
                >
                  {{ p.label }}
                </button>
              }
            </div>
          </div>
        </div>
      }

      @if (activePreset().hint; as hint) {
        <div class="alert alert-info py-2 px-3 mb-0 small d-flex flex-wrap align-items-center justify-content-between gap-2" role="note">
          <span><strong>Try it:</strong> {{ hint }}</span>
          <span
            class="pl-jq-chip"
            [class.pl-jq-chip-green]="validation().valid && validation().diagnostics.length === 0"
            [class.pl-jq-chip-conflict]="!validation().valid"
            data-pl-validation-badge="true"
            role="status"
          >
            @if (validation().valid) {
              Contract Valid · {{ validation().diagnostics.length }} diagnostic{{ validation().diagnostics.length === 1 ? '' : 's' }}
            } @else {
              {{ errorCount() }} error{{ errorCount() === 1 ? '' : 's' }} · {{ warningCount() }} warning{{ warningCount() === 1 ? '' : 's' }}
            }
          </span>
        </div>
      }

      <div class="row g-3 align-items-stretch">
        <!-- Left Pane: Editable YAML Editors + Live Diagnostics -->
        <div class="col-12 col-xl-5 d-flex flex-column gap-2">
          <div class="card flex-grow-1 d-flex flex-column overflow-hidden">
            <div class="card-header py-2 px-3 d-flex flex-wrap align-items-center justify-content-between gap-2">
              <div class="btn-group btn-group-sm" role="tablist" aria-label="YAML contract editors">
                <button
                  type="button"
                  role="tab"
                  class="btn btn-sm"
                  [class.btn-primary]="editorTab() === 'ui'"
                  [class.btn-outline-secondary]="editorTab() !== 'ui'"
                  [attr.aria-selected]="editorTab() === 'ui'"
                  (click)="editorTab.set('ui')"
                >
                  ui.portloom.yaml
                </button>
                <button
                  type="button"
                  role="tab"
                  class="btn btn-sm"
                  [class.btn-primary]="editorTab() === 'openapi'"
                  [class.btn-outline-secondary]="editorTab() !== 'openapi'"
                  [attr.aria-selected]="editorTab() === 'openapi'"
                  (click)="editorTab.set('openapi')"
                >
                  openapi.yaml
                </button>
              </div>
              <button
                type="button"
                class="btn btn-sm btn-outline-secondary py-0 px-2"
                (click)="resetYaml()"
              >
                Reset YAML
              </button>
            </div>

            <div class="p-2 flex-grow-1 d-flex flex-column">
              @if (editorTab() === 'ui') {
                <label for="pg-ui-yaml-editor" class="visually-hidden">Editable ui.portloom.yaml contract</label>
                <textarea
                  id="pg-ui-yaml-editor"
                  class="form-control font-monospace pl-pg-editor flex-grow-1"
                  spellcheck="false"
                  [value]="uiYamlDraft()"
                  (input)="onUiYamlInput($event)"
                ></textarea>
              } @else {
                <label for="pg-openapi-yaml-editor" class="visually-hidden">Editable openapi.yaml contract</label>
                <textarea
                  id="pg-openapi-yaml-editor"
                  class="form-control font-monospace pl-pg-editor flex-grow-1"
                  spellcheck="false"
                  [value]="openApiYamlDraft()"
                  (input)="onOpenApiYamlInput($event)"
                ></textarea>
              }
            </div>

            @if (validation().diagnostics.length > 0) {
              <div class="border-top p-3 pl-pg-diagnostics" role="alert" data-pl-diagnostics="true">
                <div class="small fw-semibold mb-2" style="color: #fb923c">
                  Validation Diagnostics ({{ validation().diagnostics.length }})
                </div>
                <div class="d-flex flex-column gap-2" style="max-height: 180px; overflow-y: auto">
                  @for (d of validation().diagnostics; track $index) {
                    <div class="pl-jq-code-box p-2 small font-monospace">
                      <div class="d-flex flex-wrap align-items-center gap-2 mb-1">
                        <span
                          class="pl-jq-chip"
                          [class.pl-jq-chip-conflict]="d.severity === 'error'"
                          [class.pl-jq-chip-cyan]="d.severity === 'warning'"
                        >
                          {{ d.code }}
                        </span>
                        <span style="color: #a5b4fc">{{ d.path || '/' }}</span>
                      </div>
                      <div style="color: #f1f5f9">{{ d.message }}</div>
                    </div>
                  }
                </div>
              </div>
            }
          </div>
        </div>

        <!-- Right Pane: Live App Preview / State Machine & Topology / Synthesized E2E Matrix -->
        <div class="col-12 col-xl-7 d-flex flex-column">
          <div class="card flex-grow-1 d-flex flex-column overflow-hidden">
            <div class="card-header py-2 px-3 d-flex flex-wrap align-items-center justify-content-between gap-2">
              <div class="btn-group btn-group-sm" role="tablist" aria-label="Playground output views">
                <button
                  type="button"
                  role="tab"
                  class="btn btn-sm"
                  [class.btn-primary]="outputTab() === 'preview'"
                  [class.btn-outline-secondary]="outputTab() !== 'preview'"
                  [attr.aria-selected]="outputTab() === 'preview'"
                  (click)="outputTab.set('preview')"
                >
                  Live App Preview
                </button>
                <button
                  type="button"
                  role="tab"
                  class="btn btn-sm"
                  [class.btn-primary]="outputTab() === 'topology'"
                  [class.btn-outline-secondary]="outputTab() !== 'topology'"
                  [attr.aria-selected]="outputTab() === 'topology'"
                  (click)="outputTab.set('topology')"
                >
                  State Machine &amp; Topology
                </button>
                <button
                  type="button"
                  role="tab"
                  class="btn btn-sm"
                  [class.btn-primary]="outputTab() === 'e2e'"
                  [class.btn-outline-secondary]="outputTab() !== 'e2e'"
                  [attr.aria-selected]="outputTab() === 'e2e'"
                  (click)="outputTab.set('e2e')"
                >
                  Synthesized E2E Matrix ({{ e2eChecks().length }})
                </button>
              </div>
              <span class="small font-monospace" style="color: #94a3b8">
                {{ activePreset().tagline }}
              </span>
            </div>

            <div class="card-body p-3 flex-grow-1 overflow-auto">
              @if (outputTab() === 'preview') {
                @if (lastValid().compiled && lastValid().openApi) {
                  @if (!validation().valid) {
                    <div class="alert alert-warning py-2 px-3 mb-2 small" role="status">
                      Showing last valid contract snapshot while you fix {{ errorCount() }} diagnostic(s).
                    </div>
                  }
                  <pl-playground-preview
                    [preset]="activePreset()"
                    [compiled]="lastValid().compiled!"
                    [openApi]="lastValid().openApi!"
                  />
                } @else {
                  <div class="alert alert-danger mb-0" role="alert">
                    Fix the YAML diagnostics on the left to render the live preview.
                  </div>
                }
              } @else if (outputTab() === 'topology') {
                <div class="d-flex flex-column gap-3" data-pl-topology-view="true">
                  @for (slice of topology().slices; track slice.name) {
                    <div class="pl-jq-subcard p-3">
                      <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
                        <div class="d-flex align-items-center gap-2">
                          <span class="fw-bold text-white font-monospace">slice: {{ slice.name }}</span>
                          <span class="pl-jq-chip pl-jq-chip-cyan">{{ slice.bindingKind }}: {{ slice.bindingTarget }}</span>
                        </div>
                        @if (slice.stateField) {
                          <span class="small font-monospace" style="color: #94a3b8">
                            state.field = {{ slice.stateField }}
                          </span>
                        }
                      </div>

                      @if (slice.states.length > 0) {
                        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
                          <span class="small fw-semibold" style="color: #94a3b8">States:</span>
                          @for (st of slice.states; track st) {
                            <span
                              class="pl-jq-chip"
                              [class.pl-jq-chip-cyan]="st === slice.initialState"
                              [class.pl-jq-chip-green]="slice.terminalStates.includes(st)"
                            >
                              {{ st }}
                              @if (st === slice.initialState) { (init) }
                              @if (slice.terminalStates.includes(st)) { (terminal) }
                            </span>
                          }
                        </div>
                      }

                      <div class="table-responsive">
                        <table class="table table-sm align-middle mb-0 small">
                          <thead>
                            <tr>
                              <th>Flow</th>
                              <th>stateIn → toState</th>
                              <th>Guards / Decide / Load</th>
                              <th>Emit / Blocked Reason</th>
                            </tr>
                          </thead>
                          <tbody>
                            @for (flow of slice.flows; track flow.name) {
                              <tr>
                                <td class="font-monospace">
                                  <div class="fw-semibold pl-jq-node-id">{{ flow.name }}</div>
                                  @if (flow.operationId) {
                                    <div style="color: #94a3b8">{{ flow.operationId }}</div>
                                  }
                                </td>
                                <td class="font-monospace">
                                  <span style="color: #cbd5e1">
                                    {{ flow.stateIn.length ? flow.stateIn.join(', ') : '*' }}
                                  </span>
                                  <span class="mx-1" style="color: #38bdf8">→</span>
                                  <span style="color: #4ade80">
                                    {{ flow.toStates.length ? flow.toStates.join(', ') : 'same' }}
                                  </span>
                                </td>
                                <td>
                                  <div class="d-flex flex-wrap gap-1">
                                    @for (g of flow.guards; track g) {
                                      <span class="pl-jq-chip">guard: {{ g }}</span>
                                    }
                                    @if (flow.decideHook) {
                                      <span class="pl-jq-chip pl-jq-chip-cyan">decide: {{ flow.decideHook }}</span>
                                    }
                                    @for (l of flow.loadCalls; track l) {
                                      <span class="pl-jq-chip">load: {{ l }}</span>
                                    }
                                    @if (!flow.guards.length && !flow.decideHook && !flow.loadCalls.length) {
                                      <span style="color: #94a3b8">—</span>
                                    }
                                  </div>
                                </td>
                                <td>
                                  @for (em of flow.emits; track em) {
                                    <div class="font-monospace small" style="color: #67e8f9">emit {{ em }}</div>
                                  }
                                  @if (flow.blockedReason) {
                                    <div class="small" style="color: #fb923c">
                                      blocked: "{{ flow.blockedReason }}"
                                    </div>
                                  }
                                  @if (!flow.emits.length && !flow.blockedReason) {
                                    <span style="color: #94a3b8">—</span>
                                  }
                                </td>
                              </tr>
                            }
                          </tbody>
                        </table>
                      </div>
                    </div>
                  }

                  @if (topology().channels.length > 0 || topology().triggers.length > 0) {
                    <div class="row g-2">
                      @if (topology().channels.length > 0) {
                        <div class="col-12 col-md-5">
                          <div class="pl-jq-subcard p-3 h-100">
                            <div class="small fw-semibold text-uppercase mb-2" style="color: #94a3b8">
                              Outbox Channels
                            </div>
                            <div class="d-flex flex-column gap-2">
                              @for (ch of topology().channels; track ch.name) {
                                <div class="d-flex align-items-center justify-content-between gap-2 small">
                                  <span class="font-monospace text-white">{{ ch.name }}</span>
                                  <span class="pl-jq-chip pl-jq-chip-green">{{ ch.guaranteed }}</span>
                                </div>
                              }
                            </div>
                          </div>
                        </div>
                      }
                      <div class="col-12" [class.col-md-7]="topology().channels.length > 0">
                        <div class="pl-jq-subcard p-3 h-100">
                          <div class="small fw-semibold text-uppercase mb-2" style="color: #94a3b8">
                            Triggers ({{ topology().triggers.length }})
                          </div>
                          <div class="d-flex flex-column gap-1 small">
                            @for (tr of topology().triggers; track tr.kind + ':' + tr.id) {
                              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 border-bottom pb-1" style="border-color: #1e293b !important">
                                <div>
                                  <span
                                    class="pl-jq-chip me-2"
                                    [class.pl-jq-chip-cyan]="tr.kind === 'http'"
                                    [class.pl-jq-chip-green]="tr.kind === 'message'"
                                    [class.pl-jq-chip-conflict]="tr.kind === 'timer'"
                                  >
                                    {{ tr.kind }}
                                  </span>
                                  <span class="font-monospace text-white">{{ tr.id }}</span>
                                </div>
                                <span class="font-monospace" style="color: #94a3b8">→ {{ tr.targetFlow }}</span>
                              </div>
                            }
                          </div>
                        </div>
                      </div>
                    </div>
                  }
                </div>
              } @else {
                <div class="table-responsive" data-pl-e2e-matrix="true">
                  <table class="table table-sm align-middle mb-0 small">
                    <thead>
                      <tr>
                        <th>Layer</th>
                        <th>Target</th>
                        <th>Synthesized Assertion</th>
                      </tr>
                    </thead>
                    <tbody>
                      @for (chk of e2eChecks(); track $index) {
                        <tr>
                          <td class="text-nowrap">
                            <span
                              class="pl-jq-chip"
                              [class.pl-jq-chip-cyan]="chk.layer === 'Layer-0'"
                              [class.pl-jq-chip-green]="chk.layer === 'A11y-1.4.3' || chk.layer === 'Responsive'"
                              [class.pl-jq-chip-conflict]="chk.layer === 'FSM'"
                            >
                              {{ chk.layer }}
                            </span>
                          </td>
                          <td class="font-monospace pl-jq-node-id text-nowrap">{{ chk.target }}</td>
                          <td class="pl-ink-secondary">{{ chk.assertion }}</td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              }
            </div>
          </div>
        </div>
      </div>
    </section>
  `,
})
export class LiveYamlPlaygroundComponent implements OnDestroy {
  protected readonly presets = PLAYGROUND_PRESETS;
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly pgArrowPath = PLAYGROUND_FLOW_ARROW;
  protected readonly activePresetId = signal<PlaygroundPreset['id']>('composer-studio');
  protected readonly editorTab = signal<'ui' | 'openapi'>('ui');
  protected readonly outputTab = signal<'preview' | 'topology' | 'e2e'>('preview');

  protected readonly activePreset = computed<PlaygroundPreset>(
    () => PLAYGROUND_PRESETS.find((p) => p.id === this.activePresetId()) ?? PLAYGROUND_PRESETS[0]!,
  );

  protected readonly uiYamlDraft = signal<string>(this.activePreset().uiYaml);
  protected readonly openApiYamlDraft = signal<string>(this.activePreset().openApiYaml);
  protected readonly validation = signal<ValidationSnapshot>(
    runValidation(this.activePreset().uiYaml, this.activePreset().openApiYaml),
  );
  protected readonly lastValid = signal<ValidationSnapshot>(this.validation());

  protected readonly errorCount = computed(
    () => this.validation().diagnostics.filter((d) => d.severity === 'error').length,
  );
  protected readonly warningCount = computed(
    () => this.validation().diagnostics.filter((d) => d.severity === 'warning').length,
  );

  protected readonly topology = computed<ExtractedTopology>(() => {
    const doc = this.lastValid().openApi;
    return doc ? extractPortloomTopology(doc) : { slices: [], channels: [], triggers: [] };
  });

  protected readonly e2eChecks = computed<SynthesizedE2eCheck[]>(() => {
    const snap = this.lastValid();
    return snap.compiled && snap.openApi ? synthesizeE2eMatrix(snap.compiled, snap.openApi) : [];
  });

  private debounceTimer: ReturnType<typeof setTimeout> | undefined;

  ngOnDestroy(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
  }

  protected selectPreset(id: PlaygroundPreset['id']): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.activePresetId.set(id);
    const next = PLAYGROUND_PRESETS.find((p) => p.id === id) ?? PLAYGROUND_PRESETS[0]!;
    this.uiYamlDraft.set(next.uiYaml);
    this.openApiYamlDraft.set(next.openApiYaml);
    const snap = runValidation(next.uiYaml, next.openApiYaml);
    this.validation.set(snap);
    if (snap.valid) {
      this.lastValid.set(snap);
    }
  }

  protected resetYaml(): void {
    this.selectPreset(this.activePresetId());
  }

  protected onUiYamlInput(event: Event): void {
    const next = (event.target as HTMLTextAreaElement).value;
    this.uiYamlDraft.set(next);
    this.scheduleValidation();
  }

  protected onOpenApiYamlInput(event: Event): void {
    const next = (event.target as HTMLTextAreaElement).value;
    this.openApiYamlDraft.set(next);
    this.scheduleValidation();
  }

  private scheduleValidation(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      const snap = runValidation(this.uiYamlDraft(), this.openApiYamlDraft());
      this.validation.set(snap);
      if (snap.valid) {
        this.lastValid.set(snap);
      }
    }, 120);
  }
}
