import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import type { SiteSummaryData } from '../site-mock-seed.js';
import { activeSkinSignal, navigatePreservingSkin } from '../site-skin.js';
import {
  PlChalkBoxComponent,
  PlChalkFrameComponent,
} from './chalk-box.component.js';
import { chalkArrowheadPath, chalkLinePath } from './chalk-svg.js';

const RUNTIMES_HFLOW_CHALK_PATH = [
  chalkLinePath(2, 84, 22, 84, 709, 1.3, 1.4),
  chalkLinePath(22, 24, 22, 144, 727, 1.6, 2.0),
  chalkLinePath(22, 24, 51, 24, 743, 1.3, 1.2),
  chalkArrowheadPath(53, 24, 1, 0, 761, 8.8),
  chalkLinePath(22, 84, 51, 84, 773, 1.3, 1.2),
  chalkArrowheadPath(53, 84, 1, 0, 797, 8.8),
  chalkLinePath(22, 144, 51, 144, 811, 1.3, 1.2),
  chalkArrowheadPath(53, 144, 1, 0, 829, 8.8),
].join(' ');

@Component({
  selector: 'pl-architecture-comparison',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  inputs: ['summary'],
  template: `
    @if (isBlueprint()) {
      <!-- Technical Blueprint Section 2: "One contract. Many runtimes." + Compression & Olympic Relay Strip -->
      <section
        class="d-flex flex-column gap-4"
        data-pl-custom="architecture-comparison"
        aria-label="One contract, many runtimes and architecture compression"
      >
        <div class="row g-4 g-xl-5 align-items-center">
          <!-- Left: Headline, Explanation & Underlined Uppercase Action Links -->
          <div class="col-12 col-lg-4">
            <h2 class="pl-bp-h2 mb-3">One contract. Many runtimes.</h2>
            <p class="pl-bp-body mb-3">
              Use a single OpenAPI 3.1 contract to drive the backend, the UI, and black-box verification with a consistent hexagonal architecture — compressing
              <strong>~{{ summarySig()?.traditionalLoc ?? 4500 }} LOC ({{ summarySig()?.traditionalFiles ?? 38 }} files)</strong>
              into single-slice YAML + {{ summarySig()?.pureFunctions ?? 3 }} pure delta hooks.
            </p>
            <div class="d-flex flex-wrap gap-4 mt-4">
              <button
                type="button"
                class="btn btn-link p-0 pl-bp-underlined-cta"
                data-pl-nav="/docs/stacks"
                (click)="go('/docs/stacks')"
              >
                EXPLORE THE ARCHITECTURE ↗
              </button>
              <button
                type="button"
                class="btn btn-link p-0 pl-bp-underlined-cta"
                data-pl-nav="/manifesto"
                (click)="go('/manifesto')"
              >
                READ THE MANIFESTO ↗
              </button>
            </div>
          </div>

          <!-- Right: Hand-Drawn Chalk Frame with Horizontal 1-to-3 Chalk Schematic -->
          <div class="col-12 col-lg-8">
            <pl-chalk-frame [seed]="853">
              <div class="p-4 pl-chalk-canvas">
                <div class="pl-bp-hflow">
                  <!-- Left Chalk Source Node -->
                  <pl-chalk-box variant="hatched" [seed]="877" class="pl-bp-hflow-source">
                    <div class="py-3 px-2 text-center">
                      <div class="pl-chalk-head">OpenAPI 3.1</div>
                      <div class="pl-chalk-head">+ YAML</div>
                    </div>
                  </pl-chalk-box>

                  <!-- 3 Hand-Drawn Chalk Branching Arrows SVG (Desktop) -->
                  <svg
                    viewBox="0 0 56 168"
                    class="pl-bp-hflow-arrows d-none d-md-block"
                    fill="none"
                    aria-hidden="true"
                  >
                    <g stroke-linecap="round" stroke-linejoin="round">
                      <path
                        [attr.d]="runtimesHflowChalkPath"
                        stroke="rgba(238, 245, 252, 0.16)"
                        stroke-width="4"
                      />
                      <path
                        [attr.d]="runtimesHflowChalkPath"
                        stroke="rgba(242, 247, 252, 0.54)"
                        stroke-width="1.7"
                      />
                      <path
                        [attr.d]="runtimesHflowChalkPath"
                        stroke="rgba(250, 253, 255, 0.9)"
                        stroke-width="1.35"
                        stroke-dasharray="6 1.7 10 2 4 1.5"
                      />
                    </g>
                  </svg>

                  <!-- Right 3 Target Rows (Hand-Drawn Chalk Hatched Label + Chalk Single Box) -->
                  <div class="pl-bp-hflow-rows">
                    <div class="pl-bp-hflow-row">
                      <pl-chalk-box variant="hatched" [seed]="907" class="h-100">
                        <div class="h-100 d-flex align-items-center py-2 px-3 pl-chalk-label">
                          Backend runtimes
                        </div>
                      </pl-chalk-box>
                      <pl-chalk-box variant="single" [seed]="929" [joinLeft]="true" class="h-100">
                        <div class="h-100 d-flex align-items-center py-2 px-3 pl-chalk-sub">
                          Rust · Go · Python · Node.js · Java
                        </div>
                      </pl-chalk-box>
                    </div>

                    <div class="pl-bp-hflow-row">
                      <pl-chalk-box variant="hatched" [seed]="947" class="h-100">
                        <div class="h-100 d-flex align-items-center py-2 px-3 pl-chalk-label">
                          UI runtimes
                        </div>
                      </pl-chalk-box>
                      <pl-chalk-box variant="single" [seed]="967" [joinLeft]="true" class="h-100">
                        <div class="h-100 d-flex align-items-center py-2 px-3 pl-chalk-sub">
                          Web (Angular · React · Vue) · Win32 · TUI · MCP
                        </div>
                      </pl-chalk-box>
                    </div>

                    <div class="pl-bp-hflow-row">
                      <pl-chalk-box variant="hatched" [seed]="983" class="h-100">
                        <div class="h-100 d-flex align-items-center py-2 px-3 pl-chalk-label">
                          Execution model
                        </div>
                      </pl-chalk-box>
                      <pl-chalk-box variant="single" [seed]="997" [joinLeft]="true" class="h-100">
                        <div class="h-100 d-flex align-items-center py-2 px-3 pl-chalk-sub">
                          Hexagonal · Flow · State machine · 5-DB Relay
                        </div>
                      </pl-chalk-box>
                    </div>
                  </div>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>
      </section>
    } @else {
      <!-- Preserved Midnight-Glass Comparison & Matrix (?skin=midnight) -->
      <section class="d-flex flex-column gap-4" data-pl-custom="architecture-comparison" aria-label="Architecture compression comparison">
        <div class="d-flex flex-wrap align-items-end justify-content-between gap-2">
          <div>
            <span class="pl-jq-chip mb-2">Compression Proof</span>
            <h2 class="h3 fw-bold mb-1">Same domain invariants. 30× less entropy.</h2>
            <p class="mb-0 pl-ink-muted">
              Compare an order lifecycle with approval decisions, transactional outbox, SLA timers, UI workbench, and E2E tests.
            </p>
          </div>
        </div>

        <div class="row g-4">
          <div class="col-12 col-lg-6">
            <div class="card h-100 p-4 pl-site-compare-old">
              <div class="d-flex align-items-center justify-content-between gap-2 mb-3">
                <span class="fw-semibold" style="color: #fdba74">Traditional / AI-Boilerplate</span>
                <span class="pl-jq-chip pl-jq-chip-conflict">high drift risk</span>
              </div>
              <div class="display-6 fw-bold mb-1">
                ~{{ summarySig()?.traditionalLoc ?? 4500 }} <span class="fs-5 fw-normal pl-ink-muted">LOC</span>
              </div>
              <div class="small mb-3 pl-ink-secondary">
                across ~{{ summarySig()?.traditionalFiles ?? 38 }} layered files (controllers, DTOs, mappers, services, DAOs, workers, forms, E2E scripts)
              </div>
              <div class="pl-site-meter mb-3" role="img" aria-label="Traditional footprint bar at 100 percent">
                <div class="pl-site-meter-fill-old" style="width: 100%"></div>
              </div>
              <ul class="small mb-0 ps-3 d-flex flex-column gap-1 pl-ink-secondary">
                <li>Same rule duplicated across backend, UI buttons, and tests</li>
                <li>Context-window bloat invites hallucinated wiring</li>
                <li>Runtime rewrite costs months when changing language or stack</li>
              </ul>
            </div>
          </div>

          <div class="col-12 col-lg-6">
            <div class="pl-jq-glow-card h-100 p-4">
              <div class="d-flex align-items-center justify-content-between gap-2 mb-3">
                <span class="fw-semibold pl-ink-accent">Portloom v1.0</span>
                <span class="pl-jq-chip pl-jq-chip-green">schema-verified</span>
              </div>
              <div class="display-6 fw-bold mb-1">
                single-slice <span class="fs-5 fw-normal pl-ink-muted">YAML</span>
                <span class="fs-5 fw-semibold" style="color: #6ee7b7">+ {{ summarySig()?.pureFunctions ?? 3 }} pure fns</span>
              </div>
              <div class="small mb-3 pl-ink-secondary">
                Draft 2020-12 validated contract + pure guard, decider, and converter hooks (zero generated controller/repository boilerplate)
              </div>
              <div class="pl-site-meter mb-3" role="img" aria-label="Portloom footprint bar at 7 percent">
                <div class="pl-site-meter-fill-new" style="width: 7%"></div>
              </div>
              <ul class="small mb-0 ps-3 d-flex flex-column gap-1 pl-ink-secondary">
                <li>Zero expression languages inside YAML — deltas stay compiler-checked</li>
                <li>Runtime derives <code class="pl-site-inline-code">_allowedFlows</code> &amp; <code class="pl-site-inline-code">_blockedFlows</code> automatically</li>
                <li>Layer-0 security, FSM paths, and WCAG 1.4.3 (4.5:1) contrast audits synthesized from contract</li>
              </ul>
            </div>
          </div>
        </div>

        <div class="card p-4 pl-site-polyglot-card">
          <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
            <div>
              <div class="small text-uppercase fw-semibold mb-1 pl-ink-accent" style="letter-spacing: 0.08em">
                5 × 7 Polyglot Cross-Matrix &amp; Olympic Relay
              </div>
              <h3 class="h5 fw-bold mb-1">
                Unchanged YAML contracts. 5 Backend Languages × 7 Client Substrates. 35 / 35 combinations passing.
              </h3>
              <p class="small mb-0 pl-ink-secondary">
                Every backend passes the same 21 black-box tests in <code class="pl-site-inline-code">orders.e2e.portloom.yaml</code>; in the Olympic Relay, all 5 backend processes run concurrently against one shared H2 database (<code class="pl-site-inline-code">PgServer</code> + JDBC).
              </p>
            </div>
            <span class="pl-jq-chip pl-jq-chip-green">35 / 35 matrix green</span>
          </div>

          <div class="row g-3">
            <div class="col-12 col-lg-5">
              <div class="small text-uppercase fw-semibold mb-2 pl-ink-muted" style="letter-spacing: 0.06em">
                5 Backends · orders.openapi.yaml
              </div>
              <div class="d-flex flex-column gap-2">
                <div class="pl-jq-subcard p-2 px-3">
                  <div class="d-flex align-items-center justify-content-between gap-2">
                    <span class="fw-semibold">Rust (axum + tokio)</span>
                    <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                  </div>
                  <div class="small font-monospace pl-ink-muted">Zero-GC native binary · Postgres wire · Outbox</div>
                </div>
                <div class="pl-jq-subcard p-2 px-3">
                  <div class="d-flex align-items-center justify-content-between gap-2">
                    <span class="fw-semibold">Go 1.26 Native</span>
                    <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                  </div>
                  <div class="small font-monospace pl-ink-muted">net/http · database/sql · Zero heavy framework</div>
                </div>
                <div class="pl-jq-subcard p-2 px-3">
                  <div class="d-flex align-items-center justify-content-between gap-2">
                    <span class="fw-semibold">Python 3.13+</span>
                    <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                  </div>
                  <div class="small font-monospace pl-ink-muted">Pure dataclass hooks · AI/Data ecosystem ready</div>
                </div>
                <div class="pl-jq-subcard p-2 px-3">
                  <div class="d-flex align-items-center justify-content-between gap-2">
                    <span class="fw-semibold">Node.js 24 / TypeScript</span>
                    <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                  </div>
                  <div class="small font-monospace pl-ink-muted">Web-Standard Fetch runtime · pg + node:sqlite</div>
                </div>
                <div class="pl-jq-subcard p-2 px-3">
                  <div class="d-flex align-items-center justify-content-between gap-2">
                    <span class="fw-semibold">Java 21 / Spring Boot 3</span>
                    <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                  </div>
                  <div class="small font-monospace pl-ink-muted">Virtual Threads · JdbcClient · Enterprise Starter</div>
                </div>
              </div>
            </div>

            <div class="col-12 col-lg-7">
              <div class="small text-uppercase fw-semibold mb-2 pl-ink-muted" style="letter-spacing: 0.06em">
                6 UI &amp; Agent Clients (+ Direct HTTP) · orders.ui.portloom.yaml
              </div>
              <div class="row g-2">
                <div class="col-12 col-md-6">
                  <div class="pl-jq-subcard p-3 h-100">
                    <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                      <span class="fw-semibold">Angular 19</span>
                      <span class="pl-jq-chip pl-jq-chip-cyan">web</span>
                    </div>
                    <div class="small pl-ink-secondary">Signals + <code class="pl-site-inline-code">WIDGET_KIT</code> + WCAG 4.5:1</div>
                  </div>
                </div>
                <div class="col-12 col-md-6">
                  <div class="pl-jq-subcard p-3 h-100">
                    <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                      <span class="fw-semibold">React 19</span>
                      <span class="pl-jq-chip pl-jq-chip-cyan">web</span>
                    </div>
                    <div class="small pl-ink-secondary">Hooks + <code class="pl-site-inline-code">WidgetKit</code> + WCAG 4.5:1</div>
                  </div>
                </div>
                <div class="col-12 col-md-6">
                  <div class="pl-jq-subcard p-3 h-100">
                    <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                      <span class="fw-semibold">Vue 3</span>
                      <span class="pl-jq-chip pl-jq-chip-cyan">web</span>
                    </div>
                    <div class="small pl-ink-secondary">Composition API + <code class="pl-site-inline-code">WidgetKit</code> + WCAG 4.5:1</div>
                  </div>
                </div>
                <div class="col-12 col-md-6">
                  <div class="pl-jq-glow-card p-3 h-100">
                    <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                      <span class="fw-semibold">Win32 HWND</span>
                      <span class="pl-jq-chip pl-jq-chip-green">native</span>
                    </div>
                    <div class="small pl-ink-secondary">10.8 MB <code class="pl-site-inline-code">.exe</code> · 0 WebView / 0 HTML</div>
                  </div>
                </div>
                <div class="col-12 col-md-6">
                  <div class="pl-jq-glow-card p-3 h-100">
                    <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                      <span class="fw-semibold">Terminal TUI</span>
                      <span class="pl-jq-chip pl-jq-chip-green">ansi / ssh</span>
                    </div>
                    <div class="small pl-ink-secondary">Truecolor 120×40 <code class="pl-site-inline-code">ScreenBuffer</code> over SSH</div>
                  </div>
                </div>
                <div class="col-12 col-md-6">
                  <div class="pl-jq-glow-card p-3 h-100">
                    <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                      <span class="fw-semibold">Headless MCP Agent</span>
                      <span class="pl-jq-chip pl-jq-chip-green">json-rpc</span>
                    </div>
                    <div class="small pl-ink-secondary">Stdio MCP tools exposing <code class="pl-site-inline-code">_allowedFlows</code></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    }
  `,
})
export class ArchitectureComparisonComponent {
  protected readonly summarySig = signal<SiteSummaryData | undefined>(undefined);
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly runtimesHflowChalkPath = RUNTIMES_HFLOW_CHALK_PATH;
  private readonly router = inject(Router);
  set summary(v: SiteSummaryData | undefined) { this.summarySig.set(v); }

  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}
