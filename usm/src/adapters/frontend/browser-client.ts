import type { PrincipalContext } from "../../kernel/ports.js";
import { SkeletonMachine } from "../../kernel/skeleton-machine.js";
import type { ApplicationSkeleton } from "../../kernel/skeleton-types.js";
import {
  DeterministicContextAdapter,
  MapExtensionAdapter
} from "../common/in-memory-adapters.js";
import { GenericOpenApiFetchAdapter } from "./openapi-fetch-adapter.js";
import { ReactiveSnapshotStore } from "./reactive-snapshot-store.js";
import { SurfaceProjector } from "./surface-projector.js";
import { UrlRouterSyncAdapter } from "./url-router-adapter.js";
import { WebDomDesignSystemAdapter } from "./web-dom-design-system.js";

export interface LiveEventSourceLike {
  addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void): void;
  close(): void;
}

export interface BrowserBootOptions {
  readonly skeletonUrl?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly mountElement: HTMLElement;
  readonly initialRoute?: string;
  readonly initialPrincipal?: PrincipalContext;
  readonly getHeaders?: () => Readonly<Record<string, string>>;
  readonly locale?: string;
  readonly i18nCatalogs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly messages?: Readonly<Record<string, string>>;
  readonly shellHeaderControls?: HTMLElement;
  readonly enableLivePush?: boolean;
  readonly liveEventsUrl?: string;
  readonly eventSourceFactory?: (url: string) => LiveEventSourceLike;
}

export async function bootBrowserFrontendApp(opts: BrowserBootOptions): Promise<{
  readonly machine: SkeletonMachine;
  readonly store: ReactiveSnapshotStore;
  readonly router: UrlRouterSyncAdapter;
  readonly setPrincipal: (principal: PrincipalContext) => void;
  readonly getLocale: () => string;
  readonly setLocale: (locale: string) => void;
  readonly reloadCurrentRoute: () => Promise<void>;
  readonly dispose: () => void;
}> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const res = await fetchFn(opts.skeletonUrl ?? "/__usm/skeleton.json");
  if (!res.ok) {
    throw new Error(`Failed to fetch frontend ApplicationSkeleton: HTTP ${res.status}`);
  }
  const skeleton = (await res.json()) as ApplicationSkeleton;

  const store = new ReactiveSnapshotStore();
  const context = new DeterministicContextAdapter(
    opts.initialPrincipal ? { principal: opts.initialPrincipal } : undefined
  );
  const extensions = new MapExtensionAdapter();

  const origin = opts.baseUrl ?? globalThis.location?.origin ?? "http://127.0.0.1:8080";
  const baseUrls: Record<string, string> = {};
  for (const call of Object.values(skeleton.adapterPlans.openapiCalls ?? {})) {
    baseUrls[call.contractAlias] = origin;
  }

  let currentLocale =
    opts.locale ??
    (opts.i18nCatalogs ? Object.keys(opts.i18nCatalogs)[0] : undefined) ??
    "de";

  const resolveMessagesForLocale = (loc: string): Readonly<Record<string, string>> | undefined => {
    if (opts.i18nCatalogs && opts.i18nCatalogs[loc]) {
      return opts.messages
        ? { ...opts.messages, ...opts.i18nCatalogs[loc] }
        : opts.i18nCatalogs[loc];
    }
    return opts.messages;
  };

  const fetchAdapter = new GenericOpenApiFetchAdapter(skeleton, store, {
    baseUrls,
    getHeaders: () => ({
      "accept-language": currentLocale,
      ...(opts.getHeaders ? opts.getHeaders() : {})
    }),
    fetchImpl: fetchFn
  });

  const machine = new SkeletonMachine(skeleton, {
    store,
    uow: store,
    effects: fetchAdapter,
    context,
    extensions
  });

  const router = new UrlRouterSyncAdapter(machine, store);
  const projector = new SurfaceProjector(skeleton, store, context, extensions);

  const domAdapter = new WebDomDesignSystemAdapter({
    machine,
    store,
    projector,
    effects: fetchAdapter,
    messages: resolveMessagesForLocale(currentLocale),
    ...(opts.shellHeaderControls ? { shellHeaderControls: opts.shellHeaderControls } : {})
  });
  const unmountDom = domAdapter.mount(opts.mountElement);

  // Sync browser History API with UrlRouterSyncAdapter
  let lastPushed = "";
  const unsubHistory = store.subscribe(() => {
    const nextUrl = router.getUrl();
    if (nextUrl && nextUrl !== lastPushed && globalThis.history) {
      lastPushed = nextUrl;
      globalThis.history.pushState(null, "", `#${nextUrl}`);
    }
  });

  if (globalThis.window) {
    globalThis.window.addEventListener("hashchange", () => {
      const hashRoute = globalThis.location.hash.replace(/^#/, "") || "/orders";
      if (hashRoute !== router.getUrl()) {
        void router.navigate(hashRoute);
      }
    });
  }

  const startRoute =
    opts.initialRoute ??
    (globalThis.location?.hash ? globalThis.location.hash.replace(/^#/, "") : undefined) ??
    skeleton.adapterPlans.urlRoutes?.[0]?.pathTemplate ??
    "/";

  await router.navigate(startRoute);

  const reloadCurrentRoute = async () => {
    await router.navigate(router.getUrl());
  };

  let liveSource: LiveEventSourceLike | undefined;
  if (opts.enableLivePush !== false) {
    const eventsUrl = opts.liveEventsUrl ?? "/__usm/events";
    const globalEventSource = (globalThis as unknown as {
      readonly EventSource?: new (url: string) => LiveEventSourceLike;
    }).EventSource;
    const factory =
      opts.eventSourceFactory ??
      (typeof globalEventSource === "function"
        ? (u: string) => new globalEventSource(u)
        : undefined);
    if (factory) {
      liveSource = factory(eventsUrl);
      liveSource.addEventListener("mutation", () => {
        void reloadCurrentRoute();
      });
    }
  }

  return {
    machine,
    store,
    router,
    setPrincipal: (principal: PrincipalContext) => {
      context.setPrincipal(principal);
    },
    getLocale: () => currentLocale,
    setLocale: (locale: string) => {
      currentLocale = locale;
      domAdapter.setMessages(resolveMessagesForLocale(currentLocale));
    },
    reloadCurrentRoute,
    dispose: () => {
      liveSource?.close();
      unsubHistory();
      unmountDom();
      router.dispose();
    }
  };
}
