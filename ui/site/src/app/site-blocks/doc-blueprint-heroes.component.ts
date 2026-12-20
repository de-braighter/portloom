import { Component, computed, inject } from '@angular/core';
import { Router } from '@angular/router';
import { activeSkinSignal, navigatePreservingSkin } from '../site-skin.js';
import {
  PlChalkBoxComponent,
  PlChalkFrameComponent,
} from './chalk-box.component.js';
import { chalkArrowheadPath, chalkLinePath } from './chalk-svg.js';

const TREE_TWO_WAY_CHALK_PATH = [
  chalkLinePath(250, 2, 250, 26, 2101, 1.4, 1.6),
  chalkLinePath(115, 26, 385, 26, 2113, 1.7, 2.0),
  chalkLinePath(115, 26, 115, 51, 2129, 1.4, 1.3),
  chalkArrowheadPath(115, 53, 0, 1, 2141, 9.0),
  chalkLinePath(385, 26, 385, 51, 2153, 1.4, 1.3),
  chalkArrowheadPath(385, 53, 0, 1, 2161, 9.0),
].join(' ');

const TREE_THREE_WAY_CHALK_PATH = [
  chalkLinePath(250, 2, 250, 26, 2203, 1.4, 1.6),
  chalkLinePath(84, 26, 416, 26, 2213, 1.7, 2.0),
  chalkLinePath(84, 26, 84, 51, 2221, 1.3, 1.3),
  chalkArrowheadPath(84, 53, 0, 1, 2237, 8.8),
  chalkLinePath(250, 26, 250, 51, 2243, 1.3, 1.3),
  chalkArrowheadPath(250, 53, 0, 1, 2251, 8.8),
  chalkLinePath(416, 26, 416, 51, 2267, 1.3, 1.3),
  chalkArrowheadPath(416, 53, 0, 1, 2273, 8.8),
].join(' ');

const H_ARROW_SHORT_PATH = [
  chalkLinePath(2, 22, 36, 22, 2309, 1.2, 1.1),
  chalkArrowheadPath(38, 22, 1, 0, 2333, 8.2),
].join(' ');

/**
 * 1. `/docs/quickstart` Hero — 4-Step Contract Pipeline Chalk Diagram
 */
@Component({
  selector: 'pl-quickstart-hero',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  template: `
    @if (isBlueprint()) {
      <section class="d-flex flex-column gap-5 mb-4" data-pl-custom="quickstart-hero">
        <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
          <div class="col-12 col-lg-5">
            <div class="pl-bp-doc-kicker mb-2">01 · TUTORIAL &amp; IDE SETUP</div>
            <h1 class="pl-bp-headline mb-3">5-Minute Quickstart.</h1>
            <p class="pl-bp-lead mb-4">
              From an empty directory to OpenAPI 3.1 + x-portloom, pure delta hooks, a live UI, and synthesized black-box E2E verification.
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
                data-pl-nav="/docs/reference"
                (click)="go('/docs/reference')"
              >
                SCHEMA REFERENCE
              </button>
            </div>
          </div>

          <div class="col-12 col-lg-7">
            <pl-chalk-frame [seed]="2003">
              <div class="p-4 pl-chalk-canvas">
                <div class="row g-3 align-items-stretch">
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="single" [seed]="2017" class="h-100">
                      <div class="p-2 px-3">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>1. IDE Schemas</div>
                        <div class="pl-chalk-sub">Connect 4 canonical Draft 2020-12 URLs + llms-full.txt</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="hatched" [seed]="2029" class="h-100">
                      <div class="p-2 px-3">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>2. openapi.yaml</div>
                        <div class="pl-chalk-sub">Declare x-portloom flows, FSM, bindings &amp; HookIds</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="hatched" [seed]="2039" class="h-100">
                      <div class="p-2 px-3">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>3. ui.portloom.yaml</div>
                        <div class="pl-chalk-sub">Compose FieldHints, Pages, 4 Block kinds &amp; Reactions</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="single" [seed]="2053" class="h-100">
                      <div class="p-2 px-3">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>4. e2e.portloom.yaml</div>
                        <div class="pl-chalk-sub">Run Layer-0, FSM, Witness &amp; WCAG 4.5:1 checks</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>

        <div class="pl-bp-metric-band" role="region" aria-label="Quickstart metrics">
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">5 MIN</span>
            <span class="pl-bp-metric-label">EMPTY DIR TO E2E</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">4</span>
            <span class="pl-bp-metric-label">CANONICAL SCHEMAS</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">1 URL</span>
            <span class="pl-bp-metric-label">LLMS-FULL.TXT READY</span>
          </div>
        </div>
      </section>
    } @else {
      <section class="pl-site-doc-hero mb-4" data-pl-custom="quickstart-hero">
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
          <span class="pl-jq-chip pl-jq-chip-cyan">01 · Tutorial</span>
          <span class="pl-jq-chip">portloom v1.0</span>
        </div>
        <h1 class="display-6 fw-bold mb-3 pl-site-hero-title">5-Minute Quickstart</h1>
        <p class="lead mb-0 pl-ink-secondary">
          From an empty directory to OpenAPI 3.1 + x-portloom, pure delta hooks, a live UI, and synthesized E2E verification.
        </p>
      </section>
    }
  `,
})
export class QuickstartHeroComponent {
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  private readonly router = inject(Router);
  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}

