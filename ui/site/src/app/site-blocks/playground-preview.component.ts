import {
  Component,
  EnvironmentInjector,
  Injector,
  ViewContainerRef,
  createComponent,
  createEnvironmentInjector,
  effect,
  inject,
  signal,
  untracked,
  type ComponentRef,
  type OnDestroy,
} from '@angular/core';
import {
  ActivatedRoute,
  Router,
  convertToParamMap,
  type ParamMap,
} from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import {
  PortloomClient,
  type CompiledUiManifest,
  type OpenApiDocument,
} from '@portloom/client-core';
import {
  PORTLOOM_BRAND_LABEL,
  PORTLOOM_CLIENT,
  PORTLOOM_CONTENT_LOADER,
  PORTLOOM_CUSTOM_HOOKS,
  PORTLOOM_I18N,
  PORTLOOM_MANIFEST,
  PlPageComponent,
  PortloomSessionService,
  PortloomToastService,
  WIDGET_KIT,
} from '@portloom/angular';
import { BOOTSTRAP_WIDGET_KIT } from '@portloom/angular-bootstrap';
import {
  createPresetTranslator,
  type PlaygroundPreset,
} from './playground-presets.js';

function matchRoutePattern(
  pattern: string,
  actualPath: string,
): Record<string, string> | undefined {
  const pSegs = pattern.split('/').filter(Boolean);
  const aSegs = actualPath.split('?')[0]!.split('/').filter(Boolean);
  if (pSegs.length !== aSegs.length) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < pSegs.length; i++) {
    const p = pSegs[i]!;
    const a = aSegs[i]!;
    if (p.startsWith(':')) {
      params[p.slice(1)] = decodeURIComponent(a);
    } else if (p !== a) {
      return undefined;
    }
  }
  return params;
}

function resolvePageForUrl(
  manifest: CompiledUiManifest,
  rawUrl: string,
): { pageKey: string; params: Record<string, string> } | undefined {
  const cleanUrl = rawUrl.split('?')[0] || '/';
  for (const [pageKey, page] of Object.entries(manifest.pages)) {
    if (!page.route.includes(':') && page.route === cleanUrl) {
      return { pageKey, params: {} };
    }
  }
  for (const [pageKey, page] of Object.entries(manifest.pages)) {
    const matched = matchRoutePattern(page.route, cleanUrl);
    if (matched) {
      return { pageKey, params: matched };
    }
  }
  const fallbackKey = Object.keys(manifest.pages)[0];
  return fallbackKey ? { pageKey: fallbackKey, params: {} } : undefined;
}

@Component({
  selector: 'pl-preview-outlet',
  standalone: true,
  inputs: ['preset', 'compiled', 'openApi', 'resetVersion', 'navCommand', 'onRouteChanged'],
  template: ``,
})
export class PreviewOutletComponent implements OnDestroy {
  private readonly presetSig = signal<PlaygroundPreset | undefined>(undefined);
  private readonly compiledSig = signal<CompiledUiManifest | undefined>(undefined);
  private readonly openApiSig = signal<OpenApiDocument | undefined>(undefined);
  private readonly resetVersionSig = signal<number>(0);
  private readonly navCommandSig = signal<{ url: string; seq: number } | undefined>(undefined);

  set preset(v: PlaygroundPreset | undefined) { this.presetSig.set(v); }
  set compiled(v: CompiledUiManifest | undefined) { this.compiledSig.set(v); }
  set openApi(v: OpenApiDocument | undefined) { this.openApiSig.set(v); }
  set resetVersion(v: number) { this.resetVersionSig.set(v); }
  set navCommand(v: { url: string; seq: number } | undefined) { this.navCommandSig.set(v); }
  onRouteChanged: ((url: string) => void) | undefined;

  private readonly vcr = inject(ViewContainerRef);
  private readonly parentEnv = inject(EnvironmentInjector);

  private activeEnv: EnvironmentInjector | undefined;
  private activeComp: ComponentRef<PlPageComponent> | undefined;
  private routeData$ = new BehaviorSubject<Record<string, unknown>>({});
  private paramMap$ = new BehaviorSubject<ParamMap>(convertToParamMap({}));
  private queryParamMap$ = new BehaviorSubject<ParamMap>(convertToParamMap({}));
  private currentManifest: CompiledUiManifest | undefined;
  private currentUrl = '/';

