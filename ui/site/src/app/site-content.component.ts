import { Component, computed, inject, signal } from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { Router } from '@angular/router';
import type { ContentVariant, SemanticTone } from '@portloom/client-core';
import type { ResolvedLinkItem } from '@portloom/angular';
import { bsTone, parseFaqMarkdown } from '@portloom/angular-bootstrap';
import { renderRichMarkdown } from './site-markdown.js';
import { activeSkinSignal, navigatePreservingSkin } from './site-skin.js';

@Component({
  selector: 'pl-site-content',
  standalone: true,
  inputs: [
    'variant',
    'title',
    'subtitle',
    'tone',
    'media',
    'markdown',
    'text',
    'links',
    'onNavigate',
    'onOpenDialog',
  ],
  template: `
    @if (variantSig() === 'hero') {
      <section class="pl-site-doc-hero mb-4">
        @if (isBlueprint()) {
          <div class="pl-bp-doc-kicker mb-2">
            PORTLOOM v1.0 · OPENAPI 3.1 SPECIFICATION · DE-BRAIGHTER
          </div>
          @if (titleSig()) {
            <h1 class="pl-bp-headline mb-3">{{ titleSig() }}</h1>
          }
          @if (subtitleSig()) {
            <p class="pl-bp-lead mb-0">{{ subtitleSig() }}</p>
          }
        } @else {
          <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
            <span class="pl-jq-chip pl-jq-chip-cyan">portloom v1.0</span>
            <span class="pl-jq-chip">by de-braighter</span>
          </div>
          @if (titleSig()) {
            <h1 class="display-6 fw-bold mb-3 pl-site-hero-title">{{ titleSig() }}</h1>
          }
          @if (subtitleSig()) {
            <p class="lead mb-0 pl-ink-secondary">{{ subtitleSig() }}</p>
          }
        }
      </section>
    } @else if (variantSig() === 'prose') {
      <article
        class="pl-site-prose"
        [innerHTML]="proseHtml()"
        (click)="handleProseClick($event)"
      ></article>
    } @else if (variantSig() === 'callout') {
      <div [class]="alertClass()" role="alert">
        @if (titleSig()) {
          <div class="fw-semibold mb-1">{{ titleSig() }}</div>
        }
        <div>{{ textSig() }}</div>
      </div>
    } @else if (variantSig() === 'faq') {
      <section class="d-flex flex-column gap-2 my-3">
        @for (entry of faqEntries(); track entry.question) {
          <details class="pl-bs-faq border rounded-3 bg-body px-3 py-2">
            <summary class="fw-semibold py-1">{{ entry.question }}</summary>
            <div class="pt-2 text-body-secondary" [innerHTML]="entry.answerHtml"></div>
          </details>
        }
      </section>
    } @else if (variantSig() === 'links') {
      <nav class="pl-site-related-links mt-5 pt-4 border-top d-flex flex-wrap gap-2" aria-label="Continue reading">
        @for (link of linksSig() || []; track link.label) {
          @if (link.externalHref) {
            <a
              [href]="link.externalHref"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn-outline-secondary btn-sm"
            >
              {{ link.label }} ↗
            </a>
          } @else if (link.openDialog) {
            <button
              type="button"
              class="btn btn-outline-secondary btn-sm"
              (click)="onOpenDialogSig()?.(link.openDialog)"
            >
              {{ link.label }}
            </button>
          } @else if (link.to) {
            <button
              type="button"
              class="btn btn-outline-secondary btn-sm"
              [attr.data-pl-nav]="link.to"
              (click)="onNavigateSig()?.(link.to)"
            >
              {{ link.label }}
            </button>
          }
        }
      </nav>
    }
  `,
})
export class SiteContentComponent {
  protected readonly variantSig = signal<ContentVariant>('prose');
  protected readonly titleSig = signal<string | undefined>(undefined);
  protected readonly subtitleSig = signal<string | undefined>(undefined);
  protected readonly toneSig = signal<SemanticTone | undefined>('info');
  protected readonly mediaSig = signal<string | undefined>(undefined);
  protected readonly markdownSig = signal<string | undefined>(undefined);
  protected readonly textSig = signal<string | undefined>(undefined);
  protected readonly linksSig = signal<ResolvedLinkItem[] | undefined>(undefined);
  protected readonly onNavigateSig = signal<((route: string) => void) | undefined>(undefined);
  protected readonly onOpenDialogSig = signal<((dialogKey: string) => void) | undefined>(undefined);

  set variant(v: ContentVariant) { this.variantSig.set(v ?? 'prose'); }
  set title(v: string | undefined) { this.titleSig.set(v); }
  set subtitle(v: string | undefined) { this.subtitleSig.set(v); }
  set tone(v: SemanticTone | undefined) { this.toneSig.set(v); }
  set media(v: string | undefined) { this.mediaSig.set(v); }
  set markdown(v: string | undefined) { this.markdownSig.set(v); }
  set text(v: string | undefined) { this.textSig.set(v); }
  set links(v: ResolvedLinkItem[] | undefined) { this.linksSig.set(v); }
  set onNavigate(v: ((route: string) => void) | undefined) { this.onNavigateSig.set(v); }
  set onOpenDialog(v: ((dialogKey: string) => void) | undefined) { this.onOpenDialogSig.set(v); }

  private readonly sanitizer = inject(DomSanitizer);
  private readonly router = inject(Router);
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');

  protected readonly alertClass = computed(() => `alert alert-${bsTone(this.toneSig() ?? 'info')} mb-3`);

  protected readonly proseHtml = computed<SafeHtml>(() =>
    this.sanitizer.bypassSecurityTrustHtml(renderRichMarkdown(this.markdownSig() ?? this.textSig())),
  );

  protected readonly faqEntries = computed(() =>
    parseFaqMarkdown(this.markdownSig()).map((e) => ({
      question: e.question,
      answerHtml: this.sanitizer.bypassSecurityTrustHtml(e.answerHtml),
    })),
  );

  protected handleProseClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const copyBtn = target.closest('button[data-copy-target]') as HTMLButtonElement | null;
    if (copyBtn) {
      const id = copyBtn.getAttribute('data-copy-target');
      const codeEl = id ? document.getElementById(id) : null;
      if (codeEl && globalThis.navigator?.clipboard) {
        void globalThis.navigator.clipboard.writeText(codeEl.textContent ?? '').then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1600);
        });
      }
      return;
    }

    const docLink = target.closest('a[data-pl-doc-link]') as HTMLAnchorElement | null;
    if (docLink && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const route = docLink.getAttribute('data-pl-doc-link');
      if (route && !route.startsWith('/schemas/') && !route.startsWith('/llms')) {
        event.preventDefault();
        if (this.onNavigateSig()) {
          this.onNavigateSig()!(route);
        } else {
          void navigatePreservingSkin(this.router, route);
        }
      }
    }
  }
}
