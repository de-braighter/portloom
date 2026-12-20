import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  computed,
  inject,
  signal,
  type TemplateRef,
} from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import siteOpenApiYaml from '../../contracts/site.openapi.yaml?raw';
import siteUiYaml from '../../contracts/site.ui.portloom.yaml?raw';
import {
  activeSkinSignal,
  applySkinFromLocation,
  navigatePreservingSkin,
} from './site-skin.js';

interface NavEntry {
  label: string;
  to: string;
}

const SITE_NAV: NavEntry[] = [
  { label: 'Manifesto', to: '/manifesto' },
  { label: 'Quickstart', to: '/docs/quickstart' },
  { label: 'Primitives', to: '/docs/primitives' },
  { label: 'Stacks', to: '/docs/stacks' },
  { label: 'Reference', to: '/docs/reference' },
  { label: 'Playground', to: '/playground' },
  { label: 'Contact', to: '/contact' },
];

const DOC_NAV: NavEntry[] = [
  { label: '5-Min Quickstart', to: '/docs/quickstart' },
  { label: '4+4+Witness Primitives', to: '/docs/primitives' },
  { label: 'Polyglot Runtimes & Skinning', to: '/docs/stacks' },
  { label: 'Schema Reference', to: '/docs/reference' },
];

@Component({
  selector: 'pl-site-shell',
  standalone: true,
  imports: [NgTemplateOutlet],
  inputs: [
    'shell',
    'pageKey',
    'pageState',
    'title',
    'navTemplate',
    'showcaseTemplate',
    'mainTemplate',
    'overlaysTemplate',
    'slotNames',
    'slotTemplate',
  ],
  template: `
    <div class="d-flex flex-column min-vh-100 pl-site-root">
      <!-- Subtle Folded-Blueprint Paper Creases in Default Blueprint Mode -->
      @if (isBlueprint()) {
        <div class="pl-bp-crease-v" aria-hidden="true"></div>
        <div class="pl-bp-crease-h" aria-hidden="true"></div>
      }

      <header class="pl-site-header sticky-top">
        <div class="pl-site-container py-3 d-flex flex-wrap align-items-center justify-content-between gap-3">
          <button
            type="button"
            class="btn btn-link text-decoration-none p-0 d-flex align-items-center gap-3 pl-site-brand"
            data-pl-nav="/"
            [attr.aria-current]="isActive('/') ? 'page' : null"
            (click)="go('/')"
            aria-label="Portloom home"
          >
            @if (isBlueprint()) {
              <!-- Hand-Sketched Chalk Interwoven 4-Loop Portloom Knot Icon -->
              <svg
                width="30"
                height="30"
                viewBox="0 0 36 36"
                fill="none"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <g stroke="rgba(238, 245, 252, 0.18)" stroke-width="3.6">
                  <ellipse cx="18" cy="18" rx="13" ry="6.2" transform="rotate(45 18 18)" />
                  <ellipse cx="18" cy="18" rx="13" ry="6.2" transform="rotate(-45 18 18)" />
                </g>
                <g stroke="#f4f8fc" stroke-width="1.65" stroke-dasharray="6 1.5 10 1.8 4 1.4">
                  <ellipse cx="18" cy="18" rx="13" ry="6.2" transform="rotate(45 18 18)" />
                  <ellipse cx="18" cy="18" rx="13" ry="6.2" transform="rotate(-45 18 18)" />
                </g>
                <circle cx="18" cy="18" r="3.2" fill="#06284b" stroke="#f4f8fc" stroke-width="1.55" />
              </svg>
              <span class="pl-bp-brand-pipe" aria-hidden="true"></span>
              <span class="pl-bp-brand-wordmark">PORTLOOM</span>
            } @else {
              <span class="pl-jq-orb" aria-hidden="true"></span>
              <span class="fw-bold fs-5 text-white">Portloom</span>
              <span class="pl-jq-chip pl-jq-chip-cyan d-none d-sm-inline-flex">v1.0</span>
            }
          </button>

          <nav class="pl-site-nav d-flex flex-wrap align-items-center gap-1 gap-xl-2" aria-label="Primary navigation">
            @for (item of navItems; track item.to) {
              <button
                type="button"
                class="btn btn-sm pl-site-navlink"
                [class.active]="isActive(item.to)"
                [attr.data-pl-nav]="item.to"
                [attr.aria-current]="isActive(item.to) ? 'page' : null"
                (click)="go(item.to)"
              >
                {{ item.label }}
              </button>
            }
          </nav>

          <div class="d-flex align-items-center gap-2">
            <a
              href="/llms-full.txt"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn-sm btn-outline-secondary pl-site-header-extra"
            >
              LLMS.TXT
            </a>
            <button
              type="button"
              class="btn btn-sm btn-outline-secondary pl-site-header-extra"
              data-pl-action="inspect-site-yaml"
              (click)="openYamlModal('ui')"
            >
              SITE.YAML
            </button>
            <a
              href="https://github.com/de-braighter/portloom"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn-sm btn-outline-secondary"
              aria-label="Portloom GitHub repository"
            >
              GITHUB ↗
            </a>
          </div>
        </div>
      </header>

      @if (shellSig() === 'custom.site-home') {
        <main
          class="flex-grow-1"
          [attr.data-pl-page]="pageKeySig() || null"
          [attr.data-pl-state]="pageStateSig() || null"
        >
          <div class="pl-site-container py-4 py-lg-5 d-flex flex-column gap-5">
            @if (mainTemplateSig(); as mt) {
              <ng-container [ngTemplateOutlet]="mt" />
            }
          </div>
        </main>
      } @else if (shellSig() === 'custom.site-editorial') {
        <main
          class="flex-grow-1"
          [attr.data-pl-page]="pageKeySig() || null"
          [attr.data-pl-state]="pageStateSig() || null"
        >
          <div class="pl-site-container py-4 py-lg-5">
            <div class="card p-4 p-lg-5 shadow-sm">
              @if (mainTemplateSig(); as mt) {
                <ng-container [ngTemplateOutlet]="mt" />
              }
            </div>
          </div>
        </main>
      } @else if (shellSig() === 'custom.site-docs') {
        @if (isBlueprint()) {
          <main
            class="flex-grow-1"
            [attr.data-pl-page]="pageKeySig() || null"
            [attr.data-pl-state]="pageStateSig() || null"
          >
            <div class="pl-site-container py-4 py-lg-5 d-flex flex-column gap-4">
              @if (mainTemplateSig(); as mt) {
                <ng-container [ngTemplateOutlet]="mt" />
              }
            </div>
          </main>
        } @else {
          <div class="pl-site-container py-4 py-lg-5 flex-grow-1">
            <div class="pl-site-docs-layout">
              <aside aria-label="Documentation sections">
                <div class="card p-3 pl-site-docs-aside">
                  <div class="small text-uppercase fw-semibold mb-2 px-2 pl-ink-muted" style="letter-spacing: 0.1em">
                    Documentation
                  </div>
                  <nav class="d-flex flex-column gap-1" aria-label="Docs navigation">
                    @for (doc of docItems; track doc.to) {
                      <button
                        type="button"
                        class="btn btn-sm text-start pl-site-docnav-btn"
                        [class.active]="isActive(doc.to)"
                        [attr.data-pl-nav]="doc.to"
                        [attr.aria-current]="isActive(doc.to) ? 'page' : null"
                        (click)="go(doc.to)"
                      >
                        {{ doc.label }}
                      </button>
                    }
                  </nav>
                  <hr class="pl-site-hr my-3" />
                  <div class="px-2 d-flex flex-column gap-2">
                    <a href="https://github.com/de-braighter/portloom" target="_blank" rel="noopener noreferrer" class="small pl-site-cyan-link">
                      github.com/de-braighter/portloom ↗
                    </a>
                    <a href="/schemas/v1/x-portloom.schema.json" target="_blank" rel="noopener noreferrer" class="small pl-site-muted-link">
                      x-portloom.schema.json ↗
                    </a>
                    <a href="/schemas/v1/ui-portloom.schema.json" target="_blank" rel="noopener noreferrer" class="small pl-site-muted-link">
                      ui-portloom.schema.json ↗
                    </a>
                    <a href="/schemas/v1/e2e-portloom.schema.json" target="_blank" rel="noopener noreferrer" class="small pl-site-muted-link">
                      e2e-portloom.schema.json ↗
                    </a>
                    <a href="/schemas/v1/ui-e2e-portloom.schema.json" target="_blank" rel="noopener noreferrer" class="small pl-site-muted-link">
                      ui-e2e-portloom.schema.json ↗
                    </a>
                    <a href="/schemas/v1/resource-profile.schema.json" target="_blank" rel="noopener noreferrer" class="small pl-site-muted-link">
                      resource-profile.schema.json ↗
                    </a>
                    <a href="/llms-full.txt" target="_blank" rel="noopener noreferrer" class="small pl-site-cyan-link">
                      llms-full.txt (AI Handbook) ↗
                    </a>
                  </div>
                </div>
              </aside>
              <main
                style="min-width: 0"
                [attr.data-pl-page]="pageKeySig() || null"
                [attr.data-pl-state]="pageStateSig() || null"
              >
                <div class="card p-4 p-lg-5 shadow-sm">
                  @if (mainTemplateSig(); as mt) {
                    <ng-container [ngTemplateOutlet]="mt" />
                  }
                </div>
              </main>
            </div>
          </div>
        }
      } @else {
        <main
          class="flex-grow-1"
          [attr.data-pl-page]="pageKeySig() || null"
          [attr.data-pl-state]="pageStateSig() || null"
        >
          <div class="pl-site-container py-4">
            @if (mainTemplateSig(); as mt) {
              <ng-container [ngTemplateOutlet]="mt" />
            }
          </div>
        </main>
      }

      <footer class="pl-site-footer mt-auto">
        <div class="pl-site-container py-4 d-flex flex-column flex-md-row align-items-start align-items-md-center justify-content-between gap-3">
          <div class="d-flex flex-column gap-1">
            <div class="d-flex flex-wrap align-items-center gap-2">
              <span class="pl-jq-chip pl-jq-chip-green">Built with Portloom</span>
              <button
                type="button"
                class="btn btn-link btn-sm p-0 pl-site-cyan-link"
                (click)="openYamlModal('ui')"
              >
                view this site's own site.ui.portloom.yaml
              </button>
              <span class="pl-ink-muted">·</span>
              <button
                type="button"
                class="btn btn-link btn-sm p-0 pl-site-muted-link"
                (click)="openYamlModal('openapi')"
              >
                site.openapi.yaml
              </button>
            </div>
            <div class="small pl-ink-secondary">
              An open architecture project by
              <a
                href="https://de-braighter.cloud"
                target="_blank"
                rel="noopener noreferrer"
                class="fw-semibold pl-site-cyan-link text-decoration-none"
              >
                de-braighter
              </a>
              (<code class="pl-site-inline-code">de-braighter.cloud</code>) · Released under
              <a
                href="https://github.com/de-braighter/portloom/blob/main/LICENSE"
                target="_blank"
                rel="noopener noreferrer"
                class="pl-site-muted-link"
              >
                Apache-2.0
              </a>
            </div>
          </div>

          <div class="d-flex flex-wrap align-items-center gap-3 small">
            <button
              type="button"
              class="btn btn-link btn-sm p-0 pl-site-cyan-link"
              data-pl-nav="/contact"
              (click)="go('/contact')"
            >
              Contact Us
            </button>
            <a href="https://github.com/de-braighter/portloom" target="_blank" rel="noopener noreferrer" class="pl-site-cyan-link">
              GitHub ↗
            </a>
            <a href="/schemas/v1/ui-portloom.schema.json" target="_blank" rel="noopener noreferrer" class="pl-site-muted-link">
              Schemas v1
            </a>
            <a href="/llms.txt" target="_blank" rel="noopener noreferrer" class="pl-site-muted-link">
              llms.txt
            </a>
            <a href="/llms-full.txt" target="_blank" rel="noopener noreferrer" class="pl-site-muted-link">
              llms-full.txt
            </a>
          </div>
        </div>
      </footer>

      <dialog
        id="pl-site-yaml-dialog"
        class="pl-bs-dialog pl-site-yaml-dialog"
        role="dialog"
        aria-label="Portloom site source contracts"
        (click)="onBackdropClick($event)"
      >
        <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 px-4 py-3 border-bottom">
          <div class="d-flex align-items-center gap-2">
            <h2 class="h6 mb-0 fw-semibold">Self-Hosted Contract Source</h2>
            <div class="btn-group btn-group-sm ms-2" role="tablist" aria-label="Contract files">
              <button
                type="button"
                role="tab"
                class="btn btn-sm"
                [class.btn-primary]="activeYamlTab() === 'ui'"
                [class.btn-outline-secondary]="activeYamlTab() !== 'ui'"
                [attr.aria-selected]="activeYamlTab() === 'ui'"
                (click)="activeYamlTab.set('ui')"
              >
                site.ui.portloom.yaml
              </button>
              <button
                type="button"
                role="tab"
                class="btn btn-sm"
                [class.btn-primary]="activeYamlTab() === 'openapi'"
                [class.btn-outline-secondary]="activeYamlTab() !== 'openapi'"
                [attr.aria-selected]="activeYamlTab() === 'openapi'"
                (click)="activeYamlTab.set('openapi')"
              >
                site.openapi.yaml
              </button>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-sm btn-outline-secondary"
            aria-label="Close source dialog"
            (click)="closeYamlModal()"
          >
            Close
          </button>
        </div>
        <div class="p-3 overflow-auto" style="max-height: 72vh">
          <pre class="pl-site-pre mb-0"><code>{{ activeYamlContent() }}</code></pre>
        </div>
      </dialog>
    </div>

    @if (overlaysTemplateSig(); as ov) {
      <ng-container [ngTemplateOutlet]="ov" />
    }
  `,
})
export class SiteShellComponent {
  protected readonly shellSig = signal<string>('custom.site-home');
  protected readonly pageKeySig = signal<string | undefined>(undefined);
  protected readonly pageStateSig = signal<string | undefined>(undefined);
  protected readonly titleSig = signal<string | undefined>(undefined);
  protected readonly navTemplateSig = signal<TemplateRef<unknown> | undefined>(undefined);
  protected readonly showcaseTemplateSig = signal<TemplateRef<unknown> | undefined>(undefined);
  protected readonly mainTemplateSig = signal<TemplateRef<unknown> | undefined>(undefined);
  protected readonly overlaysTemplateSig = signal<TemplateRef<unknown> | undefined>(undefined);
  protected readonly slotNamesSig = signal<string[] | undefined>(undefined);
  protected readonly slotTemplateSig = signal<TemplateRef<{ $implicit: string }> | undefined>(undefined);

