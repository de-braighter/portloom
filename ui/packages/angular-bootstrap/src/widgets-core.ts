import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  viewChild,
  type TemplateRef,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type {
  ContentVariant,
  DialogPresentation,
  SemanticTone,
} from '@portloom/client-core';
import type {
  KpiMetricView,
  ResolvedLinkItem,
  ResolvedNavItem,
  ToastMessage,
} from '@portloom/angular';
import { parseFaqMarkdown, renderSafeMarkdown } from './markdown.js';
import { bsButtonClass, bsTone } from './tone.js';

@Component({
  selector: 'pl-bs-badge',
  standalone: true,
  template: `<span [class]="badgeClass()" [attr.data-pl-tone]="tone()">{{ label() }}</span>`,
})
export class BsBadgeComponent {
  readonly label = input.required<string>();
  readonly tone = input<SemanticTone>('neutral');
  protected readonly badgeClass = computed(() => `badge rounded-pill text-bg-${bsTone(this.tone())}`);
}

@Component({
  selector: 'pl-bs-button',
  standalone: true,
  template: `
    <button
      [type]="type()"
      [class]="buttonClass()"
      [disabled]="disabled() || loading()"
      [title]="blockedReason() || null"
      [attr.data-pl-operation]="operationId() || null"
      [attr.data-pl-tone]="tone()"
      [attr.data-pl-confirm]="confirmRole() || null"
      [attr.data-pl-blocked-reason]="blockedReason() || null"
      (click)="handleClick()"
    >
      @if (loading()) {
        <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
      }
      {{ label() }}
      @if (shortcut()) {
        <kbd class="ms-2 pl-jq-kbd">{{ shortcut() }}</kbd>
      }
      @if (blockedReason()) {
        <span class="ms-2 small fw-normal">· {{ blockedReason() }}</span>
      }
    </button>
  `,
})
export class BsButtonComponent {
  readonly label = input.required<string>();
  readonly tone = input<SemanticTone>('primary');
  readonly variant = input<'solid' | 'outline' | 'link'>('solid');
  readonly type = input<'button' | 'submit'>('button');
  readonly disabled = input(false);
  readonly loading = input(false);
  readonly shortcut = input<string | undefined>(undefined);
  readonly blockedReason = input<string | undefined>(undefined);
  readonly operationId = input<string | undefined>(undefined);
  readonly confirmRole = input<'accept' | 'dismiss' | undefined>(undefined);
  readonly onClick = input<(() => void) | undefined>(undefined);

  protected readonly buttonClass = computed(() => bsButtonClass(this.tone(), this.variant()));

  protected handleClick(): void {
    if (this.type() !== 'submit') {
      this.onClick()?.();
    }
  }
}

@Component({
  selector: 'pl-bs-dialog',
  standalone: true,
  imports: [NgTemplateOutlet],
  template: `
    <dialog
      #dlg
      class="pl-bs-dialog"
      [class.pl-bs-drawer]="presentation() === 'drawer'"
      [attr.data-pl-dialog]="dialogId() || 'modal'"
      [attr.role]="dialogRole()"
      [attr.aria-label]="title() || 'Dialog'"
      (cancel)="handleCancel($event)"
      (click)="handleBackdropClick($event)"
    >
      <div class="d-flex align-items-center justify-content-between px-4 py-3 border-bottom">
        <h2 class="h5 mb-0 fw-semibold">{{ title() || 'Dialog' }}</h2>
        <button
          type="button"
          class="btn-close"
          aria-label="Close"
          (click)="onClose()()"
        ></button>
      </div>
      <div class="p-4">
        <ng-container [ngTemplateOutlet]="contentTemplate()" />
      </div>
    </dialog>
  `,
})
export class BsDialogComponent {
  readonly open = input(false);
  readonly dialogId = input<string | undefined>(undefined);
  readonly dialogRole = input<'dialog' | 'alertdialog'>('dialog');
  readonly title = input<string | undefined>(undefined);
  readonly presentation = input<DialogPresentation>('modal');
  readonly contentTemplate = input.required<TemplateRef<unknown>>();
  readonly onClose = input.required<() => void>();