/**
 * 2. `/docs/primitives` Hero — 5-Step Flow Pipeline & 4+4+4 Core Chalk Diagram
 */
@Component({
  selector: 'pl-primitives-hero',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  template: `
    @if (isBlueprint()) {
      <section class="d-flex flex-column gap-5 mb-4" data-pl-custom="primitives-hero">
        <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
          <div class="col-12 col-lg-5">
            <div class="pl-bp-doc-kicker mb-2">02 · CORE COMPILER MODEL</div>
            <h1 class="pl-bp-headline mb-3">The 4+4+Witness Architecture.</h1>
            <p class="pl-bp-lead mb-4">
              Four backend primitives, four UI primitives, four witness-based E2E primitives, deterministic macro desugaring, and a strict boundary between YAML and code.
            </p>
            <div class="d-flex flex-wrap align-items-center gap-3">
              <button
                type="button"
                class="btn btn-primary pl-bp-cta-btn"
                data-pl-nav="/docs/stacks"
                (click)="go('/docs/stacks')"
              >
                POLYGLOT RUNTIMES
              </button>
              <button
                type="button"
                class="btn btn-outline-secondary pl-bp-cta-btn"
                data-pl-nav="/playground"
                (click)="go('/playground')"
              >
                TRY THE PLAYGROUND
              </button>
            </div>
          </div>

          <div class="col-12 col-lg-7">
            <pl-chalk-frame [seed]="2207">
              <div class="p-4 pl-chalk-canvas d-flex flex-column align-items-center">
                <pl-chalk-box variant="hatched" [seed]="2219" class="w-100" style="max-width: 440px">
                  <div class="py-2 px-3 text-center">
                    <div class="pl-chalk-head">Flow: when → load → decide → commit → emit</div>
                  </div>
                </pl-chalk-box>

                <svg viewBox="0 0 500 56" class="pl-bp-tree-connector d-none d-sm-block" fill="none" aria-hidden="true">
                  <g stroke-linecap="round" stroke-linejoin="round">
                    <path [attr.d]="treeThreePath" stroke="rgba(238,245,252,0.16)" stroke-width="4" />
                    <path [attr.d]="treeThreePath" stroke="rgba(242,247,252,0.54)" stroke-width="1.7" />
                    <path [attr.d]="treeThreePath" stroke="rgba(250,253,255,0.9)" stroke-width="1.35" stroke-dasharray="6 1.7 10 2 4 1.5" />
                  </g>
                </svg>

                <div class="row g-2 g-xl-3 w-100 mt-2 mt-sm-0">
                  <div class="col-12 col-sm-4">
                    <pl-chalk-box variant="hatched" [seed]="2239" class="h-100">
                      <div class="p-2 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>Backend (4)</div>
                        <div class="pl-chalk-sub">Projection · Binding · Flow · Triggers</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                  <div class="col-12 col-sm-4">
                    <pl-chalk-box variant="hatched" [seed]="2269" class="h-100">
                      <div class="p-2 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>UI (4)</div>
                        <div class="pl-chalk-sub">FieldHint · Page · Block · Reaction</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                  <div class="col-12 col-sm-4">
                    <pl-chalk-box variant="single" [seed]="2287" class="h-100">
                      <div class="p-2 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>Witness (4)</div>
                        <div class="pl-chalk-sub">Actors · Fixtures · Witnesses · Journeys</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>

        <div class="pl-bp-metric-band" role="region" aria-label="Primitives metrics">
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">4</span>
            <span class="pl-bp-metric-label">BACKEND PRIMITIVES</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">4</span>
            <span class="pl-bp-metric-label">UI PRIMITIVES</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">4</span>
            <span class="pl-bp-metric-label">WITNESS PRIMITIVES</span>
          </div>
        </div>
      </section>
    } @else {
      <section class="pl-site-doc-hero mb-4" data-pl-custom="primitives-hero">
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
          <span class="pl-jq-chip pl-jq-chip-cyan">02 · Core Model</span>
          <span class="pl-jq-chip">portloom v1.0</span>
        </div>
        <h1 class="display-6 fw-bold mb-3 pl-site-hero-title">The 4+4+Witness Architecture</h1>
        <p class="lead mb-0 pl-ink-secondary">
          Four backend primitives, four UI primitives, four witness-based E2E primitives, deterministic macro desugaring, and a strict boundary between YAML and code.
        </p>
      </section>
    }
  `,
})
export class PrimitivesHeroComponent {
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly treeThreePath = TREE_THREE_WAY_CHALK_PATH;
  private readonly router = inject(Router);
  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}

