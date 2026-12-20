import {
  computed,
  defineComponent,
  h,
  inject,
  markRaw,
  onBeforeUnmount,
  provide,
  reactive,
  ref,
  shallowRef,
  watch,
  type Component,
  type InjectionKey,
  type PropType,
} from 'vue';
import {
  humanizeIdentifier,
  type CompiledUiManifest,
  type FlowUxHint,
  type PortloomClient,
  type Reaction,
  type SemanticTone,
  type SessionState,
  type WorkspacePageMeta,
} from '@portloom/client-core';
import type {
  EffectHookFn,
  I18nTranslator,
  MarkdownContentLoader,
} from './reaction-runner.js';
import {
  PortloomRouterKey,
  evaluateRouteGuard,
  matchPortloomRoute,
  parseUrl,
  type PortloomRouterState,
} from './router.js';
import {
  WidgetKitProvider,
  type ToastMessage,
  type WidgetKit,
} from './widget-kit.js';
import { bootstrapWidgetKit } from './bootstrap/index.js';

export interface CustomBlockProps {
  onAction?: (actionKey: string, payload?: Record<string, unknown>) => Promise<boolean>;
  [key: string]: unknown;
}

export interface CustomHookRegistry {
  blocks?: Record<string, Component>;
  fields?: Record<string, Component>;
  effects?: Record<string, EffectHookFn>;
}

export interface PortloomRuntimeConfig {
  client: PortloomClient;
  i18n?: I18nTranslator;
  contentLoader?: MarkdownContentLoader;
  customHooks?: CustomHookRegistry;
  brandLabel?: string;
  widgetKit?: WidgetKit;
}

export function defaultTranslator(key: string): string {
  const leaf = key.split('.').pop() ?? key;
  return humanizeIdentifier(leaf);
}

const defaultContentLoader: MarkdownContentLoader = (refStr) =>
  `Content asset not configured: ${refStr}`;

export interface PortloomSessionApi {
  readonly session: SessionState;
  readonly authenticated: boolean;
  readonly actor: SessionState['actor'];
  readonly scopes: string[];
  hasScope: (scope: string) => boolean;
  establish: (payload: unknown) => SessionState;
  clear: () => SessionState;
}

