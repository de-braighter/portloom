import { Component, computed, inject } from '@angular/core';
import { Router } from '@angular/router';
import { activeSkinSignal, navigatePreservingSkin } from '../site-skin.js';
import {
  PlChalkBoxComponent,
  PlChalkFrameComponent,
} from './chalk-box.component.js';
import { chalkArrowheadPath, chalkLinePath } from './chalk-svg.js';

/**
 * Hand-drawn chalk funnel arrow compressing the 7 drifting layers on the left
 * into the 2 orthogonal Portloom primitives/hooks boxes on the right.
 */
const MANIFESTO_COMPRESS_CHALK_PATH = [
  // Left bracket / funnel collector from 7 layers (y=24..186 -> y=105)
  chalkLinePath(2, 34, 16, 34, 1409, 1.1, 1.2),
  chalkLinePath(2, 105, 16, 105, 1423, 1.1, 1.2),
  chalkLinePath(2, 176, 16, 176, 1439, 1.1, 1.2),
  chalkLinePath(16, 34, 16, 176, 1451, 1.5, 1.8),
  // Main horizontal compression shaft
  chalkLinePath(16, 105, 52, 105, 1471, 1.3, 1.2),
  // Split into Top ("1 YAML Contract") & Bottom ("Pure Delta Hooks")
  chalkLinePath(52, 52, 52, 158, 1487, 1.4, 1.8),
  chalkLinePath(52, 52, 74, 52, 1499, 1.2, 1.1),
  chalkArrowheadPath(76, 52, 1, 0, 1511, 8.6),
  chalkLinePath(52, 158, 74, 158, 1523, 1.2, 1.1),
  chalkArrowheadPath(76, 158, 1, 0, 1543, 8.6),
].join(' ');

