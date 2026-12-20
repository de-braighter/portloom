import { Component, computed, inject } from '@angular/core';
import { Router } from '@angular/router';
import { activeSkinSignal, navigatePreservingSkin } from '../site-skin.js';
import { PlChalkBoxComponent } from './chalk-box.component.js';

interface ManifestoLaw {
  num: string;
  seed: number;
  hatched: boolean;
  title: string;
  body: string;
}

const FIVE_LAWS: ManifestoLaw[] = [
  {
    num: 'LAW 01',
    seed: 1709,
    hatched: true,
    title: 'One contract of record.',
    body: 'OpenAPI 3.1 + x-portloom v1.0 governs wire, domain, storage, outbox events, and triggers from a single validated artifact.',
  },
  {
    num: 'LAW 02',
    seed: 1733,
    hatched: false,
    title: 'Four core primitives per layer.',
    body: 'No feature creep. Syntactic sugar (crud.* templates and workspaces macros) desugars deterministically into the exact same 4+4 core AST.',
  },
  {
    num: 'LAW 03',
    seed: 1759,
    hatched: false,
    title: 'Hexagonal purity for deltas.',
    body: 'Guards, deciders, converters, and custom UI widgets never touch HTTP clients, routers, databases, or session storage.',
  },
  {
    num: 'LAW 04',
    seed: 1787,
    hatched: false,
    title: 'Black-box interoperability.',
    body: 'Every compliant backend and UI speaks RFC 9457 Problem Details, standard pagination, _allowedFlows / _blockedFlows, and the data-pl-* contract.',
  },
  {
    num: 'LAW 05',
    seed: 1811,
    hatched: true,
    title: 'Dogfood everything.',
    body: 'This very website — home, manifesto, docs, and live YAML playground — is declared in site.ui.portloom.yaml and rendered by @portloom/angular.',
  },
];