  set shell(v: string) { this.shellSig.set(v); }
  set pageKey(v: string | undefined) { this.pageKeySig.set(v); }
  set pageState(v: string | undefined) { this.pageStateSig.set(v); }
  set title(v: string | undefined) { this.titleSig.set(v); }
  set navTemplate(v: TemplateRef<unknown> | undefined) { this.navTemplateSig.set(v); }
  set showcaseTemplate(v: TemplateRef<unknown> | undefined) { this.showcaseTemplateSig.set(v); }
  set mainTemplate(v: TemplateRef<unknown> | undefined) { this.mainTemplateSig.set(v); }
  set overlaysTemplate(v: TemplateRef<unknown> | undefined) { this.overlaysTemplateSig.set(v); }
  set slotNames(v: string[] | undefined) { this.slotNamesSig.set(v); }
  set slotTemplate(v: TemplateRef<{ $implicit: string }> | undefined) { this.slotTemplateSig.set(v); }

  protected readonly navItems = SITE_NAV;
  protected readonly docItems = DOC_NAV;
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
  protected readonly activeYamlTab = signal<'ui' | 'openapi'>('ui');
  protected readonly activeYamlContent = computed(() =>
    this.activeYamlTab() === 'ui' ? siteUiYaml : siteOpenApiYaml,
  );

