import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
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
  PortloomRouterContext,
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
  blocks?: Record<string, ComponentType<CustomBlockProps>>;
  fields?: Record<string, ComponentType<Record<string, unknown>>>;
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

const defaultContentLoader: MarkdownContentLoader = (ref) =>
  `Content asset not configured: ${ref}`;

export interface PortloomSessionApi {
  session: SessionState;
  authenticated: boolean;
  actor: SessionState['actor'];
  scopes: string[];
  hasScope: (scope: string) => boolean;
  establish: (payload: unknown) => SessionState;
  clear: () => SessionState;
}

export interface PortloomToastApi {
  toasts: ToastMessage[];
  show: (message: string, tone?: SemanticTone, autoDismissMs?: number, key?: string) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

export interface PortloomPageHost {
  pageKey: string;
  pageContext: Record<string, unknown>;
  currentState?: string;
  workspaceMeta?: WorkspacePageMeta;
  flowUx: Record<string, FlowUxHint>;
  loading: boolean;
  error?: string;
  returnUrl?: string;
  refreshTick: number;
  runReaction: (reaction: Reaction | undefined, responseData: unknown) => Promise<void>;
  setState: (stateName: string) => void;
  openDialog: (dialogKey: string) => void;
  closeDialog: () => void;
  refreshData: () => void;
  navigate: (route: string) => void;
}

interface PortloomRuntimeContextValue {
  client: PortloomClient;
  manifest: CompiledUiManifest;
  i18n: I18nTranslator;
  contentLoader: MarkdownContentLoader;
  customHooks: CustomHookRegistry;
  brandLabel: string;
  initialLoadedSlots?: Record<string, Record<string, unknown>>;
}

const PortloomRuntimeContext = createContext<PortloomRuntimeContextValue | null>(null);
const PortloomSessionContext = createContext<PortloomSessionApi | null>(null);
const PortloomToastContext = createContext<PortloomToastApi | null>(null);
export const PortloomPageHostContext = createContext<PortloomPageHost | null>(null);

export interface PortloomProviderProps extends PortloomRuntimeConfig {
  /** Optional initial URL used in memory-router mode (e.g., tests or SSR). */
  initialUrl?: string;
  /** Forces memory routing instead of syncing with `window.history`. */
  memoryRouting?: boolean;
  /** Optional pre-resolved page load slots keyed by `pageKey` for synchronous SSR hydration. */
  initialLoadedSlots?: Record<string, Record<string, unknown>>;
  children: ReactNode;
}

function readBrowserUrl(): string {
  if (typeof globalThis.window === 'undefined') {
    return '/';
  }
  return `${globalThis.window.location.pathname}${globalThis.window.location.search}`;
}

export function PortloomProvider({
  client,
  i18n,
  contentLoader,
  customHooks,
  brandLabel = 'Portloom',
  widgetKit = bootstrapWidgetKit,
  initialUrl,
  memoryRouting = false,
  initialLoadedSlots,
  children,
}: PortloomProviderProps) {
  const manifest = client.manifest;
  const isNonHttpOrigin =
    typeof globalThis.window !== 'undefined' &&
    globalThis.window.location?.protocol !== 'http:' &&
    globalThis.window.location?.protocol !== 'https:';
  const useMemory =
    memoryRouting ||
    initialUrl !== undefined ||
    typeof globalThis.window === 'undefined' ||
    isNonHttpOrigin;

  const [session, setSession] = useState<SessionState>(() => client.getSession());
  useEffect(() => {
    setSession(client.getSession());
    return client.onSessionChange((next) => {
      setSession(next);
    });
  }, [client]);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastCounterRef = useRef(0);
  const toastTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((list) => list.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback(
    (message: string, tone: SemanticTone = 'success', autoDismissMs = 4500, key?: string) => {
      toastCounterRef.current += 1;
      const id = `toast-${toastCounterRef.current}`;
      setToasts((list) => [...list, { id, message, tone, key }]);
      if (autoDismissMs > 0 && typeof setTimeout === 'function') {
        const timer = setTimeout(() => {
          toastTimersRef.current.delete(timer);
          setToasts((list) => list.filter((t) => t.id !== id));
        }, autoDismissMs);
        toastTimersRef.current.add(timer);
      }
      return id;
    },
    [],
  );

  const clearToasts = useCallback(() => {
    setToasts([]);
  }, []);

  const toastApi = useMemo<PortloomToastApi>(
    () => ({ toasts, show: showToast, dismiss: dismissToast, clear: clearToasts }),
    [toasts, showToast, dismissToast, clearToasts],
  );

  const sessionApi = useMemo<PortloomSessionApi>(
    () => ({
      session,
      authenticated: session.authenticated,
      actor: session.actor,
      scopes: session.scopes,
      hasScope: (scope: string) =>
        session.scopes.includes(scope) || session.scopes.includes('*'),
      establish: (payload: unknown) => client.establishSession(payload),
      clear: () => client.clearSession(),
    }),
    [client, session],
  );

  const [currentUrl, setCurrentUrl] = useState<string>(() => {
    if (initialUrl !== undefined) {
      return initialUrl;
    }
    if (isNonHttpOrigin) {
      const searchSuffix = globalThis.window?.location?.search ?? '';
      return `${manifest.defaultRoute || '/'}${searchSuffix}`;
    }
    return useMemory ? manifest.defaultRoute || '/' : readBrowserUrl();
  });

  const navigate = useCallback(
    (to: string, options?: { replace?: boolean }) => {
      const normalized = to.startsWith('/') ? to : `/${to}`;
      if (!useMemory && typeof globalThis.window !== 'undefined') {
        const current = readBrowserUrl();
        if (current !== normalized) {
          try {
            if (options?.replace) {
              globalThis.window.history.replaceState(null, '', normalized);
            } else {
              globalThis.window.history.pushState(null, '', normalized);
            }
          } catch {
            // Non-HTTP origins or sandboxed frames may forbid History API mutations.
          }
        }
      }
      setCurrentUrl(normalized);
    },
    [useMemory],
  );

  useEffect(() => {
    if (useMemory || typeof globalThis.window === 'undefined') {
      return;
    }
    const handlePopState = () => {
      setCurrentUrl(readBrowserUrl());
    };
    globalThis.window.addEventListener('popstate', handlePopState);
    return () => {
      globalThis.window.removeEventListener('popstate', handlePopState);
    };
  }, [useMemory]);

  const parsed = useMemo(() => parseUrl(currentUrl), [currentUrl]);
  const fullPath = `${parsed.pathname}${parsed.search}`;
  const match = useMemo(
    () => matchPortloomRoute(manifest, parsed.pathname),
    [manifest, parsed.pathname],
  );

  const guardRedirect = useMemo(() => {
    if (!match) {
      const fallbackBase = manifest.defaultRoute || '/';
      return `${fallbackBase}${parsed.search}`;
    }
    const guard = evaluateRouteGuard(manifest, match.page, session, fullPath);
    return guard.allow ? undefined : guard.redirectTo;
  }, [manifest, match, session, fullPath, parsed.search]);

  useEffect(() => {
    if (guardRedirect && guardRedirect !== fullPath) {
      navigate(guardRedirect, { replace: true });
    }
  }, [guardRedirect, fullPath, navigate]);

  const routerState = useMemo<PortloomRouterState>(
    () => ({
      pathname: parsed.pathname,
      search: parsed.search,
      fullPath,
      params: match?.params ?? {},
      queryParams: parsed.queryParams,
      returnUrl: parsed.queryParams.returnUrl,
      pageKey: guardRedirect ? undefined : match?.pageKey,
      navigate,
    }),
    [parsed, fullPath, match, guardRedirect, navigate],
  );

  const runtimeValue = useMemo<PortloomRuntimeContextValue>(
    () => ({
      client,
      manifest,
      i18n: i18n ?? defaultTranslator,
      contentLoader: contentLoader ?? defaultContentLoader,
      customHooks: customHooks ?? {},
      brandLabel,
      initialLoadedSlots,
    }),
    [client, manifest, i18n, contentLoader, customHooks, brandLabel, initialLoadedSlots],
  );

  return (
    <PortloomRuntimeContext.Provider value={runtimeValue}>
      <PortloomSessionContext.Provider value={sessionApi}>
        <PortloomToastContext.Provider value={toastApi}>
          <PortloomRouterContext.Provider value={routerState}>
            <WidgetKitProvider kit={widgetKit}>{children}</WidgetKitProvider>
          </PortloomRouterContext.Provider>
        </PortloomToastContext.Provider>
      </PortloomSessionContext.Provider>
    </PortloomRuntimeContext.Provider>
  );
}

export function usePortloomRuntime(): PortloomRuntimeContextValue {
  const ctx = useContext(PortloomRuntimeContext);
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
  const ctx = useContext(PortloomSessionContext);
  if (!ctx) {
    throw new Error('usePortloomSession must be used inside <PortloomProvider>.');
  }
  return ctx;
}

export function usePortloomToast(): PortloomToastApi {
  const ctx = useContext(PortloomToastContext);
  if (!ctx) {
    throw new Error('usePortloomToast must be used inside <PortloomProvider>.');
  }
  return ctx;
}

export function usePortloomPageHost(): PortloomPageHost | null {
  return useContext(PortloomPageHostContext);
}