@Component({
  selector: 'pl-manifesto-essay',
  standalone: true,
  imports: [PlChalkBoxComponent],
  template: `
    @if (isBlueprint()) {
      <section
        class="d-flex flex-column gap-5"
        data-pl-custom="manifesto-essay"
        aria-label="Manifesto chapters and The Five Laws of Portloom"
      >
        <!-- Row 1 of Open-Blueprint Chapters: 01 & 02 -->
        <div class="row g-4 g-xl-5">
          <article class="col-12 col-lg-6">
            <div class="pl-bp-doc-kicker mb-2">01 · ACCIDENTAL COMPLEXITY</div>
            <h2 class="pl-bp-h2 mb-3">Entropy inflation is the real enemy.</h2>
            <p class="pl-bp-body mb-3">
              Modern teams use billion-dollar AI models to generate plumbing faster than any human can audit it: controllers wrapping services wrapping mappers wrapping repositories wrapping entities.
            </p>
            <p class="pl-bp-body mb-0">
              Software systems do not collapse because engineers forget how to write a loop. They collapse because the <strong>same topological fact</strong> is re-expressed seven times across DTOs, DB columns, mappers, auth checks, outbox publishers, UI forms, and E2E selectors. Change one <code class="pl-site-inline-code">blockedReason</code> or lifecycle state and six copies silently drift — bloating the AI context window until token inflation breeds hallucinations.
            </p>
          </article>

          <article class="col-12 col-lg-6">
            <div class="pl-bp-doc-kicker mb-2">02 · THE GENERATOR TRAP</div>
            <h2 class="pl-bp-h2 mb-3">Why low-code hits the 90% cliff.</h2>
            <p class="pl-bp-body mb-3">
              For twenty years, low-code platforms and monolithic code generators promised an escape from boilerplate — and failed at the exact same boundary: <strong>the 90% cliff</strong>.
            </p>
            <p class="pl-bp-body mb-0">
              The first 90% (CRUD tables, filters, optimistic locking, outbox dispatch, auth guards) feels effortless. The last 10% — the nuanced approval decider, the 3-way semantic diff studio, the real domain differentiator — never fits the dropdown DSL. Teams either contort their domain to fit the tool, or click <em>"Eject"</em> and inherit an unmaintainable dump of generated code. <strong>Portloom refuses both traps.</strong>
            </p>
          </article>
        </div>

        <hr class="pl-site-hr my-0" />

        <!-- Row 2 of Open-Blueprint Chapters: 03 & 04 -->
        <div class="row g-4 g-xl-5">
          <article class="col-12 col-lg-6">
            <div class="pl-bp-doc-kicker mb-2">03 · HEXAGONAL SEPARATION</div>
            <h2 class="pl-bp-h2 mb-3">Declare topology. Write only the delta.</h2>
            <p class="pl-bp-body mb-3">
              Portloom separates the irreducible structural topology from the opaque domain delta:
            </p>
            <ul class="pl-bp-body mb-0 ps-3 d-flex flex-column gap-2">
              <li>
                <strong>Topology lives in schema-verified YAML:</strong> 4 backend primitives (<code class="pl-site-inline-code">Projection</code>, <code class="pl-site-inline-code">AdapterBinding</code>, <code class="pl-site-inline-code">Flow</code>, <code class="pl-site-inline-code">Triggers</code>) and 4 UI primitives (<code class="pl-site-inline-code">FieldHint</code>, <code class="pl-site-inline-code">PageDefinition</code>, <code class="pl-site-inline-code">Block</code>, <code class="pl-site-inline-code">Reaction</code>).
              </li>
              <li>
                <strong>Domain logic lives in pure typed hooks:</strong> Every bespoke invariant is a language-neutral <code class="pl-site-inline-code">HookId</code> (<code class="pl-site-inline-code">order-approval</code>, <code class="pl-site-inline-code">semantic-node-diff</code>) implemented in real, unit-testable, compiler-checked code.
              </li>
              <li>
                <strong>Zero expression languages in YAML:</strong> No Turing-complete scripts hiding inside strings.
              </li>
            </ul>
          </article>

          <article class="col-12 col-lg-6">
            <div class="pl-bp-doc-kicker mb-2">04 · DETERMINISTIC AI &amp; PORTABILITY</div>
            <h2 class="pl-bp-h2 mb-3">Why small contracts make AI reliable.</h2>
            <p class="pl-bp-body mb-3">
              Validating every manifest against four strict JSON Schema Draft 2020-12 contracts (<code class="pl-site-inline-code">additionalProperties: false</code>) changes how both humans and AI agents build software:
            </p>
            <ul class="pl-bp-body mb-0 ps-3 d-flex flex-column gap-2">
              <li>
                <strong>Zero hallucinated wiring:</strong> Unknown <code class="pl-site-inline-code">operationId</code> links, missing <code class="pl-site-inline-code">switchOn</code> branches, and invalid states fail statically before runtime.
              </li>
              <li>
                <strong>35 / 35 polyglot portability:</strong> The exact same <code class="pl-site-inline-code">orders</code> contracts pass unchanged across Rust, Go 1.26, Python 3.13+, Node.js 24 &amp; Java 21 × Angular 19, React 19, Vue 3, Native Win32 <code class="pl-site-inline-code">HWND</code>, Terminal TUI &amp; Headless MCP — including all 5 backends sharing one live DB in the Olympic Relay.
              </li>
              <li>
                <strong>Synthesized verification:</strong> Layer-0 security, FSM paths, and WCAG 1.4.3 (<code class="pl-site-inline-code">4.5:1</code>) checks derive directly from the contract.
              </li>
            </ul>
          </article>
        </div>

        <hr class="pl-site-hr my-0" />

        <!-- Section 05: The Five Laws of Portloom (Hand-Drawn Chalk Cards on Open Blueprint) -->
        <div class="d-flex flex-column gap-4">
          <div class="d-flex flex-wrap align-items-end justify-content-between gap-3">
            <div>
              <div class="pl-bp-doc-kicker mb-2">05 · ARCHITECTURAL INVARIANTS</div>
              <h2 class="pl-bp-h2 mb-1">The Five Laws of Portloom.</h2>
              <p class="pl-bp-body mb-0">
                Non-negotiable design constraints keeping every runtime and client substrate wire-compatible.
              </p>
            </div>
            <div class="d-flex flex-wrap gap-4">
              <button
                type="button"
                class="btn btn-link p-0 pl-bp-underlined-cta"
                data-pl-nav="/docs/primitives"
                (click)="go('/docs/primitives')"
              >
                EXPLORE THE 4+4 PRIMITIVES ↗
              </button>
              <button
                type="button"
                class="btn btn-link p-0 pl-bp-underlined-cta"
                data-pl-nav="/docs/stacks"
                (click)="go('/docs/stacks')"
              >
                INSPECT THE 35/35 MATRIX ↗
              </button>
            </div>
          </div>

          <div class="row g-4">
            @for (law of laws; track law.num) {
              <div class="col-12 col-md-6 col-xl-4">
                <pl-chalk-box
                  [variant]="law.hatched ? 'hatched' : 'single'"
                  [seed]="law.seed"
                  class="h-100"
                >
                  <div class="h-100 d-flex flex-column gap-2 p-3">
                    <div class="d-flex align-items-center justify-content-between pb-2" data-pl-chalk-divider>
                      <span class="pl-chalk-label">{{ law.num }}</span>
                      <span class="pl-chalk-sub opacity-75">v1.0 invariant</span>
                    </div>
                    <h3 class="h5 mb-1 pl-chalk-head">{{ law.title }}</h3>
                    <p class="pl-bp-body mb-0 small">{{ law.body }}</p>
                  </div>
                </pl-chalk-box>
              </div>
            }
          </div>
        </div>
      </section>
    } @else {
      <!-- Preserved Midnight-Glass Manifesto Body (?skin=midnight) -->
      <section class="d-flex flex-column gap-4" data-pl-custom="manifesto-essay">
        <div class="row g-4">
          <div class="col-12 col-lg-6">
            <div class="card h-100 p-4">
              <span class="pl-jq-chip pl-jq-chip-conflict mb-2">01 · Accidental Complexity</span>
              <h2 class="h4 fw-bold mb-2">Entropy inflation is the real enemy</h2>
              <p class="pl-ink-secondary mb-0">
                Repeating the same topological fact seven times across DTOs, entities, mappers, services, outbox publishers, UI forms, and E2E selectors causes silent drift and bloats AI context windows until token inflation produces hallucinations.
              </p>
            </div>
          </div>
          <div class="col-12 col-lg-6">
            <div class="card h-100 p-4">
              <span class="pl-jq-chip mb-2">02 · The Generator Trap</span>
              <h2 class="h4 fw-bold mb-2">Why low-code hits the 90% cliff</h2>
              <p class="pl-ink-secondary mb-0">
                Low-code platforms make the first 90% effortless and trap the last 10% domain differentiator between rigid dropdown DSLs and unmaintainable ejected code dumps. Portloom refuses both traps.
              </p>
            </div>
          </div>
          <div class="col-12 col-lg-6">
            <div class="pl-jq-glow-card h-100 p-4">
              <span class="pl-jq-chip pl-jq-chip-cyan mb-2">03 · Hexagonal Separation</span>
              <h2 class="h4 fw-bold mb-2">Declare topology. Write only the delta.</h2>
              <p class="pl-ink-secondary mb-0">
                4 backend primitives and 4 UI primitives express structural topology in Draft 2020-12 validated YAML, while bespoke business logic stays in pure, compiler-checked <code class="pl-site-inline-code">HookId</code> functions — with zero expression languages in YAML.
              </p>
            </div>
          </div>
          <div class="col-12 col-lg-6">
            <div class="pl-jq-glow-card h-100 p-4">
              <span class="pl-jq-chip pl-jq-chip-green mb-2">04 · 35 / 35 Portability</span>
              <h2 class="h4 fw-bold mb-2">Why small contracts make AI reliable</h2>
              <p class="pl-ink-secondary mb-0">
                Static schema validation prevents hallucinated wiring, enables unchanged contracts across 5 backends × 7 client substrates (including the 5-backend Shared-DB Olympic Relay), and synthesizes Layer-0, FSM, and WCAG 4.5:1 verification.
              </p>
            </div>
          </div>
        </div>

        <div class="card p-4">
          <h2 class="h4 fw-bold mb-3">The Five Laws of Portloom</h2>
          <div class="row g-3">
            @for (law of laws; track law.num) {
              <div class="col-12 col-md-6 col-xl-4">
                <div class="pl-jq-subcard h-100 p-3">
                  <div class="small font-monospace pl-ink-accent mb-1">{{ law.num }}</div>
                  <div class="fw-semibold mb-1">{{ law.title }}</div>
                  <div class="small pl-ink-secondary">{{ law.body }}</div>
                </div>
              </div>
            }
          </div>
        </div>
      </section>
    }
  `,
})
export class ManifestoEssayComponent {
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly laws = FIVE_LAWS;
  private readonly router = inject(Router);

  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route);
  }
}