  constructor() {
    effect(() => {
      const preset = this.presetSig();
      const compiled = this.compiledSig();
      const openApi = this.openApiSig();
      this.resetVersionSig();
      if (!preset || !compiled || !openApi) return;

      untracked(() => {
        this.currentManifest = compiled;
        const routes = Object.values(compiled.pages).map((p) => p.route);
        const startUrl = resolvePageForUrl(compiled, preset.initialRoute)
          ? preset.initialRoute
          : (routes[0] ? this.materializeRoute(routes[0], preset.id) : '/');
        this.mountIsolatedPreview(preset, compiled, openApi, startUrl);
      });
    });

    effect(() => {
      const cmd = this.navCommandSig();
      if (!cmd) return;
      untracked(() => this.navigateInternal(cmd.url));
    });
  }

  ngOnDestroy(): void {
    this.teardown();
  }

  navigateInternal(url: string): void {
    if (!this.currentManifest) return;
    const resolved = resolvePageForUrl(this.currentManifest, url);
    if (!resolved) return;
    this.currentUrl = url;
    this.onRouteChanged?.(url);
    this.routeData$.next({ portloomPageKey: resolved.pageKey });
    this.paramMap$.next(convertToParamMap(resolved.params));
    this.queryParamMap$.next(convertToParamMap({}));
    if (this.activeComp) {
      this.activeComp.setInput('pageKey', resolved.pageKey);
      this.activeComp.changeDetectorRef.detectChanges();
    }
  }

  private materializeRoute(route: string, presetId: PlaygroundPreset['id']): string {
    if (route.includes(':id')) {
      if (presetId === 'composer-studio') return route.replace(':id', 'panel-chips');
      if (presetId === 'orders-fsm') return route.replace(':id', '22222222-2222-4222-8222-222222222201');
      return route.replace(':id', 'demo-1');
    }
    return route;
  }

  private mountIsolatedPreview(
    preset: PlaygroundPreset,
    compiled: CompiledUiManifest,
    openApi: OpenApiDocument,
    initialUrl: string,
  ): void {
    this.teardown();

    const mock = preset.createMockAdapter(openApi);
    const client = new PortloomClient({
      manifest: compiled,
      openApi,
      transport: mock,
    });
    if (preset.authenticated && preset.actor) {
      client.establishSession({
        token: 'playground-demo-token',
        actor: preset.actor,
      });
    }

    const initialResolved = resolvePageForUrl(compiled, initialUrl);
    this.currentUrl = initialUrl;
    this.onRouteChanged?.(initialUrl);
    this.routeData$ = new BehaviorSubject<Record<string, unknown>>({
      portloomPageKey: initialResolved?.pageKey,
    });
    this.paramMap$ = new BehaviorSubject<ParamMap>(convertToParamMap(initialResolved?.params ?? {}));
    this.queryParamMap$ = new BehaviorSubject<ParamMap>(convertToParamMap({}));

    const self = this;
    const memoryRouter = {
      get url(): string {
        return self.currentUrl;
      },
      navigateByUrl(target: string): Promise<boolean> {
        self.navigateInternal(target);
        return Promise.resolve(true);
      },
      createUrlTree(commands: unknown[]): string {
        return String(commands[0] ?? '/');
      },
    };

    const memoryActivatedRoute = {
      data: this.routeData$.asObservable(),
      paramMap: this.paramMap$.asObservable(),
      queryParamMap: this.queryParamMap$.asObservable(),
    };

    const childEnv = createEnvironmentInjector(
      [
        { provide: PORTLOOM_CLIENT, useValue: client },
        { provide: PORTLOOM_MANIFEST, useValue: compiled },
        { provide: PORTLOOM_I18N, useValue: createPresetTranslator(preset.messages) },
        {
          provide: PORTLOOM_CONTENT_LOADER,
          useValue: (ref: string) => preset.contentAssets[ref] ?? `Content asset: ${ref}`,
        },
        {
          provide: PORTLOOM_CUSTOM_HOOKS,
          useValue: { blocks: preset.customBlocks },
        },
        { provide: PORTLOOM_BRAND_LABEL, useValue: preset.label },
        { provide: WIDGET_KIT, useValue: BOOTSTRAP_WIDGET_KIT },
        { provide: Router, useValue: memoryRouter },
        { provide: ActivatedRoute, useValue: memoryActivatedRoute },
        PortloomSessionService,
        PortloomToastService,
      ],
      this.parentEnv,
    );

    this.activeEnv = childEnv;
    this.vcr.clear();

    const compRef = createComponent(PlPageComponent, {
      environmentInjector: childEnv,
      elementInjector: Injector.create({ providers: [], parent: childEnv }),
    });
    if (initialResolved) {
      compRef.setInput('pageKey', initialResolved.pageKey);
    }
    this.vcr.insert(compRef.hostView);
    compRef.changeDetectorRef.detectChanges();
    this.activeComp = compRef;
  }