/**
 * 3. `/docs/stacks` Hero — 5 × 7 Cross-Matrix & Shared-DB Olympic Relay Chalk Diagram
 */
@Component({
  selector: 'pl-stacks-hero',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  template: `
    @if (isBlueprint()) {
      <section class="d-flex flex-column gap-5 mb-4" data-pl-custom="stacks-hero">
        <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
          <div class="col-12 col-lg-5">
            <div class="pl-bp-doc-kicker mb-2">03 · POLYGLOT RUNTIMES &amp; SKINNING</div>
            <h1 class="pl-bp-headline mb-3">Polyglot Runtimes &amp; UI Skinning.</h1>
            <p class="pl-bp-lead mb-4">
              5 backend languages × 7 client substrates (35/35 PASS) and a live 5-backend Shared-DB Olympic Relay — driven by unchanged YAML contracts.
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
                data-pl-nav="/docs/reference"
                (click)="go('/docs/reference')"
              >
                NORMATIVE SCHEMAS
              </button>
            </div>
          </div>

          <div class="col-12 col-lg-7">
            <pl-chalk-frame [seed]="2311">
              <div class="p-4 pl-chalk-canvas">
                <div class="pl-bp-stacks-diagram">
                  <pl-chalk-box variant="hatched" [seed]="2339" class="h-100">
                    <div class="p-2 px-3 h-100 d-flex flex-column justify-content-between">
                      <div class="pb-1 mb-2 text-center pl-chalk-head" data-pl-chalk-divider>5 Backends</div>
                      <div class="pl-chalk-sub text-center">
                        Rust (axum)<br />
                        Go 1.26<br />
                        Python 3.13+<br />
                        Node.js 24<br />
                        Java 21
                      </div>
                    </div>
                  </pl-chalk-box>

                  <svg viewBox="0 0 42 44" class="d-none d-sm-block mx-auto" width="42" height="44" fill="none" aria-hidden="true">
                    <path [attr.d]="hArrowPath" stroke="rgba(250,253,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="5 1.5 8 1.8" />
                  </svg>

                  <pl-chalk-box variant="single" [seed]="2357">
                    <div class="p-2 text-center">
                      <div class="pb-1 mb-1 pl-chalk-label" data-pl-chalk-divider>Wire &amp; Relay</div>
                      <div class="pl-chalk-sub">RFC 9457 · ETag · Shared H2 PgServer</div>
                    </div>
                  </pl-chalk-box>

                  <svg viewBox="0 0 42 44" class="d-none d-sm-block mx-auto" width="42" height="44" fill="none" aria-hidden="true">
                    <path [attr.d]="hArrowPath" stroke="rgba(250,253,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="5 1.5 8 1.8" />
                  </svg>

                  <pl-chalk-box variant="hatched" [seed]="2381" class="h-100">
                    <div class="p-2 px-3 h-100 d-flex flex-column justify-content-between">
                      <div class="pb-1 mb-2 text-center pl-chalk-head" data-pl-chalk-divider>7 Substrates</div>
                      <div class="pl-chalk-sub text-center">
                        Angular · React · Vue<br />
                        Win32 HWND<br />
                        Terminal TUI<br />
                        Headless MCP · HTTP
                      </div>
                    </div>
                  </pl-chalk-box>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>

        <div class="pl-bp-metric-band" role="region" aria-label="Polyglot matrix metrics">
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">5</span>
            <span class="pl-bp-metric-label">BACKEND LANGUAGES</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">7</span>
            <span class="pl-bp-metric-label">CLIENT SUBSTRATES</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">35/35</span>
            <span class="pl-bp-metric-label">CROSS-MATRIX PASS</span>
          </div>
        </div>
      </section>
    } @else {
      <section class="pl-site-doc-hero mb-4" data-pl-custom="stacks-hero">
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
          <span class="pl-jq-chip pl-jq-chip-cyan">03 · Polyglot Matrix</span>
          <span class="pl-jq-chip pl-jq-chip-green">35 / 35 PASS</span>
        </div>
        <h1 class="display-6 fw-bold mb-3 pl-site-hero-title">Polyglot Runtimes &amp; UI Skinning</h1>
        <p class="lead mb-0 pl-ink-secondary">
          Java 21, Go 1.26, Rust, Python 3.13+ &amp; Node.js 24 backends paired with Angular 19, React 19, Vue 3, Win32 HWND, Terminal TUI, and Headless MCP AI-Agent.
        </p>
      </section>
    }
  `,
})
export class StacksHeroComponent {
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly hArrowPath = H_ARROW_SHORT_PATH;
  private readonly router = inject(Router);
  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}