  private readonly dialogRef = viewChild<ElementRef<HTMLDialogElement>>('dlg');

  constructor() {
    effect(() => {
      const el = this.dialogRef()?.nativeElement;
      if (!el) {
        return;
      }
      if (this.open()) {
        if (!el.open) {
          if (typeof el.showModal === 'function') {
            el.showModal();
          } else {
            el.setAttribute('open', '');
          }
        }
      } else if (el.open) {
        if (typeof el.close === 'function') {
          el.close();
        } else {
          el.removeAttribute('open');
        }
      }
    });
  }

  protected handleCancel(event: Event): void {
    event.preventDefault();
    this.onClose()();
  }

  protected handleBackdropClick(event: MouseEvent): void {
    const el = this.dialogRef()?.nativeElement;
    if (el && event.target === el) {
      this.onClose()();
    }
  }
}

@Component({
  selector: 'pl-bs-toast',
  standalone: true,
  template: `
    @if (toasts().length > 0) {
      <div class="toast-container position-fixed bottom-0 end-0 p-3" style="z-index: 1090">
        @for (toast of toasts(); track toast.id) {
          <div
            class="toast show align-items-center border-0 shadow mb-2"
            [class]="toastClass(toast.tone)"
            [attr.role]="toast.tone === 'danger' ? 'alert' : 'status'"
            [attr.data-pl-toast-key]="toast.key || null"
            [attr.data-pl-tone]="toast.tone"
            aria-live="polite"
          >
            <div class="d-flex">
              <div class="toast-body">{{ toast.message }}</div>
              <button
                type="button"
                class="btn-close btn-close-white me-2 m-auto"
                aria-label="Dismiss"
                (click)="onDismiss()(toast.id)"
              ></button>
            </div>
          </div>
        }
      </div>
    }
  `,
})
export class BsToastComponent {
  readonly toasts = input<ToastMessage[]>([]);
  readonly onDismiss = input.required<(id: string) => void>();

  protected toastClass(tone: SemanticTone): string {
    return `text-bg-${bsTone(tone)}`;
  }
}

@Component({
  selector: 'pl-bs-nav',
  standalone: true,
  template: `
    <nav class="d-flex flex-column h-100 p-3 text-white" aria-label="Primary navigation">
      <div class="d-flex align-items-center gap-2 mb-4 px-2">
        <span class="badge text-bg-info text-dark fw-bold">PL</span>
        <span class="fs-5 fw-semibold">{{ brandLabel() || 'Portloom' }}</span>
      </div>
      <ul class="nav nav-pills flex-column gap-1 mb-auto">
        @for (item of items(); track item.label) {
          <li class="nav-item">
            @if (item.to) {
              <button
                type="button"
                class="nav-link w-100 text-start border-0"
                [class.active]="item.active"
                [class.text-light]="!item.active"
                [attr.data-pl-nav]="item.to"
                [attr.aria-current]="item.active ? 'page' : null"
                (click)="onNavigate()(item.to)"
              >
                {{ item.label }}
              </button>
            }
          </li>
        }
      </ul>
      <div class="border-top border-secondary pt-3 mt-3 px-2">
        @if (authenticated()) {
          <div class="small text-light mb-2 text-truncate">{{ actorLabel() || 'Signed in' }}</div>
          <button
            type="button"
            class="btn btn-outline-light btn-sm w-100"
            data-pl-action="logout"
            (click)="onLogout()()"
          >
            Sign out
          </button>
        } @else {
          <button
            type="button"
            class="btn btn-outline-info btn-sm w-100"
            data-pl-nav="/login"
            (click)="onNavigate()('/login')"
          >
            Sign in
          </button>
        }
      </div>
    </nav>
  `,
})
export class BsNavComponent {
  readonly items = input<ResolvedNavItem[]>([]);
  readonly authenticated = input(false);
  readonly actorLabel = input<string | undefined>(undefined);
  readonly brandLabel = input<string | undefined>(undefined);
  readonly onNavigate = input.required<(route: string) => void>();
  readonly onLogout = input.required<() => void>();
}

