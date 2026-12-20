import { Component, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import type { SiteSummaryData } from '../site-mock-seed.js';

@Component({
  selector: 'pl-site-hero',
  standalone: true,
  inputs: ['summary'],
  template: `
    <section class="pl-site-hero" data-pl-custom="site-hero">
      <div class="row g-4 align-items-center">
        <div class="col-12 col-lg-7">
          <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
            <span class="pl-jq-chip pl-jq-chip-cyan">v1.0 · OpenAPI 3.1</span>
            <span class="pl-jq-chip">JSON Schema Draft 2020-12</span>
            <span class="pl-jq-chip pl-jq-chip-green">Dogfooded Live</span>
          </div>

          <h1 class="pl-site-display fw-bold mb-3">
            Declare topology.<br />
            <span class="pl-site-gradient-text">Write only the delta.</span>
          </h1>

          <p class="lead mb-4" style="color: #cbd5e1; max-width: 41rem">
            One OpenAPI 3.1 contract · 4 core backend primitives · 4 core UI primitives · Zero generated controller/repository boilerplate.
            Verified across a <strong>35 / 35 polyglot cross-matrix</strong>: Java 21, Go 1.26, Rust, Python 3.13+ &amp; Node.js backends paired with Angular 19, React 19, Vue 3, Native Win32 (<code class="pl-site-inline-code">HWND</code>), Terminal TUI, and a Headless MCP AI-Agent.
          </p>

          <div class="d-flex flex-wrap align-items-center gap-2 mb-4">
            <button
              type="button"
              class="btn btn-primary px-4 py-2"
              (click)="scrollToPlayground()"
            >
              Try Live Playground ↓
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
          </div>

          <div class="small" style="color: #94a3b8">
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
                <span class="small font-monospace fw-semibold" style="color: #67e8f9">
                  contract → runtime graph
                </span>
              </div>
              <span class="pl-jq-chip pl-jq-chip-green">zero boilerplate</span>
            </div>

            <div class="pl-jq-code-box p-3 mb-3 font-monospace small" style="color: #e2e8f0">
              <div style="color: #94a3b8"># One contract of record</div>
              <div><span style="color: #67e8f9">openapi.yaml</span> (x-portloom v1.0)</div>
              <div><span style="color: #a5b4fc">ui.portloom.yaml</span> (4 UI primitives)</div>
              <div><span style="color: #4ade80">e2e.portloom.yaml</span> (Witnesses)</div>
            </div>

            <div class="text-center font-monospace small my-2" style="color: #38bdf8">
              ▼ validated &amp; desugared ▼
            </div>

            <div class="row g-2 text-center mb-3">
              <div class="col-6">
                <div class="pl-jq-subcard p-2">
                  <div class="fs-4 fw-bold" style="color: #67e8f9">{{ summarySig()?.backendPrimitives ?? 4 }}</div>
                  <div class="small" style="color: #94a3b8">Backend primitives</div>
                </div>
              </div>
              <div class="col-6">
                <div class="pl-jq-subcard p-2">
                  <div class="fs-4 fw-bold" style="color: #a5b4fc">{{ summarySig()?.uiPrimitives ?? 4 }}</div>
                  <div class="small" style="color: #94a3b8">UI primitives</div>
                </div>
              </div>
              <div class="col-6">
                <div class="pl-jq-subcard p-2">
                  <div class="fs-4 fw-bold" style="color: #4ade80">{{ summarySig()?.e2eChecks ?? 21 }}</div>
                  <div class="small" style="color: #94a3b8">Black-box E2E tests</div>
                </div>
              </div>
              <div class="col-6">
                <div class="pl-jq-subcard p-2">
                  <div class="fs-4 fw-bold text-white">{{ summarySig()?.schemasCount ?? 4 }}</div>
                  <div class="small" style="color: #94a3b8">JSON Schemas</div>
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
  `,
})
export class SiteHeroComponent {
  protected readonly summarySig = signal<SiteSummaryData | undefined>(undefined);
  set summary(v: SiteSummaryData | undefined) { this.summarySig.set(v); }
  private readonly router = inject(Router);

  protected go(route: string): void {
    void this.router.navigateByUrl(route);
  }

  protected scrollToPlayground(): void {
    const target = globalThis.document?.getElementById('live-playground');
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}