export interface PortloomToastApi {
  readonly toasts: ToastMessage[];
  show: (message: string, tone?: SemanticTone, autoDismissMs?: number, key?: string) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

export interface PortloomPageHost {
  readonly pageKey: string;
  readonly pageContext: Record<string, unknown>;
  readonly currentState?: string;
  readonly workspaceMeta?: WorkspacePageMeta;
  readonly flowUx: Record<string, FlowUxHint>;
  readonly loading: boolean;
  readonly error?: string;
  readonly returnUrl?: string;
  readonly refreshTick: number;
  runReaction: (reaction: Reaction | undefined, responseData: unknown) => Promise<void>;
  setState: (stateName: string) => void;
  openDialog: (dialogKey: string) => void;
  closeDialog: () => void;
  refreshData: () => void;
  navigate: (route: string) => void;
}

export interface PortloomRuntimeContextValue {
  readonly client: PortloomClient;
  readonly manifest: CompiledUiManifest;
  readonly i18n: I18nTranslator;
  readonly contentLoader: MarkdownContentLoader;
  readonly customHooks: CustomHookRegistry;
  readonly brandLabel: string;
}

export const PortloomRuntimeKey: InjectionKey<PortloomRuntimeContextValue> =
  Symbol('PortloomRuntime');
export const PortloomSessionKey: InjectionKey<PortloomSessionApi> = Symbol('PortloomSession');
export const PortloomToastKey: InjectionKey<PortloomToastApi> = Symbol('PortloomToast');
export const PortloomPageHostKey: InjectionKey<PortloomPageHost> = Symbol('PortloomPageHost');

function readBrowserUrl(): string {
  if (typeof globalThis.window === 'undefined') {
    return '/';
  }
  return `${globalThis.window.location.pathname}${globalThis.window.location.search}`;
}

export const PortloomProvider = defineComponent({
  name: 'PortloomProvider',
  props: {
    client: {
      type: Object as PropType<PortloomClient>,
      required: true,
    },
    i18n: {
      type: Function as PropType<I18nTranslator>,
      default: undefined,
    },
    contentLoader: {
      type: Function as PropType<MarkdownContentLoader>,
      default: undefined,
    },
    customHooks: {
      type: Object as PropType<CustomHookRegistry>,
      default: undefined,
    },
    brandLabel: {
      type: String,
      default: 'Portloom',
    },
    widgetKit: {
      type: Object as PropType<WidgetKit>,
      default: undefined,
    },
    /** Optional initial URL used in memory-router mode (e.g., tests or SSR). */
    initialUrl: {
      type: String,
      default: undefined,
    },
    /** Forces memory routing instead of syncing with `window.history`. */
    memoryRouting: {
      type: Boolean,
      default: false,
    },
  },
  setup(props, { slots }) {
    const useMemory = computed(
      () =>
        props.memoryRouting ||
        props.initialUrl !== undefined ||
        typeof globalThis.window === 'undefined',
    );

    const sessionRef = shallowRef<SessionState>(props.client.getSession());

    watch(
      () => props.client,
      (client, _prev, onCleanup) => {
        sessionRef.value = client.getSession();
        const unsubscribe = client.onSessionChange((next) => {
          sessionRef.value = next;
        });
        onCleanup(() => {
          unsubscribe();
        });
      },
      { immediate: true },
    );

    const toastsRef = ref<ToastMessage[]>([]);
    let toastCounter = 0;
    const toastTimers = new Set<ReturnType<typeof setTimeout>>();

    onBeforeUnmount(() => {
      for (const timer of toastTimers) {
        clearTimeout(timer);
      }
      toastTimers.clear();
    });

    const dismissToast = (id: string) => {
      toastsRef.value = toastsRef.value.filter((t) => t.id !== id);
    };

    const showToast = (
      message: string,
      tone: SemanticTone = 'success',
      autoDismissMs = 4500,
      key?: string,
    ): string => {
      toastCounter += 1;
      const id = `toast-${toastCounter}`;
      toastsRef.value = [...toastsRef.value, { id, message, tone, key }];
      if (autoDismissMs > 0 && typeof setTimeout === 'function') {
        const timer = setTimeout(() => {
          toastTimers.delete(timer);
          toastsRef.value = toastsRef.value.filter((t) => t.id !== id);
        }, autoDismissMs);
        toastTimers.add(timer);
      }
      return id;
    };

    const clearToasts = () => {
      toastsRef.value = [];
    };

    const toastApi: PortloomToastApi = reactive({
      toasts: computed(() => toastsRef.value),
      show: showToast,
      dismiss: dismissToast,
      clear: clearToasts,
    });

    const sessionApi: PortloomSessionApi = reactive({
      session: computed(() => sessionRef.value),
      authenticated: computed(() => sessionRef.value.authenticated),
      actor: computed(() => sessionRef.value.actor),
      scopes: computed(() => sessionRef.value.scopes),
      hasScope: (scope: string) =>
        sessionRef.value.scopes.includes(scope) || sessionRef.value.scopes.includes('*'),
      establish: (payload: unknown) => props.client.establishSession(payload),
      clear: () => props.client.clearSession(),
    });

    const currentUrl = ref<string>(
      props.initialUrl ??
        (useMemory.value ? props.client.manifest.defaultRoute || '/' : readBrowserUrl()),
    );

    const navigate = (to: string, options?: { replace?: boolean }) => {
      const normalized = to.startsWith('/') ? to : `/${to}`;
      if (!useMemory.value && typeof globalThis.window !== 'undefined') {
        const current = readBrowserUrl();
        if (current !== normalized) {
          if (options?.replace) {
            globalThis.window.history.replaceState(null, '', normalized);
          } else {
            globalThis.window.history.pushState(null, '', normalized);
          }
        }
      }
      currentUrl.value = normalized;
    };

    watch(
      useMemory,
      (mem, _prev, onCleanup) => {
        if (mem || typeof globalThis.window === 'undefined') {
          return;
        }
        const handlePopState = () => {
          currentUrl.value = readBrowserUrl();
        };
        globalThis.window.addEventListener('popstate', handlePopState);
        onCleanup(() => {
          globalThis.window.removeEventListener('popstate', handlePopState);
        });
      },
      { immediate: true },
    );

    const parsed = computed(() => parseUrl(currentUrl.value));
    const fullPath = computed(() => `${parsed.value.pathname}${parsed.value.search}`);
    const match = computed(() =>
      matchPortloomRoute(props.client.manifest, parsed.value.pathname),
    );

    const guardRedirect = computed(() => {
      const manifest = props.client.manifest;
      if (!match.value) {
        return manifest.defaultRoute || '/';
      }
      const guard = evaluateRouteGuard(
        manifest,
        match.value.page,
        sessionRef.value,
        fullPath.value,
      );
      return guard.allow ? undefined : guard.redirectTo;
    });

    watch(
      [guardRedirect, fullPath],
      ([redirect, current]) => {
        if (redirect && redirect !== current) {
          navigate(redirect, { replace: true });
        }
      },
      { immediate: true },
    );

    const routerState: PortloomRouterState = reactive({
      pathname: computed(() => parsed.value.pathname),
      search: computed(() => parsed.value.search),
      fullPath: computed(() => fullPath.value),
      params: computed(() => match.value?.params ?? {}),
      queryParams: computed(() => parsed.value.queryParams),
      returnUrl: computed(() => parsed.value.queryParams.returnUrl),
      pageKey: computed(() => (guardRedirect.value ? undefined : match.value?.pageKey)),
      navigate,
    });

    const runtimeValue: PortloomRuntimeContextValue = {
      get client() {
        return markRaw(props.client);
      },
      get manifest() {
        return props.client.manifest;
      },
      get i18n() {
        return props.i18n ?? defaultTranslator;
      },
      get contentLoader() {
        return props.contentLoader ?? defaultContentLoader;
      },
      get customHooks() {
        return props.customHooks ?? {};
      },
      get brandLabel() {
        return props.brandLabel;
      },
    };

    provide(PortloomRuntimeKey, runtimeValue);
    provide(PortloomSessionKey, sessionApi);
    provide(PortloomToastKey, toastApi);
    provide(PortloomRouterKey, routerState);

    return () =>
      h(
        WidgetKitProvider,
        { kit: markRaw(props.widgetKit ?? bootstrapWidgetKit) },
        { default: () => slots.default?.() },
      );
  },
});

export function usePortloomRuntime(): PortloomRuntimeContextValue {
  const ctx = inject(PortloomRuntimeKey);
  if (!ctx) {
    throw new Error('Portloom hooks must be used inside <PortloomProvider>.');
  }
  return ctx;
}

export function usePortloomClient(): PortloomClient {
  return usePortloomRuntime().client;
}

export function usePortloomManifest(): CompiledUiManifest {
  return usePortloomRuntime().manifest;
}

export function usePortloomI18n(): I18nTranslator {
  return usePortloomRuntime().i18n;
}

export function usePortloomSession(): PortloomSessionApi {
  const ctx = inject(PortloomSessionKey);
  if (!ctx) {
    throw new Error('usePortloomSession must be used inside <PortloomProvider>.');
  }
  return ctx;
}

export function usePortloomToast(): PortloomToastApi {
  const ctx = inject(PortloomToastKey);
  if (!ctx) {
    throw new Error('usePortloomToast must be used inside <PortloomProvider>.');
  }
  return ctx;
}

export function usePortloomPageHost(): PortloomPageHost | null {
  return inject(PortloomPageHostKey, null);
}