/**
 * 4. `/docs/reference` Hero — 4 Normative Draft 2020-12 Schemas & AI Bundles Chalk Diagram
 */
@Component({
  selector: 'pl-reference-hero',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  template: `
    @if (isBlueprint()) {
      <section class="d-flex flex-column gap-5 mb-4" data-pl-custom="reference-hero">
        <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
          <div class="col-12 col-lg-5">
            <div class="pl-bp-doc-kicker mb-2">04 · NORMATIVE DRAFT 2020-12 SCHEMAS</div>
            <h1 class="pl-bp-headline mb-3">Normative Schema Reference.</h1>
            <p class="pl-bp-lead mb-4">
              Every $def, property, type, constraint, and canonical URL generated directly from schemas/v1/*.schema.json before every build — zero hand-maintained drift.
            </p>
            <div class="d-flex flex-wrap align-items-center gap-3">
              <a
                href="/llms-full.txt"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-primary pl-bp-cta-btn"
              >
                OPEN LLMS-FULL.TXT ↗
              </a>
              <button
                type="button"
                class="btn btn-outline-secondary pl-bp-cta-btn"
                data-pl-nav="/docs/quickstart"
                (click)="go('/docs/quickstart')"
              >
                5-MIN QUICKSTART
              </button>
            </div>
          </div>

          <div class="col-12 col-lg-7">
            <pl-chalk-frame [seed]="2411">
              <div class="p-4 pl-chalk-canvas d-flex flex-column align-items-center">
                <pl-chalk-box variant="hatched" [seed]="2423" class="pl-bp-top-node">
                  <div class="py-2 px-4 text-center">
                    <span class="pl-chalk-title">schemas/v1/*.schema.json</span>
                  </div>
                </pl-chalk-box>

                <svg viewBox="0 0 500 56" class="pl-bp-tree-connector" fill="none" aria-hidden="true">
                  <g stroke-linecap="round" stroke-linejoin="round">
                    <path [attr.d]="treeTwoPath" stroke="rgba(238,245,252,0.16)" stroke-width="4" />
                    <path [attr.d]="treeTwoPath" stroke="rgba(242,247,252,0.54)" stroke-width="1.7" />
                    <path [attr.d]="treeTwoPath" stroke="rgba(250,253,255,0.9)" stroke-width="1.35" stroke-dasharray="6 1.7 10 2 4 1.5" />
                  </g>
                </svg>

                <div class="row g-3 w-100">
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="hatched" [seed]="2441" class="h-100">
                      <div class="p-2 px-3 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>Runtime Contracts</div>
                        <div class="pl-chalk-sub">x-portloom.schema.json · ui-portloom.schema.json</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="hatched" [seed]="2459" class="h-100">
                      <div class="p-2 px-3 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>Witness &amp; AI Bundles</div>
                        <div class="pl-chalk-sub">e2e · ui-e2e · llms.txt · llms-full.txt</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>

        <div class="pl-bp-metric-band" role="region" aria-label="Schema reference metrics">
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">4</span>
            <span class="pl-bp-metric-label">DRAFT 2020-12 SCHEMAS</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">67</span>
            <span class="pl-bp-metric-label">TYPED $DEFS</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">0</span>
            <span class="pl-bp-metric-label">HAND-MAINTAINED DRIFT</span>
          </div>
        </div>
      </section>
    } @else {
      <section class="pl-site-doc-hero mb-4" data-pl-custom="reference-hero">
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
          <span class="pl-jq-chip pl-jq-chip-cyan">04 · Normative Reference</span>
          <span class="pl-jq-chip">JSON Schema Draft 2020-12</span>
        </div>
        <h1 class="display-6 fw-bold mb-3 pl-site-hero-title">Normative Schema Reference</h1>
        <p class="lead mb-0 pl-ink-secondary">
          Every $def, property, type, constraint, and canonical URL generated directly from schemas/v1/*.schema.json.
        </p>
      </section>
    }
  `,
})
export class ReferenceHeroComponent {
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly treeTwoPath = TREE_TWO_WAY_CHALK_PATH;
  private readonly router = inject(Router);
  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}