  private readonly router = inject(Router);
  private readonly hostEl = inject(ElementRef<HTMLElement>);

  constructor() {
    applySkinFromLocation();
    this.router.events.subscribe((ev) => {
      if (ev instanceof NavigationEnd) {
        applySkinFromLocation();
      }
    });
  }

  protected isActive(route: string): boolean {
    const current = (this.router.url || '/').split('?')[0]?.split('#')[0] || '/';
    if (route === '/') {
      return current === '/';
    }
    return current === route || current.startsWith(`${route}/`);
  }

  protected go(route: string): void {
    void navigatePreservingSkin(this.router, route).then(() => {
      if (typeof globalThis.window?.scrollTo === 'function') {
        globalThis.window.scrollTo({ top: 0, behavior: 'auto' });
      }
    });
  }

  private getDialog(): HTMLDialogElement | null {
    return this.hostEl.nativeElement.querySelector('#pl-site-yaml-dialog');
  }

  protected openYamlModal(tab: 'ui' | 'openapi'): void {
    this.activeYamlTab.set(tab);
    const dlg = this.getDialog();
    if (dlg && !dlg.open) {
      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
    }
  }

  protected closeYamlModal(): void {
    const dlg = this.getDialog();
    if (dlg?.open) {
      if (typeof dlg.close === 'function') {
        dlg.close();
      } else {
        dlg.removeAttribute('open');
      }
    }
  }

  protected onBackdropClick(event: MouseEvent): void {
    const dlg = this.getDialog();
    if (dlg && event.target === dlg) {
      this.closeYamlModal();
    }
  }
}
