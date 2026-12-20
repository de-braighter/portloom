import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import type { SiteSummaryData } from '../site-mock-seed.js';
import { activeSkinSignal, navigatePreservingSkin } from '../site-skin.js';
import {
  PlChalkBoxComponent,
  PlChalkFrameComponent,
} from './chalk-box.component.js';
import { chalkArrowheadPath, chalkLinePath } from './chalk-svg.js';

const HERO_TREE_CHALK_PATH = [
  chalkLinePath(250, 2, 250, 27, 601, 1.5, 1.8),
  chalkLinePath(115, 27, 385, 27, 619, 1.8, 2.2),
  chalkLinePath(115, 27, 115, 53, 641, 1.5, 1.4),
  chalkArrowheadPath(115, 55, 0, 1, 659, 9.5),
  chalkLinePath(385, 27, 385, 53, 677, 1.5, 1.4),
  chalkArrowheadPath(385, 55, 0, 1, 691, 9.5),
].join(' ');

@Component({
  selector: 'pl-site-hero',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  inputs: ['summary'],
  template: `
    @if (isBlueprint()) {
      <!-- Technical Blueprint Hero + Full-Width 3-Metric Strip (Exact Match to Blueprint Mockup) -->
      <section class="d-flex flex-column gap-5" data-pl-custom="site-hero">
        <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
          <!-- Left: Condensed Geometric Headline, Subtitle & Hatched Primary CTA -->
          <div class="col-12 col-lg-5">
            <h1 class="pl-bp-headline mb-3">
              Declare topology.<br />
              Write only the delta.
            </h1>

            <p class="pl-bp-lead mb-4">
              A declarative hexagonal flow, state-machine and UI engine built on OpenAPI 3.1 — by
              <a href="https://de-braighter.cloud" target="_blank" rel="noopener noreferrer" class="pl-site-cyan-link">
                de-braighter
              </a>.
            </p>

            <div class="d-flex flex-wrap align-items-center gap-3">
              <button
                type="button"
                class="btn btn-primary pl-bp-cta-btn"
                data-pl-nav="/playground"
                (click)="go('/playground')"
              >
                TRY THE PLAYGROUND
              </button>
              <button
                type="button"
                class="btn btn-outline-secondary pl-bp-cta-btn"
                data-pl-nav="/docs/quickstart"
                (click)="go('/docs/quickstart')"
              >
                READ THE DOCS
              </button>
            </div>
          </div>

          <!-- Right: Hand-Drawn Chalk Diagram Frame with 4 Sketched Crosshairs -->
          <div class="col-12 col-lg-7">
            <pl-chalk-frame [seed]="401">
              <div class="p-4 p-xl-5 pl-chalk-canvas">
                <div class="d-flex flex-column align-items-center">
                  <!-- Top Chalk Hatched Box: OpenAPI 3.1 + YAML -->
                  <pl-chalk-box variant="hatched" [seed]="103" class="pl-bp-top-node">
                    <div class="text-center py-3 px-4">
                      <span class="pl-chalk-title">OpenAPI 3.1 + YAML</span>
                    </div>
                  </pl-chalk-box>

                  <!-- Hand-Drawn Chalk Branching Connector SVG -->
                  <svg
                    viewBox="0 0 500 58"
                    class="pl-bp-tree-connector"
                    fill="none"
                    aria-hidden="true"
                  >
                    <g stroke-linecap="round" stroke-linejoin="round">
                      <path
                        [attr.d]="heroTreeChalkPath"
                        stroke="rgba(238, 245, 252, 0.16)"
                        stroke-width="4.2"
                      />
                      <path
                        [attr.d]="heroTreeChalkPath"
                        stroke="rgba(242, 247, 252, 0.54)"
                        stroke-width="1.75"
                      />
                      <path
                        [attr.d]="heroTreeChalkPath"
                        stroke="rgba(250, 253, 255, 0.9)"
                        stroke-width="1.4"
                        stroke-dasharray="7 1.8 11 2 4 1.6"
                      />
                    </g>
                  </svg>

                  <!-- Bottom Two Hand-Drawn Chalk Hatched Engine Boxes -->
                  <div class="row g-3 g-xl-4 w-100">
                    <div class="col-12 col-sm-6">
                      <pl-chalk-box variant="hatched" [seed]="211" class="h-100">
                        <div class="h-100 d-flex flex-column justify-content-between py-1 px-2">
                          <div class="text-center py-2 px-2 pl-chalk-head" data-pl-chalk-divider>
                            Backend engine
                          </div>
                          <div class="text-center py-2 px-2 pl-chalk-sub">
                            Rust · Go · Python · Node.js · Java
                          </div>
                        </div>
                      </pl-chalk-box>
                    </div>
                    <div class="col-12 col-sm-6">
                      <pl-chalk-box variant="hatched" [seed]="307" class="h-100">
                        <div class="h-100 d-flex flex-column justify-content-between py-1 px-2">
                          <div class="text-center py-2 px-2 pl-chalk-head" data-pl-chalk-divider>
                            UI engine
                          </div>
                          <div class="text-center py-2 px-2 pl-chalk-sub">
                            Web · Win32 · TUI · MCP
                          </div>
                        </div>
                      </pl-chalk-box>
                    </div>
                  </div>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>

        <!-- Full-Width Horizontal 3-Column Metric Band -->
        <div class="pl-bp-metric-band" role="region" aria-label="Portloom core metrics">
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">{{ summarySig()?.backendPrimitives ?? 4 }}</span>
            <span class="pl-bp-metric-label">BACKEND PRIMITIVES</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">{{ summarySig()?.uiPrimitives ?? 4 }}</span>
            <span class="pl-bp-metric-label">UI PRIMITIVES</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">35/35</span>
            <span class="pl-bp-metric-label">PROOF MATRIX</span>
          </div>
        </div>
      </section>
    } @else {
      <!-- Preserved Midnight-Glass Hero (?skin=midnight) -->
      <section class="pl-site-hero" data-pl-custom="site-hero">
        <div class="row g-4 align-items-center">
          <div class="col-12 col-lg-7">
            <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
              <span class="pl-jq-chip pl-jq-chip-cyan">v1.0 · OpenAPI 3.1</span>
              <span class="pl-jq-chip">JSON Schema Draft 2020-12</span>
              <span class="pl-jq-chip pl-jq-chip-green">Apache-2.0 · Dogfooded Live</span>
            </div>

            <h1 class="pl-site-display fw-bold mb-3">
              Declare topology.<br />
              <span class="pl-site-gradient-text">Write only the delta.</span>
            </h1>

            <p class="lead mb-4 pl-ink-secondary" style="max-width: 56rem">
              One OpenAPI 3.1 contract · 4 core backend primitives · 4 core UI primitives · Zero generated controller/repository boilerplate.
              Verified across a <strong>35 / 35 polyglot cross-matrix</strong>: Java 21, Go 1.26, Rust, Python 3.13+ &amp; Node.js backends paired with Angular 19, React 19, Vue 3, Native Win32 (<code class="pl-site-inline-code">HWND</code>), Terminal TUI, and a Headless MCP AI-Agent.
            </p>

            <div class="d-flex flex-wrap align-items-center gap-2 mb-4">
              <button
                type="button"
                class="btn btn-primary px-4 py-2"
                data-pl-nav="/playground"
                (click)="go('/playground')"
              >
                Try Live Playground →
              </button>
              <button
                type="button"
                class="btn btn-outline-primary px-4 py-2"
                data-pl-nav="/manifesto"
                (click)="go('/manifesto')"
              >
                Read the Manifesto
              </button>
              <button
                type="button"
                class="btn btn-outline-secondary px-4 py-2"
                data-pl-nav="/docs/quickstart"
                (click)="go('/docs/quickstart')"
              >
                5-Min Quickstart
              </button>
              <a
                href="https://github.com/de-braighter/portloom"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-outline-secondary px-3 py-2"
              >
                GitHub ↗
              </a>
            </div>

            <div class="small pl-ink-muted">
              An open architecture project by
              <a
                href="https://de-braighter.cloud"
                target="_blank"
                rel="noopener noreferrer"
                class="fw-semibold pl-site-cyan-link text-decoration-none"
              >
                de-braighter
              </a>
              (<code class="pl-site-inline-code">de-braighter.cloud</code>)
            </div>
          </div>

          <div class="col-12 col-lg-5">
            <div class="pl-jq-glow-card p-4">
              <div class="d-flex align-items-center justify-content-between mb-3">
                <div class="d-flex align-items-center gap-2">
                  <span class="pl-jq-orb" aria-hidden="true"></span>
                  <span class="small font-monospace fw-semibold pl-ink-accent">
                    contract → runtime graph
                  </span>
                </div>
                <span class="pl-jq-chip pl-jq-chip-green">zero boilerplate</span>
              </div>

              <div class="pl-jq-code-box p-3 mb-3 font-monospace small">
                <div class="pl-ink-muted"># One contract of record</div>
                <div><span class="pl-ink-accent">openapi.yaml</span> (x-portloom v1.0)</div>
                <div><span>ui.portloom.yaml</span> (4 UI primitives)</div>
                <div><span>e2e.portloom.yaml</span> (Witnesses)</div>
              </div>

              <div class="text-center font-monospace small my-2 pl-ink-accent">
                ▼ validated &amp; desugared ▼
              </div>

              <div class="row g-2 text-center mb-3">
                <div class="col-6">
                  <div class="pl-jq-subcard p-2">
                    <div class="fs-4 fw-bold pl-ink-accent">{{ summarySig()?.backendPrimitives ?? 4 }}</div>
                    <div class="small pl-ink-muted">Backend primitives</div>
                  </div>
                </div>
                <div class="col-6">
                  <div class="pl-jq-subcard p-2">
                    <div class="fs-4 fw-bold">{{ summarySig()?.uiPrimitives ?? 4 }}</div>
                    <div class="small pl-ink-muted">UI primitives</div>
                  </div>
                </div>
                <div class="col-6">
                  <div class="pl-jq-subcard p-2">
                    <div class="fs-4 fw-bold">{{ summarySig()?.e2eChecks ?? 21 }}</div>
                    <div class="small pl-ink-muted">Black-box E2E tests</div>
                  </div>
                </div>
                <div class="col-6">
                  <div class="pl-jq-subcard p-2">
                    <div class="fs-4 fw-bold">{{ summarySig()?.schemasCount ?? 4 }}</div>
                    <div class="small pl-ink-muted">JSON Schemas</div>
                  </div>
                </div>
              </div>

              <div class="d-flex flex-wrap gap-2 justify-content-center">
                <span class="pl-jq-chip pl-jq-chip-cyan">rust</span>
                <span class="pl-jq-chip pl-jq-chip-cyan">go 1.26</span>
                <span class="pl-jq-chip pl-jq-chip-cyan">java 21</span>
                <span class="pl-jq-chip pl-jq-chip-cyan">python 3.13+</span>
                <span class="pl-jq-chip pl-jq-chip-cyan">node.js 24</span>
                <span class="pl-jq-chip">angular · react · vue</span>
                <span class="pl-jq-chip pl-jq-chip-green">win32 · tui · mcp</span>
              </div>
            </div>
          </div>
        </div>
      </section>
    }
  `,
})
export class SiteHeroComponent {
  protected readonly summarySig = signal<SiteSummaryData | undefined>(undefined);
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly heroTreeChalkPath = HERO_TREE_CHALK_PATH;
  set summary(v: SiteSummaryData | undefined) { this.summarySig.set(v); }
  private readonly router = inject(Router);

  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}