/**
 * 5. `/contact` Hero — Open Architecture Community & Dogfooded Feedback Channels Chalk Diagram
 */
@Component({
  selector: 'pl-contact-hero',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  template: `
    @if (isBlueprint()) {
      <section class="d-flex flex-column gap-5 mb-2" data-pl-custom="contact-hero">
        <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
          <div class="col-12 col-lg-5">
            <div class="pl-bp-doc-kicker mb-2">06 · OPEN ARCHITECTURE COMMUNITY</div>
            <h1 class="pl-bp-headline mb-3">Contact Us.</h1>
            <p class="pl-bp-lead mb-4">
              Questions, polyglot runtime adapter requests, schema feedback, or architecture collaboration ideas for Portloom and
              <a href="https://de-braighter.cloud" target="_blank" rel="noopener noreferrer" class="pl-site-cyan-link">
                de-braighter
              </a>.
            </p>
            <div class="d-flex flex-wrap align-items-center gap-3">
              <a
                href="https://github.com/de-braighter/portloom/issues"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-primary pl-bp-cta-btn"
              >
                GITHUB ISSUES ↗
              </a>
              <a
                href="https://de-braighter.cloud"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-outline-secondary pl-bp-cta-btn"
              >
                DE-BRAIGHTER.CLOUD ↗
              </a>
            </div>
          </div>

          <div class="col-12 col-lg-7">
            <pl-chalk-frame [seed]="2707">
              <div class="p-4 pl-chalk-canvas d-flex flex-column align-items-center">
                <pl-chalk-box variant="hatched" [seed]="2719" class="pl-bp-top-node">
                  <div class="py-2 px-4 text-center">
                    <span class="pl-chalk-title">Portloom · de-braighter</span>
                  </div>
                </pl-chalk-box>

                <svg viewBox="0 0 500 56" class="pl-bp-tree-connector" fill="none" aria-hidden="true">
                  <g stroke-linecap="round" stroke-linejoin="round">
                    <path [attr.d]="treeTwoPath" stroke="rgba(238,245,252,0.16)" stroke-width="4" />
                    <path [attr.d]="treeTwoPath" stroke="rgba(242,247,252,0.54)" stroke-width="1.7" />
                    <path [attr.d]="treeTwoPath" stroke="rgba(250,253,255,0.9)" stroke-width="1.35" stroke-dasharray="6 1.7 10 2 4 1.5" />
                  </g>
                </svg>

                <div class="row g-3 w-100">
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="hatched" [seed]="2731" class="h-100">
                      <div class="p-2 px-3 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>GitHub Community</div>
                        <div class="pl-chalk-sub">Issues · Pull Requests · Apache-2.0</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                  <div class="col-12 col-sm-6">
                    <pl-chalk-box variant="hatched" [seed]="2749" class="h-100">
                      <div class="p-2 px-3 text-center">
                        <div class="pb-1 mb-1 pl-chalk-head" data-pl-chalk-divider>Direct Inquiry</div>
                        <div class="pl-chalk-sub">Portloom Go 1.26 + SQLite Outbox Runtime</div>
                      </div>
                    </pl-chalk-box>
                  </div>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>

        <div class="pl-bp-metric-band" role="region" aria-label="Community and contact metrics">
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">APACHE-2.0</span>
            <span class="pl-bp-metric-label">OPEN SOURCE</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">GO + SQLITE</span>
            <span class="pl-bp-metric-label">LIVE PORTLOOM API</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">OUTBOX</span>
            <span class="pl-bp-metric-label">PERSISTED RECEIPTS</span>
          </div>
        </div>
      </section>
    } @else {
      <section class="pl-site-hero mb-2" data-pl-custom="contact-hero">
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
          <span class="pl-jq-chip pl-jq-chip-cyan">Open Architecture Community</span>
          <span class="pl-jq-chip">de-braighter.cloud</span>
        </div>
        <h1 class="pl-site-display fw-bold mb-3">
          Contact <span class="pl-site-gradient-text">Us.</span>
        </h1>
        <p class="lead mb-4 pl-ink-secondary" style="max-width: 54rem">
          Questions, polyglot runtime adapter requests, schema feedback, or collaboration ideas for Portloom and de-braighter.
        </p>
        <div class="d-flex flex-wrap gap-2">
          <a
            href="https://github.com/de-braighter/portloom/issues"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn-primary px-4 py-2"
          >
            Open GitHub Issue ↗
          </a>
          <a
            href="https://de-braighter.cloud"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn-outline-secondary px-4 py-2"
          >
            de-braighter.cloud ↗
          </a>
        </div>
      </section>
    }
  `,
})
export class ContactHeroComponent {
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly treeTwoPath = TREE_TWO_WAY_CHALK_PATH;
}