@Component({
  selector: 'pl-manifesto-hero',
  standalone: true,
  imports: [PlChalkBoxComponent, PlChalkFrameComponent],
  template: `
    @if (isBlueprint()) {
      <section
        class="d-flex flex-column gap-5"
        data-pl-custom="manifesto-hero"
        aria-label="The Portloom Architecture Manifesto"
      >
        <div class="row g-4 g-xl-5 align-items-center pt-lg-2">
          <!-- Left: Kicker, Condensed Geometric Headline, Thesis & Chalk Handwriting CTAs -->
          <div class="col-12 col-lg-5">
            <div class="pl-bp-doc-kicker mb-2">THE ARCHITECTURE MANIFESTO</div>
            <h1 class="pl-bp-headline mb-3">
              Why AI Doesn't Need Faster Shovels.<br />
              It Needs Compressed Architecture.
            </h1>

            <p class="pl-bp-lead mb-4">
              Faster shovels do not fix a bad foundation. Token inflation across 38 drifting files breeds hallucinations — schema-verified topology plus pure delta hooks eliminates them.
            </p>

            <div class="d-flex flex-wrap align-items-center gap-3">
              <button
                type="button"
                class="btn btn-primary pl-bp-cta-btn"
                data-pl-nav="/docs/quickstart"
                (click)="go('/docs/quickstart')"
              >
                5-MIN QUICKSTART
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

          <!-- Right: Hand-Drawn Chalk "Entropy Compression" Diagram -->
          <div class="col-12 col-lg-7">
            <pl-chalk-frame [seed]="1361">
              <div class="p-4 p-xl-4 pl-chalk-canvas">
                <div class="pl-bp-manifesto-diagram">
                  <!-- Left Box: 7 Drifting Copies (~4,500 LOC) -->
                  <pl-chalk-box variant="single" [seed]="1381" class="h-100">
                    <div class="h-100 d-flex flex-column justify-content-between py-2 px-3">
                      <div class="pb-2 mb-2 text-center pl-chalk-head" data-pl-chalk-divider>
                        7 Drifting Copies
                        <div class="pl-chalk-sub opacity-75">~4,500 LOC · 38 files</div>
                      </div>
                      <ol class="list-unstyled mb-0 d-flex flex-column gap-1 pl-chalk-sub">
                        <li>1. OpenAPI DTO</li>
                        <li>2. Persistence Entity</li>
                        <li>3. Object Mapper</li>
                        <li>4. Service &amp; Auth Guards</li>
                        <li>5. Outbox Publisher</li>
                        <li>6. UI Form &amp; Button State</li>
                        <li>7. Selector E2E Script</li>
                      </ol>
                    </div>
                  </pl-chalk-box>

                  <!-- Center: Hand-Drawn 30x Chalk Compression Funnel Arrow (Tablet & Desktop) -->
                  <div class="d-none d-sm-flex flex-column align-items-center justify-content-center position-relative">
                    <span class="pl-chalk-compress-badge">30×</span>
                    <svg
                      viewBox="0 0 80 210"
                      class="pl-bp-compress-arrows"
                      fill="none"
                      aria-hidden="true"
                    >
                      <g stroke-linecap="round" stroke-linejoin="round">
                        <path
                          [attr.d]="compressChalkPath"
                          stroke="rgba(238, 245, 252, 0.16)"
                          stroke-width="4"
                        />
                        <path
                          [attr.d]="compressChalkPath"
                          stroke="rgba(242, 247, 252, 0.54)"
                          stroke-width="1.7"
                        />
                        <path
                          [attr.d]="compressChalkPath"
                          stroke="rgba(250, 253, 255, 0.9)"
                          stroke-width="1.35"
                          stroke-dasharray="6 1.7 10 2 4 1.5"
                        />
                      </g>
                    </svg>
                  </div>

                  <!-- Mobile (<576px) Downward Compression Indicator -->
                  <div class="d-flex d-sm-none align-items-center justify-content-center py-1 pl-chalk-head">
                    ↓ compressed 30× into ↓
                  </div>

                  <!-- Right Stack: 1 YAML Contract (Topology) + Pure Delta Hooks (Domain) -->
                  <div class="d-flex flex-column justify-content-center gap-3">
                    <pl-chalk-box variant="hatched" [seed]="1559">
                      <div class="py-2 px-3">
                        <div class="py-1 text-center pl-chalk-head" data-pl-chalk-divider>
                          1 YAML Contract
                        </div>
                        <div class="pt-2 pb-1 text-center pl-chalk-sub">
                          90% Topology · 4+4 Primitives · Draft 2020-12 Verified
                        </div>
                      </div>
                    </pl-chalk-box>

                    <pl-chalk-box variant="hatched" [seed]="1597">
                      <div class="py-2 px-3">
                        <div class="py-1 text-center pl-chalk-head" data-pl-chalk-divider>
                          + 3 Pure Delta Hooks
                        </div>
                        <div class="pt-2 pb-1 text-center pl-chalk-sub">
                          10% Domain Logic · Real Typed Code · Zero 90% Cliff
                        </div>
                      </div>
                    </pl-chalk-box>
                  </div>
                </div>
              </div>
            </pl-chalk-frame>
          </div>
        </div>

        <!-- Full-Width Horizontal 3-Column Chalk Metric Band -->
        <div class="pl-bp-metric-band" role="region" aria-label="Manifesto compression metrics">
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">7 → 1</span>
            <span class="pl-bp-metric-label">SOURCE OF TRUTH</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">30×</span>
            <span class="pl-bp-metric-label">LESS TOKEN ENTROPY</span>
          </div>
          <div class="pl-bp-metric-cell">
            <span class="pl-bp-metric-num">0</span>
            <span class="pl-bp-metric-label">GENERATED BOILERPLATE</span>
          </div>
        </div>
      </section>
    } @else {
      <!-- Preserved Midnight-Glass Manifesto Hero (?skin=midnight) -->
      <section class="pl-site-hero" data-pl-custom="manifesto-hero">
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
          <span class="pl-jq-chip pl-jq-chip-cyan">Architecture Manifesto</span>
          <span class="pl-jq-chip">by de-braighter</span>
        </div>
        <h1 class="pl-site-display fw-bold mb-3">
          Why AI Doesn't Need Faster Shovels.<br />
          <span class="pl-site-gradient-text">It Needs Compressed Architecture.</span>
        </h1>
        <p class="lead mb-4 pl-ink-secondary" style="max-width: 58rem">
          Entropy reduction over token inflation. How 4 backend primitives, 4 UI primitives, and pure hexagonal delta hooks eliminate the 90% low-code cliff.
        </p>
        <div class="d-flex flex-wrap gap-2">
          <button
            type="button"
            class="btn btn-primary px-4 py-2"
            data-pl-nav="/docs/quickstart"
            (click)="go('/docs/quickstart')"
          >
            5-Min Quickstart →
          </button>
          <button
            type="button"
            class="btn btn-outline-secondary px-4 py-2"
            data-pl-nav="/playground"
            (click)="go('/playground')"
          >
            Try Live Playground
          </button>
        </div>
      </section>
    }
  `,
})
export class ManifestoHeroComponent {
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly compressChalkPath = MANIFESTO_COMPRESS_CHALK_PATH;
  private readonly router = inject(Router);

  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}