@Component({
  selector: 'pl-bs-shell',
  standalone: true,
  imports: [NgTemplateOutlet],
  template: `
    @if (shell() === 'split-showcase') {
      <div class="container-fluid p-0 min-vh-100">
        <div class="row g-0 min-vh-100">
          <aside class="col-lg-7 pl-bs-showcase p-4 p-lg-5 d-flex flex-column justify-content-center" aria-label="Showcase">
            <div class="mx-auto" style="max-width: 42rem; width: 100%">
              @if (showcaseTemplate(); as sc) {
                <ng-container [ngTemplateOutlet]="sc" />
              }
            </div>
          </aside>
          <main
            class="col-lg-5 bg-body d-flex flex-column justify-content-center p-4 p-lg-5"
            [attr.data-pl-page]="pageKey() || null"
            [attr.data-pl-state]="pageState() || null"
          >
            <div class="mx-auto" style="max-width: 26rem; width: 100%">
              <ng-container [ngTemplateOutlet]="mainTemplate()" />
            </div>
          </main>
        </div>
      </div>
    } @else if (shell() === 'centered-card') {
      <div class="min-vh-100 bg-body-tertiary d-flex align-items-center justify-content-center p-4">
        <main
          class="card shadow-sm border-0"
          style="max-width: 32rem; width: 100%"
          [attr.data-pl-page]="pageKey() || null"
          [attr.data-pl-state]="pageState() || null"
        >
          <div class="card-body p-4 p-lg-5">
            <ng-container [ngTemplateOutlet]="mainTemplate()" />
          </div>
        </main>
      </div>
    } @else if (shell() === 'public-content') {
      <div class="min-vh-100 bg-body-tertiary">
        <main
          class="container py-5"
          style="max-width: 56rem"
          [attr.data-pl-page]="pageKey() || null"
          [attr.data-pl-state]="pageState() || null"
        >
          <div class="bg-body rounded-4 shadow-sm p-4 p-lg-5">
            <ng-container [ngTemplateOutlet]="mainTemplate()" />
          </div>
        </main>
      </div>
    } @else if (shell() === 'fullscreen') {
      <main
        class="min-vh-100 w-100"
        [attr.data-pl-page]="pageKey() || null"
        [attr.data-pl-state]="pageState() || null"
      >
        <ng-container [ngTemplateOutlet]="mainTemplate()" />
      </main>
    } @else if (shell() === 'studio-workbench' || shell() === 'custom.studio-workbench') {
      <div class="d-flex flex-column min-vh-100" data-pl-shell="studio-workbench">
        <div class="pl-bs-studio-navstrip" aria-label="Workspace navigation bar">
          @if (navTemplate(); as nv) {
            <ng-container [ngTemplateOutlet]="nv" />
          }
        </div>

        <div class="container-fluid px-3 px-xl-4 pt-3 pb-4 flex-grow-1 d-flex flex-column gap-4" style="max-width: 1540px">
          <header class="pl-jq-topbar-pill px-3 px-md-4 py-2 mx-auto w-100 d-flex flex-wrap align-items-center justify-content-between gap-3">
            <div class="d-flex align-items-center gap-2">
              <span class="pl-jq-orb" aria-hidden="true"></span>
              @if (title()) {
                <h1 class="h6 fw-bold mb-0 tracking-tight">{{ title() }}</h1>
              }
            </div>
            @if (hasSlot('topbar') && slotTemplate(); as st) {
              <div class="d-flex flex-wrap align-items-center gap-2 ms-auto" data-pl-slot="topbar">
                <ng-container [ngTemplateOutlet]="st" [ngTemplateOutletContext]="{ $implicit: 'topbar' }" />
              </div>
            }
          </header>

          <div class="row g-4 align-items-start flex-grow-1">
            @if (hasSlot('leftRail') && slotTemplate(); as st) {
              <aside class="col-12 col-xl-3 d-flex flex-column gap-3" data-pl-slot="leftRail" aria-label="Left rail">
                <ng-container [ngTemplateOutlet]="st" [ngTemplateOutletContext]="{ $implicit: 'leftRail' }" />
              </aside>
            }
            <main
              [class]="studioMainColClass()"
              class="d-flex flex-column gap-3"
              data-pl-slot="main"
              [attr.data-pl-page]="pageKey() || null"
              [attr.data-pl-state]="pageState() || null"
            >
              <ng-container [ngTemplateOutlet]="mainTemplate()" />
            </main>
            @if (hasSlot('rightGate') && slotTemplate(); as st) {
              <aside class="col-12 col-xl-3 d-flex flex-column gap-3" data-pl-slot="rightGate" aria-label="Right inspector">
                <ng-container [ngTemplateOutlet]="st" [ngTemplateOutletContext]="{ $implicit: 'rightGate' }" />
              </aside>
            }
          </div>

          @if (hasSlot('footer') && slotTemplate(); as st) {
            <footer class="mx-auto w-100" style="max-width: 54rem" data-pl-slot="footer">
              <ng-container [ngTemplateOutlet]="st" [ngTemplateOutletContext]="{ $implicit: 'footer' }" />
            </footer>
          }
        </div>
      </div>
    } @else {
      <div class="d-flex flex-column flex-lg-row min-vh-100 bg-body-tertiary">
        <aside class="pl-bs-sidebar flex-shrink-0" aria-label="Workspace sidebar">
          @if (navTemplate(); as nv) {
            <ng-container [ngTemplateOutlet]="nv" />
          }
        </aside>
        <main
          class="flex-grow-1 p-4 p-lg-5 overflow-auto"
          [attr.data-pl-page]="pageKey() || null"
          [attr.data-pl-state]="pageState() || null"
        >
          @if (title()) {
            <header class="d-flex align-items-center justify-content-between mb-4">
              <h1 class="h3 fw-bold mb-0">{{ title() }}</h1>
            </header>
          }
          <div class="d-flex flex-column gap-4">
            <ng-container [ngTemplateOutlet]="mainTemplate()" />
          </div>
        </main>
      </div>
    }
    @if (overlaysTemplate(); as ov) {
      <ng-container [ngTemplateOutlet]="ov" />
    }
  `,
})
export class BsShellComponent {
  readonly shell = input<string>('app-workspace');
  readonly pageKey = input<string | undefined>(undefined);
  readonly pageState = input<string | undefined>(undefined);
  readonly title = input<string | undefined>(undefined);
  readonly navTemplate = input<TemplateRef<unknown> | undefined>(undefined);
  readonly showcaseTemplate = input<TemplateRef<unknown> | undefined>(undefined);
  readonly mainTemplate = input.required<TemplateRef<unknown>>();
  readonly overlaysTemplate = input<TemplateRef<unknown> | undefined>(undefined);
  readonly slotNames = input<string[] | undefined>(undefined);
  readonly slotTemplate = input<TemplateRef<{ $implicit: string }> | undefined>(undefined);

