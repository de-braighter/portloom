import { Component, signal } from '@angular/core';
import type { SiteSummaryData } from '../site-mock-seed.js';

@Component({
  selector: 'pl-architecture-comparison',
  standalone: true,
  inputs: ['summary'],
  template: `
    <section class="d-flex flex-column gap-4" data-pl-custom="architecture-comparison" aria-label="Architecture compression comparison">
      <div class="d-flex flex-wrap align-items-end justify-content-between gap-2">
        <div>
          <span class="pl-jq-chip mb-2">Compression Proof</span>
          <h2 class="h3 fw-bold mb-1">Same domain invariants. 30× less entropy.</h2>
          <p class="mb-0" style="color: #94a3b8">
            Compare an order lifecycle with approval decisions, transactional outbox, SLA timers, UI workbench, and E2E tests.
          </p>
        </div>
      </div>

      <div class="row g-4">
        <div class="col-12 col-lg-6">
          <div class="card h-100 p-4 pl-site-compare-old">
            <div class="d-flex align-items-center justify-content-between gap-2 mb-3">
              <span class="fw-semibold" style="color: #fb923c">Traditional / AI-Boilerplate</span>
              <span class="pl-jq-chip pl-jq-chip-conflict">high drift risk</span>
            </div>
            <div class="display-6 fw-bold mb-1" style="color: #f8fafc">
              ~{{ summarySig()?.traditionalLoc ?? 4500 }} <span class="fs-5 fw-normal" style="color: #94a3b8">LOC</span>
            </div>
            <div class="small mb-3" style="color: #cbd5e1">
              across ~{{ summarySig()?.traditionalFiles ?? 38 }} layered files (controllers, DTOs, mappers, services, DAOs, workers, forms, E2E scripts)
            </div>
            <div class="pl-site-meter mb-3" role="img" aria-label="Traditional footprint bar at 100 percent">
              <div class="pl-site-meter-fill-old" style="width: 100%"></div>
            </div>
            <ul class="small mb-0 ps-3 d-flex flex-column gap-1" style="color: #cbd5e1">
              <li>Same rule duplicated across backend, UI buttons, and tests</li>
              <li>Context-window bloat invites hallucinated wiring</li>
              <li>Runtime rewrite costs months when changing language or stack</li>
            </ul>
          </div>
        </div>

        <div class="col-12 col-lg-6">
          <div class="pl-jq-glow-card h-100 p-4">
            <div class="d-flex align-items-center justify-content-between gap-2 mb-3">
              <span class="fw-semibold" style="color: #67e8f9">Portloom v1.0</span>
              <span class="pl-jq-chip pl-jq-chip-green">schema-verified</span>
            </div>
            <div class="display-6 fw-bold mb-1" style="color: #f8fafc">
              single-slice <span class="fs-5 fw-normal" style="color: #94a3b8">YAML</span>
              <span class="fs-5 fw-semibold" style="color: #4ade80">+ {{ summarySig()?.pureFunctions ?? 3 }} pure fns</span>
            </div>
            <div class="small mb-3" style="color: #cbd5e1">
              Draft 2020-12 validated contract + pure guard, decider, and converter hooks (zero generated controller/repository boilerplate)
            </div>
            <div class="pl-site-meter mb-3" role="img" aria-label="Portloom footprint bar at 7 percent">
              <div class="pl-site-meter-fill-new" style="width: 7%"></div>
            </div>
            <ul class="small mb-0 ps-3 d-flex flex-column gap-1" style="color: #cbd5e1">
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
            <div class="small text-uppercase fw-semibold mb-1" style="color: #67e8f9; letter-spacing: 0.08em">
              5 × 7 Polyglot Cross-Matrix &amp; Olympic Relay
            </div>
            <h3 class="h5 fw-bold mb-1">
              Unchanged YAML contracts. 5 Backend Languages × 7 Client Substrates. 35 / 35 combinations passing.
            </h3>
            <p class="small mb-0" style="color: #cbd5e1">
              Every backend passes the same 21 black-box tests in <code class="pl-site-inline-code">orders.e2e.portloom.yaml</code>; in the Olympic Relay, all 5 backend processes run concurrently against one shared H2 database (<code class="pl-site-inline-code">PgServer</code> + JDBC) while driven by Angular, React, Vue, Win32, Terminal TUI, and an MCP AI-Agent.
            </p>
          </div>
          <span class="pl-jq-chip pl-jq-chip-green">35 / 35 matrix green</span>
        </div>

        <div class="row g-3">
          <div class="col-12 col-lg-5">
            <div class="small text-uppercase fw-semibold mb-2" style="color: #94a3b8; letter-spacing: 0.06em">
              5 Backends · orders.openapi.yaml
            </div>
            <div class="d-flex flex-column gap-2">
              <div class="pl-jq-subcard p-2 px-3">
                <div class="d-flex align-items-center justify-content-between gap-2">
                  <span class="fw-semibold text-white">Rust (axum + tokio)</span>
                  <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                </div>
                <div class="small font-monospace" style="color: #94a3b8">Zero-GC native binary · Postgres wire · Outbox</div>
              </div>
              <div class="pl-jq-subcard p-2 px-3">
                <div class="d-flex align-items-center justify-content-between gap-2">
                  <span class="fw-semibold text-white">Go 1.26 Native</span>
                  <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                </div>
                <div class="small font-monospace" style="color: #94a3b8">net/http · database/sql · Zero heavy framework</div>
              </div>
              <div class="pl-jq-subcard p-2 px-3">
                <div class="d-flex align-items-center justify-content-between gap-2">
                  <span class="fw-semibold text-white">Python 3.13+</span>
                  <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                </div>
                <div class="small font-monospace" style="color: #94a3b8">Pure dataclass hooks · AI/Data ecosystem ready</div>
              </div>
              <div class="pl-jq-subcard p-2 px-3">
                <div class="d-flex align-items-center justify-content-between gap-2">
                  <span class="fw-semibold text-white">Node.js 24 / TypeScript</span>
                  <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                </div>
                <div class="small font-monospace" style="color: #94a3b8">Web-Standard Fetch runtime · pg + node:sqlite</div>
              </div>
              <div class="pl-jq-subcard p-2 px-3">
                <div class="d-flex align-items-center justify-content-between gap-2">
                  <span class="fw-semibold text-white">Java 21 / Spring Boot 3</span>
                  <span class="pl-jq-chip pl-jq-chip-green">21/21 E2E</span>
                </div>
                <div class="small font-monospace" style="color: #94a3b8">Virtual Threads · JdbcClient · Enterprise Starter</div>
              </div>
            </div>
          </div>

          <div class="col-12 col-lg-7">
            <div class="small text-uppercase fw-semibold mb-2" style="color: #94a3b8; letter-spacing: 0.06em">
              6 UI &amp; Agent Clients (+ Direct HTTP) · orders.ui.portloom.yaml
            </div>
            <div class="row g-2">
              <div class="col-12 col-md-6">
                <div class="pl-jq-subcard p-3 h-100">
                  <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                    <span class="fw-semibold text-white">Angular 19</span>
                    <span class="pl-jq-chip pl-jq-chip-cyan">web</span>
                  </div>
                  <div class="small" style="color: #cbd5e1">
                    Signals + <code class="pl-site-inline-code">WIDGET_KIT</code> + WCAG 1.4.3 (4.5:1) Audit
                  </div>
                </div>
              </div>
              <div class="col-12 col-md-6">
                <div class="pl-jq-subcard p-3 h-100">
                  <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                    <span class="fw-semibold text-white">React 19</span>
                    <span class="pl-jq-chip pl-jq-chip-cyan">web</span>
                  </div>
                  <div class="small" style="color: #cbd5e1">
                    Hooks + <code class="pl-site-inline-code">WidgetKit</code> + WCAG 1.4.3 (4.5:1) Audit
                  </div>
                </div>
              </div>
              <div class="col-12 col-md-6">
                <div class="pl-jq-subcard p-3 h-100">
                  <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                    <span class="fw-semibold text-white">Vue 3</span>
                    <span class="pl-jq-chip pl-jq-chip-cyan">web</span>
                  </div>
                  <div class="small" style="color: #cbd5e1">
                    Composition API + <code class="pl-site-inline-code">WidgetKit</code> + WCAG 1.4.3 (4.5:1) Audit
                  </div>
                </div>
              </div>
              <div class="col-12 col-md-6">
                <div class="pl-jq-glow-card p-3 h-100">
                  <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                    <span class="fw-semibold text-white">Win32 HWND</span>
                    <span class="pl-jq-chip pl-jq-chip-green">native</span>
                  </div>
                  <div class="small" style="color: #cbd5e1">
                    10.8 MB <code class="pl-site-inline-code">.exe</code> · 0 WebView / 0 HTML · pure Win32 E2E
                  </div>
                </div>
              </div>
              <div class="col-12 col-md-6">
                <div class="pl-jq-glow-card p-3 h-100">
                  <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                    <span class="fw-semibold text-white">Terminal TUI</span>
                    <span class="pl-jq-chip pl-jq-chip-green">ansi / ssh</span>
                  </div>
                  <div class="small" style="color: #cbd5e1">
                    Truecolor 120×40 <code class="pl-site-inline-code">ScreenBuffer</code> · 4-zone Composer over SSH
                  </div>
                </div>
              </div>
              <div class="col-12 col-md-6">
                <div class="pl-jq-glow-card p-3 h-100">
                  <div class="d-flex align-items-center justify-content-between gap-1 mb-1">
                    <span class="fw-semibold text-white">Headless MCP Agent</span>
                    <span class="pl-jq-chip pl-jq-chip-green">json-rpc</span>
                  </div>
                  <div class="small" style="color: #cbd5e1">
                    Stdio MCP tools exposing <code class="pl-site-inline-code">_allowedFlows</code> &amp; guarded reasons to AI
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  `,
})
export class ArchitectureComparisonComponent {
  protected readonly summarySig = signal<SiteSummaryData | undefined>(undefined);
  set summary(v: SiteSummaryData | undefined) { this.summarySig.set(v); }
}
