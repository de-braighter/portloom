import {
  Injectable,
  InjectionToken,
  computed,
  inject,
  makeEnvironmentProviders,
  signal,
  type EnvironmentProviders,
  type Type,
} from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import {
  humanizeIdentifier,
  type CompiledUiManifest,
  type PortloomClient,
  type SemanticTone,
  type SessionState,
} from '@portloom/client-core';
import type { ToastMessage } from './widget-kit.js';

export type I18nTranslator = (key: string, params?: Record<string, unknown>) => string;
export type MarkdownContentLoader = (markdownRef: string) => string | Promise<string>;

export type EffectHookFn = (
  response: unknown,
  context: Record<string, unknown>,
) => void | Promise<void>;

export interface CustomHookRegistry {
  blocks?: Record<string, Type<unknown>>;
  fields?: Record<string, Type<unknown>>;
  effects?: Record<string, EffectHookFn>;
}

export const PORTLOOM_CLIENT = new InjectionToken<PortloomClient>('PORTLOOM_CLIENT');
export const PORTLOOM_MANIFEST = new InjectionToken<CompiledUiManifest>('PORTLOOM_MANIFEST');
export const PORTLOOM_I18N = new InjectionToken<I18nTranslator>('PORTLOOM_I18N');
export const PORTLOOM_CONTENT_LOADER = new InjectionToken<MarkdownContentLoader>('PORTLOOM_CONTENT_LOADER');
export const PORTLOOM_CUSTOM_HOOKS = new InjectionToken<CustomHookRegistry>('PORTLOOM_CUSTOM_HOOKS');
export const PORTLOOM_BRAND_LABEL = new InjectionToken<string>('PORTLOOM_BRAND_LABEL');

export interface PortloomRuntimeConfig {
  client: PortloomClient;
  i18n?: I18nTranslator;
  contentLoader?: MarkdownContentLoader;
  customHooks?: CustomHookRegistry;
  brandLabel?: string;
}

export function defaultTranslator(key: string): string {
  const leaf = key.split('.').pop() ?? key;
  return humanizeIdentifier(leaf);
}

export function providePortloom(config: PortloomRuntimeConfig): EnvironmentProviders {
  return makeEnvironmentProviders([
    { provide: PORTLOOM_CLIENT, useValue: config.client },
    { provide: PORTLOOM_MANIFEST, useValue: config.client.manifest },
    { provide: PORTLOOM_I18N, useValue: config.i18n ?? defaultTranslator },
    {
      provide: PORTLOOM_CONTENT_LOADER,
      useValue: config.contentLoader ?? ((ref: string) => `Content asset not configured: ${ref}`),
    },
    { provide: PORTLOOM_CUSTOM_HOOKS, useValue: config.customHooks ?? {} },
    { provide: PORTLOOM_BRAND_LABEL, useValue: config.brandLabel ?? 'Portloom' },
  ]);
}

@Injectable({ providedIn: 'root' })
export class PortloomSessionService {
  private readonly client = inject(PORTLOOM_CLIENT);
  private readonly sessionSignal = signal<SessionState>(this.client.getSession());
  readonly session = this.sessionSignal.asReadonly();
  readonly authenticated = computed(() => this.sessionSignal().authenticated);
  readonly actor = computed(() => this.sessionSignal().actor);
  readonly scopes = computed(() => this.sessionSignal().scopes);

  constructor() {
    this.client.onSessionChange((next) => {
      this.sessionSignal.set(next);
    });
  }

  hasScope(scope: string): boolean {
    const scopes = this.sessionSignal().scopes;
    return scopes.includes(scope) || scopes.includes('*');
  }

  establish(payload: unknown): SessionState {
    return this.client.establishSession(payload);
  }

  clear(): SessionState {
    return this.client.clearSession();
  }
}

@Injectable({ providedIn: 'root' })
export class PortloomToastService {
  private readonly toastsSignal = signal<ToastMessage[]>([]);
  readonly toasts = this.toastsSignal.asReadonly();
  private counter = 0;

  show(message: string, tone: SemanticTone = 'success', autoDismissMs = 4500, key?: string): string {
    this.counter += 1;
    const id = `toast-${this.counter}`;
    this.toastsSignal.update((list) => [...list, { id, message, tone, key }]);
    if (autoDismissMs > 0 && typeof setTimeout === 'function') {
      setTimeout(() => this.dismiss(id), autoDismissMs);
    }
    return id;
  }

  dismiss(id: string): void {
    this.toastsSignal.update((list) => list.filter((t) => t.id !== id));
  }

  clear(): void {
    this.toastsSignal.set([]);
  }
}

export const portloomPageGuard: CanActivateFn = (route, state) => {
  const manifest = inject(PORTLOOM_MANIFEST);
  const session = inject(PortloomSessionService);
  const router = inject(Router);
  const pageKey = route.data['portloomPageKey'] as string | undefined;
  if (!pageKey) {
    return true;
  }
  const page = manifest.pages[pageKey];
  if (!page) {
    return true;
  }

  const access = page.access ?? 'authenticated';
  if (access === 'public') {
    return true;
  }
  if (access === 'anonymous-only') {
    if (session.authenticated()) {
      return router.createUrlTree([manifest.defaultRoute]);
    }
    return true;
  }
  // authenticated
  if (!session.authenticated()) {
    return router.createUrlTree([manifest.unauthenticatedRoute], {
      queryParams: { returnUrl: state.url },
    });
  }
  if (page.requiredScopes && page.requiredScopes.length > 0) {
    const allowed = page.requiredScopes.every((s) => session.hasScope(s));
    if (!allowed) {
      return router.createUrlTree([manifest.defaultRoute]);
    }
  }
  return true;
};