  protected hasSlot(name: string): boolean {
    return Boolean(this.slotNames()?.includes(name));
  }

  protected readonly studioMainColClass = computed(() => {
    const hasLeft = this.hasSlot('leftRail');
    const hasRight = this.hasSlot('rightGate');
    if (hasLeft && hasRight) return 'col-12 col-xl-6';
    if (hasLeft || hasRight) return 'col-12 col-xl-9';
    return 'col-12';
  });
}

@Component({
  selector: 'pl-bs-content',
  standalone: true,
  template: `
    @if (variant() === 'hero') {
      <section class="mb-4">
        @if (media()) {
          <img
            [src]="media()!"
            [alt]="title() || ''"
            class="img-fluid rounded-3 mb-4"
            style="max-height: 220px"
          />
        }
        @if (title()) {
          <h1 class="display-6 fw-bold mb-2">{{ title() }}</h1>
        }
        @if (subtitle()) {
          <p class="lead text-body-secondary mb-0">{{ subtitle() }}</p>
        }
      </section>
    } @else if (variant() === 'prose') {
      <article class="pl-bs-prose" [innerHTML]="proseHtml()"></article>
    } @else if (variant() === 'callout') {
      <div [class]="alertClass()" role="alert">
        @if (title()) {
          <div class="fw-semibold mb-1">{{ title() }}</div>
        }
        <div>{{ text() }}</div>
      </div>
    } @else if (variant() === 'faq') {
      <section class="d-flex flex-column gap-2 my-3">
        @for (entry of faqEntries(); track entry.question) {
          <details class="pl-bs-faq border rounded-3 bg-body px-3 py-2">
            <summary class="fw-semibold py-1">{{ entry.question }}</summary>
            <div class="pt-2 text-body-secondary" [innerHTML]="entry.answerHtml"></div>
          </details>
        }
      </section>
    } @else if (variant() === 'links') {
      <nav class="d-flex flex-wrap gap-3 mt-3 pt-3 border-top" aria-label="Related links">
        @for (link of links() || []; track link.label) {
          @if (link.externalHref) {
            <a [href]="link.externalHref" target="_blank" rel="noopener noreferrer" class="link-primary small">
              {{ link.label }}
            </a>
          } @else if (link.openDialog) {
            <button type="button" class="btn btn-link btn-sm p-0" (click)="onOpenDialog()?.(link.openDialog)">
              {{ link.label }}
            </button>
          } @else if (link.to) {
            <button type="button" class="btn btn-link btn-sm p-0" [attr.data-pl-nav]="link.to" (click)="onNavigate()?.(link.to)">
              {{ link.label }}
            </button>
          }
        }
      </nav>
    }
  `,
})
export class BsContentComponent {
  readonly variant = input<ContentVariant>('prose');
  readonly title = input<string | undefined>(undefined);
  readonly subtitle = input<string | undefined>(undefined);
  readonly tone = input<SemanticTone | undefined>('info');
  readonly media = input<string | undefined>(undefined);
  readonly markdown = input<string | undefined>(undefined);
  readonly text = input<string | undefined>(undefined);
  readonly links = input<ResolvedLinkItem[] | undefined>(undefined);
  readonly onNavigate = input<((route: string) => void) | undefined>(undefined);
  readonly onOpenDialog = input<((dialogKey: string) => void) | undefined>(undefined);