  private teardown(): void {
    this.activeComp?.destroy();
    this.activeComp = undefined;
    this.activeEnv?.destroy();
    this.activeEnv = undefined;
  }
}

@Component({
  selector: 'pl-playground-preview',
  standalone: true,
  imports: [PreviewOutletComponent],
  inputs: ['preset', 'compiled', 'openApi'],
  template: `
    <div class="pl-pg-preview-chrome">
      <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 pb-2 mb-2 border-bottom">
        <div class="d-flex flex-wrap align-items-center gap-1" role="group" aria-label="Preview routes">
          @for (r of previewRoutes(); track r) {
            <button
              type="button"
              class="btn btn-sm py-0 px-2"
              [class.btn-primary]="isRouteSelected(r)"
              [class.btn-outline-secondary]="!isRouteSelected(r)"
              (click)="requestNavigate(materializeRoute(r))"
            >
              {{ r }}
            </button>
          }
        </div>
        <div class="d-flex align-items-center gap-2">
          <span class="font-monospace small" style="color: #94a3b8">{{ activeUrl() }}</span>
          <button
            type="button"
            class="btn btn-sm btn-outline-secondary py-0 px-2"
            (click)="resetPreview()"
          >
            Reset data
          </button>
        </div>
      </div>

      <div class="pl-pg-preview-canvas rounded-3 overflow-auto" data-pl-playground-canvas="true">
        <pl-preview-outlet
          [preset]="effectivePreset()"
          [compiled]="compiledSig()"
          [openApi]="openApiSig()"
          [resetVersion]="resetTick()"
          [navCommand]="navCmd()"
          [onRouteChanged]="handleRouteChanged"
        />
      </div>
    </div>
  `,
})
export class PlaygroundPreviewComponent {
  protected readonly presetSig = signal<PlaygroundPreset | undefined>(undefined);
  protected readonly compiledSig = signal<CompiledUiManifest | undefined>(undefined);
  protected readonly openApiSig = signal<OpenApiDocument | undefined>(undefined);
  protected readonly activeUrl = signal<string>('/');
  protected readonly resetTick = signal<number>(0);
  protected readonly navCmd = signal<{ url: string; seq: number } | undefined>(undefined);
  protected readonly previewRoutes = signal<string[]>([]);
  private navSeq = 0;

  set preset(v: PlaygroundPreset) {
    this.presetSig.set(v);
    this.activeUrl.set(v.initialRoute);
  }
  set compiled(v: CompiledUiManifest) {
    this.compiledSig.set(v);
    this.previewRoutes.set(Object.values(v.pages).map((p) => p.route));
  }
  set openApi(v: OpenApiDocument) {
    this.openApiSig.set(v);
  }

  protected effectivePreset(): PlaygroundPreset | undefined {
    return this.presetSig();
  }

  protected readonly handleRouteChanged = (url: string): void => {
    this.activeUrl.set(url);
  };

  protected resetPreview(): void {
    this.resetTick.update((n) => n + 1);
  }

  protected materializeRoute(route: string): string {
    if (route.includes(':id')) {
      const id = this.presetSig()?.id;
      if (id === 'composer-studio') return route.replace(':id', 'panel-chips');
      if (id === 'orders-fsm') return route.replace(':id', '22222222-2222-4222-8222-222222222201');
      return route.replace(':id', 'demo-1');
    }
    return route;
  }

  protected isRouteSelected(routePattern: string): boolean {
    return matchRoutePattern(routePattern, this.activeUrl()) !== undefined;
  }

  protected requestNavigate(url: string): void {
    this.navSeq += 1;
    this.navCmd.set({ url, seq: this.navSeq });
  }
}
