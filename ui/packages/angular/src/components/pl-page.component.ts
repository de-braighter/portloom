import { NgComponentOutlet } from '@angular/common';
import {
  Component,
  computed,
  effect,
  forwardRef,
  inject,
  input,
  signal,
  untracked,
  type OnDestroy,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import {
  evaluateConditionRule,
  getPathValue,
  type Block,
  type DialogDefinition,
  type FlowUxHint,
  type LiveSubscription,
  type NavigationItem,
  type PageDefinition,
  type Reaction,
  type WorkspacePageMeta,
} from '@portloom/client-core';
import { executeReaction } from '../reaction-runner.js';
import {
  PORTLOOM_BRAND_LABEL,
  PORTLOOM_CLIENT,
  PORTLOOM_CUSTOM_HOOKS,
  PORTLOOM_I18N,
  PORTLOOM_MANIFEST,
  PortloomSessionService,
  PortloomToastService,
} from '../runtime.js';
import {
  WIDGET_KIT,
  type DialogWidgetInputs,
  type NavWidgetInputs,
  type ResolvedNavItem,
  type ShellWidgetInputs,
  type ToastWidgetInputs,
} from '../widget-kit.js';
import { PL_PAGE_HOST, type PlPageHost } from './page-host.js';
import { PlBlockComponent } from './pl-block.component.js';

@Component({
  selector: 'pl-page',
  standalone: true,
  imports: [NgComponentOutlet, PlBlockComponent],
  providers: [{ provide: PL_PAGE_HOST, useExisting: forwardRef(() => PlPageComponent) }],
  template: `
    <ng-template #navTpl>
      <ng-container
        [ngComponentOutlet]="widgetKit.nav"
        [ngComponentOutletInputs]="navInputs()"
      />
    </ng-template>

    <ng-template #showcaseTpl>
      @for (blk of showcaseBlocks(); track $index) {
        <pl-block [block]="blk" [pageContext]="pageContext()" />
      }
    </ng-template>

    <ng-template #mainTpl>
      @for (blk of mainBlocks(); track $index) {
        <pl-block [block]="blk" [pageContext]="pageContext()" />
      }
    </ng-template>

    <ng-template #slotTpl let-slotName>
      @for (blk of blocksForSlot(slotName); track $index) {
        <pl-block [block]="blk" [pageContext]="pageContext()" />
      }
    </ng-template>

    <ng-template #overlaysTpl>
      @if (activeDialog(); as dlg) {
        <ng-template #namedDialogTpl>
          @for (blk of dlg.blocks; track $index) {
            <pl-block [block]="blk" [pageContext]="pageContext()" />
          }
        </ng-template>
        <ng-container
          [ngComponentOutlet]="widgetKit.dialog"
          [ngComponentOutletInputs]="dialogInputs(dlg, namedDialogTpl)"
        />
      }
      <ng-container
        [ngComponentOutlet]="widgetKit.toast"
        [ngComponentOutletInputs]="toastInputs()"
      />
    </ng-template>

    @if (pageDef(); as pg) {
      <ng-container
        [ngComponentOutlet]="widgetKit.shell"
        [ngComponentOutletInputs]="shellInputs(pg, navTpl, showcaseTpl, mainTpl, overlaysTpl, slotTpl)"
      />
    }
  `,
})
export class PlPageComponent implements PlPageHost, OnDestroy {
  readonly pageKeyInput = input<string | undefined>(undefined, { alias: 'pageKey' });

  protected readonly widgetKit = inject(WIDGET_KIT);
  private readonly manifest = inject(PORTLOOM_MANIFEST);
  private readonly client = inject(PORTLOOM_CLIENT);
  private readonly i18n = inject(PORTLOOM_I18N);
  private readonly customHooks = inject(PORTLOOM_CUSTOM_HOOKS);
  private readonly brandLabel = inject(PORTLOOM_BRAND_LABEL);
  private readonly session = inject(PortloomSessionService);
  private readonly toast = inject(PortloomToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  private readonly routePageKey = signal<string | undefined>(undefined);
  private readonly routeParams = signal<Record<string, string>>({});
  readonly returnUrl = signal<string | undefined>(undefined);
  private readonly loadedSlots = signal<Record<string, unknown>>({});
  readonly currentState = signal<string | undefined>(undefined);
  private readonly openDialogKey = signal<string | undefined>(undefined);
  readonly loading = signal(false);
  readonly error = signal<string | undefined>(undefined);
  readonly refreshTick = signal(0);
  private liveSub: LiveSubscription | undefined;

  readonly pageKey = computed(() => this.pageKeyInput() ?? this.routePageKey() ?? '');

  readonly pageDef = computed<PageDefinition | undefined>(() => {
    const key = this.pageKey();
    return key ? this.manifest.pages[key] : undefined;
  });

  readonly workspaceMeta = computed<WorkspacePageMeta | undefined>(() => {
    const key = this.pageKey();
    return key ? this.manifest.workspaceMetaByPage[key] : undefined;
  });

  readonly flowUx = computed<Record<string, FlowUxHint>>(
    () => this.workspaceMeta()?.flowUx ?? {},
  );

  readonly pageContext = computed<Record<string, unknown>>(() => {
    const slots = this.loadedSlots();
    return {
      ...slots,
      $self: slots['self'] ?? {},
      $params: this.routeParams(),
      $context: {
        authenticated: this.session.authenticated(),
        actor: this.session.actor(),
        scopes: this.session.scopes(),
      },
    };
  });

  protected readonly visibleBlocks = computed<Block[]>(() => {
    const page = this.pageDef();
    if (!page) {
      return [];
    }
    const state = this.currentState();
    const ctx = this.pageContext();
    return page.blocks.filter((blk) => {
      if (blk.inStates && state && !blk.inStates.includes(state)) {
        return false;
      }
      if (blk.visibleWhen && !evaluateConditionRule(blk.visibleWhen, ctx)) {
        return false;
      }
      return true;
    });
  });

  protected readonly showcaseBlocks = computed(() =>
    this.visibleBlocks().filter((b) => b.slot === 'showcase'),
  );

  protected readonly mainBlocks = computed(() =>
    this.visibleBlocks().filter((b) => !b.slot || b.slot === 'main'),
  );

  protected readonly slotNames = computed<string[]>(() => {
    const names = new Set<string>();
    for (const blk of this.visibleBlocks()) {
      names.add(blk.slot ?? 'main');
    }
    return [...names];
  });

  protected blocksForSlot(slotName: string): Block[] {
    return this.visibleBlocks().filter((b) => (b.slot ?? 'main') === slotName);
  }

  protected readonly activeDialog = computed<DialogDefinition | undefined>(() => {
    const key = this.openDialogKey();
    return key ? this.pageDef()?.dialogs?.[key] : undefined;
  });

  protected readonly navInputs = computed<NavWidgetInputs>(() => {
    const currentUrl = this.router.url.split('?')[0] ?? '/';
    const mapNav = (items: NavigationItem[]): ResolvedNavItem[] =>
      items
        .filter((item) => !item.requiredScope || this.session.hasScope(item.requiredScope))
        .map((item) => ({
          label: this.i18n(item.labelKey),
          icon: item.icon,
          to: item.to,
          active: Boolean(item.to && (currentUrl === item.to || currentUrl.startsWith(`${item.to}/`))),
          children: item.children ? mapNav(item.children) : undefined,
        }));

    const actor = this.session.actor();
    const actorLabel = actor?.displayName ?? actor?.email ?? actor?.userId;

    return {
      items: mapNav(this.manifest.navigation),
      authenticated: this.session.authenticated(),
      actorLabel,
      brandLabel: this.brandLabel,
      onNavigate: (to) => this.navigate(to),
      onLogout: () => {
        this.session.clear();
        this.navigate(this.manifest.unauthenticatedRoute);
      },
    };
  });

  protected readonly toastInputs = computed<ToastWidgetInputs>(() => ({
    toasts: this.toast.toasts(),
    onDismiss: (id) => this.toast.dismiss(id),
  }));

  constructor() {
    this.route.data.subscribe((data) => {
      const key = data['portloomPageKey'] as string | undefined;
      if (key) {
        this.routePageKey.set(key);
      }
    });

    this.route.paramMap.subscribe((pm) => {
      const params: Record<string, string> = {};
      for (const k of pm.keys) {
        const val = pm.get(k);
        if (val !== null) {
          params[k] = val;
        }
      }
      this.routeParams.set(params);
    });

    this.route.queryParamMap.subscribe((qm) => {
      this.returnUrl.set(qm.get('returnUrl') ?? undefined);
    });

    effect(() => {
      const page = this.pageDef();
      if (page?.states) {
        untracked(() => this.currentState.set(page.states!.initial));
      } else {
        untracked(() => this.currentState.set(undefined));
      }
    });

    effect(() => {
      const page = this.pageDef();
      const params = this.routeParams();
      this.refreshTick();
      if (!page?.load) {
        untracked(() => {
          this.loadedSlots.set({});
          this.loading.set(false);
          this.error.set(undefined);
        });
        return;
      }
      untracked(() => void this.loadSlots(page, params));
    });

    effect(() => {
      const page = this.pageDef();
      this.liveSub?.unsubscribe();
      const liveEntries = Object.entries(page?.load ?? {}).filter(([, s]) => s.liveRefresh);
      if (liveEntries.length > 0) {
        const topics = liveEntries.map(([, s]) => {
          try {
            return this.client.getOperation(s.operationId).responseSchemaName ?? s.operationId;
          } catch {
            return s.operationId;
          }
        });
        this.liveSub = this.client.subscribeLive([...topics, '*'], () => {
          this.refreshData();
        });
      }
    });
  }

  ngOnDestroy(): void {
    this.liveSub?.unsubscribe();
  }

  protected shellInputs(
    page: PageDefinition,
    navTemplate: ShellWidgetInputs['navTemplate'],
    showcaseTemplate: ShellWidgetInputs['showcaseTemplate'],
    mainTemplate: ShellWidgetInputs['mainTemplate'],
    overlaysTemplate: ShellWidgetInputs['overlaysTemplate'],
    slotTemplate: ShellWidgetInputs['slotTemplate'],
  ): ShellWidgetInputs {
    return {
      shell: page.shell ?? 'app-workspace',
      pageKey: this.pageKey() || undefined,
      pageState: this.currentState(),
      title: page.titleKey ? this.i18n(page.titleKey) : undefined,
      navTemplate,
      showcaseTemplate,
      mainTemplate,
      overlaysTemplate,
      slotNames: this.slotNames(),
      slotTemplate,
    };
  }

  protected dialogInputs(
    dlg: DialogDefinition,
    contentTemplate: DialogWidgetInputs['contentTemplate'],
  ): DialogWidgetInputs {
    return {
      open: true,
      dialogId: this.openDialogKey(),
      dialogRole: 'dialog',
      title: dlg.titleKey ? this.i18n(dlg.titleKey) : undefined,
      presentation: dlg.presentation ?? 'modal',
      contentTemplate,
      onClose: () => this.closeDialog(),
    };
  }

  setState(stateName: string): void {
    this.currentState.set(stateName);
  }

  openDialog(dialogKey: string): void {
    this.openDialogKey.set(dialogKey);
  }

  closeDialog(): void {
    this.openDialogKey.set(undefined);
  }

  refreshData(): void {
    this.refreshTick.update((n) => n + 1);
  }

  navigate(route: string): void {
    void this.router.navigateByUrl(route);
  }

  async runReaction(reaction: Reaction | undefined, responseData: unknown): Promise<void> {
    await executeReaction(reaction, responseData, {
      pageContext: this.pageContext(),
      returnUrl: this.returnUrl(),
      i18n: this.i18n,
      customHooks: this.customHooks,
      establishSession: (payload) => this.session.establish(payload),
      clearSession: () => this.session.clear(),
      refreshData: () => this.refreshData(),
      setState: (st) => this.setState(st),
      openDialog: (key) => this.openDialog(key),
      closeDialog: () => this.closeDialog(),
      showToast: (msg, tone, key) => this.toast.show(msg, tone, 4500, key),
      navigate: (target) => this.navigate(target),
    });
  }

  private async loadSlots(page: PageDefinition, params: Record<string, string>): Promise<void> {
    this.loading.set(true);
    this.error.set(undefined);
    const nextSlots: Record<string, unknown> = {};
    const evalCtx = {
      $params: params,
      $context: {
        authenticated: this.session.authenticated(),
        actor: this.session.actor(),
        scopes: this.session.scopes(),
      },
    };

    try {
      await Promise.all(
        Object.entries(page.load ?? {}).map(async ([slotName, slot]) => {
          const pathParams: Record<string, string> = {};
          for (const [paramName, dataPath] of Object.entries(slot.params ?? {})) {
            const val = getPathValue(evalCtx, dataPath);
            if (val !== undefined && val !== null) {
              pathParams[paramName] = String(val);
            }
          }
          try {
            const res = await this.client.invoke(slot.operationId, {
              pathParams: Object.keys(pathParams).length > 0 ? pathParams : undefined,
            });
            nextSlots[slotName] = res.data;
          } catch (err) {
            if (slot.required !== false) {
              throw err;
            }
          }
        }),
      );
      this.loadedSlots.set(nextSlots);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Failed to load page data.');
    } finally {
      this.loading.set(false);
    }
  }
}