  private readonly sanitizer = inject(DomSanitizer);

  protected readonly alertClass = computed(() => `alert alert-${bsTone(this.tone() ?? 'info')} mb-3`);

  protected readonly proseHtml = computed<SafeHtml>(() =>
    this.sanitizer.bypassSecurityTrustHtml(renderSafeMarkdown(this.markdown() ?? this.text())),
  );

  protected readonly faqEntries = computed(() =>
    parseFaqMarkdown(this.markdown()).map((e) => ({
      question: e.question,
      answerHtml: this.sanitizer.bypassSecurityTrustHtml(e.answerHtml),
    })),
  );
}

@Component({
  selector: 'pl-bs-kpi',
  standalone: true,
  template: `
    <section>
      @if (title()) {
        <h2 class="h5 fw-semibold mb-3">{{ title() }}</h2>
      }
      <div class="row g-3">
        @for (metric of metrics(); track metric.label) {
          <div class="col-12 col-sm-6 col-xl-3">
            <div class="card border-0 shadow-sm h-100">
              <div class="card-body">
                <div class="small text-body-secondary mb-1">{{ metric.label }}</div>
                <div class="fs-4 fw-bold">{{ metric.value }}</div>
                @if (metric.subtitle) {
                  <div class="small text-body-secondary mt-1">{{ metric.subtitle }}</div>
                }
              </div>
            </div>
          </div>
        }
      </div>
    </section>
  `,
})
export class BsKpiComponent {
  readonly title = input<string | undefined>(undefined);
  readonly metrics = input<KpiMetricView[]>([]);
}
