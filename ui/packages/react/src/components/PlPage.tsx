import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  evaluateConditionRule,
  getPathValue,
  type Block,
  type NavigationItem,
  type Reaction,
} from '@portloom/client-core';
import { executeReaction } from '../reaction-runner.js';
import { usePortloomRouter } from '../router.js';
import {
  PortloomPageHostContext,
  usePortloomRuntime,
  usePortloomSession,
  usePortloomToast,
  type PortloomPageHost,
} from '../runtime.js';
import {
  useWidgetKit,
  type ResolvedNavItem,
  type StepperItemView,
  type StepperView,
} from '../widget-kit.js';
import { PlBlock } from './PlBlock.js';

function buildUrlWithQueryParam(
  pathname: string,
  search: string,
  paramName: string,
  value: string,
): string {
  const sp = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  sp.set(paramName, value);
  const qs = sp.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export interface PlPageProps {
  /** Optional explicit pageKey override (used in tests or standalone embedding). */
  pageKey?: string;
  /** Optional route params override when `pageKey` is supplied explicitly. */
  routeParams?: Record<string, string>;
}

export function PlPage({ pageKey: pageKeyProp, routeParams: routeParamsProp }: PlPageProps) {
  const widgetKit = useWidgetKit();
  const { client, manifest, i18n, customHooks, brandLabel, initialLoadedSlots } =
    usePortloomRuntime();
  const session = usePortloomSession();
  const toast = usePortloomToast();
  const router = usePortloomRouter();

  const activePageKey = pageKeyProp ?? router.pageKey ?? '';
  const pageDef = activePageKey ? manifest.pages[activePageKey] : undefined;
  const workspaceMeta = activePageKey ? manifest.workspaceMetaByPage[activePageKey] : undefined;
  const flowUx = useMemo(() => workspaceMeta?.flowUx ?? {}, [workspaceMeta]);
  const params = useMemo(
    () => routeParamsProp ?? router.params,
    [routeParamsProp, router.params],
  );
  const paramsKey = useMemo(() => JSON.stringify(params), [params]);

  const resolveStateFromUrlOrInitial = useCallback(
    (def: typeof pageDef, queryParams: Record<string, string>): string | undefined => {
      if (!def?.states) {
        return undefined;
      }
      const qp = def.states.queryParam;
      const fromUrl = qp ? queryParams[qp] : undefined;
      if (fromUrl && def.states.values.includes(fromUrl)) {
        return fromUrl;
      }
      return def.states.initial;
    },
    [],
  );

  const [loadedSlots, setLoadedSlots] = useState<Record<string, unknown>>(
    () => (activePageKey ? initialLoadedSlots?.[activePageKey] : undefined) ?? {},
  );
  const [hasLoadedOnce, setHasLoadedOnce] = useState(
    () => !pageDef?.load || Boolean(activePageKey && initialLoadedSlots?.[activePageKey]),
  );
  const [currentState, setCurrentState] = useState<string | undefined>(() =>
    resolveStateFromUrlOrInitial(pageDef, router.queryParams),
  );
  const [openDialogKey, setOpenDialogKey] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [refreshTick, setRefreshTick] = useState(0);

  // Reset local page state and close open dialogs when navigating to a different page.
  const prevPageKeyRef = useRef(activePageKey);
  useEffect(() => {
    if (prevPageKeyRef.current !== activePageKey) {
      prevPageKeyRef.current = activePageKey;
      setCurrentState(resolveStateFromUrlOrInitial(pageDef, router.queryParams));
      setOpenDialogKey(undefined);
      setLoadedSlots({});
      setHasLoadedOnce(!pageDef?.load);
      setError(undefined);
    } else if (pageDef?.states && currentState === undefined) {
      setCurrentState(resolveStateFromUrlOrInitial(pageDef, router.queryParams));
    }
  }, [activePageKey, pageDef, currentState, router.queryParams, resolveStateFromUrlOrInitial]);

  // Synchronize currentState when URL query parameter changes externally (e.g. popstate Back/Forward).
  const stateQueryParam = pageDef?.states?.queryParam;
  const urlQueryStateValue = stateQueryParam ? router.queryParams[stateQueryParam] : undefined;
  useEffect(() => {
    if (!pageDef?.states || !stateQueryParam) {
      return;
    }
    if (urlQueryStateValue && pageDef.states.values.includes(urlQueryStateValue)) {
      setCurrentState((prev) => (prev === urlQueryStateValue ? prev : urlQueryStateValue));
    }
  }, [pageDef, stateQueryParam, urlQueryStateValue]);

  const sessionAuthRef = useRef({
    authenticated: session.authenticated,
    actor: session.actor,
    scopes: session.scopes,
  });
  sessionAuthRef.current = {
    authenticated: session.authenticated,
    actor: session.actor,
    scopes: session.scopes,
  };

  // Load declared data slots in parallel whenever page, route params, or refreshTick changes.
  useEffect(() => {
    if (!pageDef?.load) {
      setLoadedSlots({});
      setHasLoadedOnce(true);
      setLoading(false);
      setError(undefined);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(undefined);

    const parsedParams = JSON.parse(paramsKey) as Record<string, string>;
    const evalCtx = {
      $params: parsedParams,
      $context: sessionAuthRef.current,
    };

    const nextSlots: Record<string, unknown> = {};
    void (async () => {
      try {
        await Promise.all(
          Object.entries(pageDef.load!).map(async ([slotName, slot]) => {
            const pathParams: Record<string, string> = {};
            for (const [paramName, dataPath] of Object.entries(slot.params ?? {})) {
              const val = getPathValue(evalCtx, dataPath);
              if (val !== undefined && val !== null) {
                pathParams[paramName] = String(val);
              }
            }
            try {
              const res = await client.invoke(slot.operationId, {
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
        if (!cancelled) {
          setLoadedSlots(nextSlots);
          setHasLoadedOnce(true);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load page data.');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [client, pageDef, paramsKey, refreshTick]);

  const refreshData = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  // Subscribe to live invalidation topics for slots marked `liveRefresh`.
  useEffect(() => {
    const liveEntries = Object.entries(pageDef?.load ?? {}).filter(([, s]) => s.liveRefresh);
    if (liveEntries.length === 0) {
      return;
    }
    const topics = liveEntries.map(([, s]) => {
      try {
        return client.getOperation(s.operationId).responseSchemaName ?? s.operationId;
      } catch {
        return s.operationId;
      }
    });
    const sub = client.subscribeLive([...topics, '*'], () => {
      refreshData();
    });
    return () => {
      sub.unsubscribe();
    };
  }, [client, pageDef, refreshData]);

  const pageContext = useMemo<Record<string, unknown>>(
    () => ({
      ...loadedSlots,
      $self: loadedSlots.self ?? {},
      $params: params,
      $context: {
        authenticated: session.authenticated,
        actor: session.actor,
        scopes: session.scopes,
      },
    }),
    [loadedSlots, params, session.authenticated, session.actor, session.scopes],
  );

  const pageContextRef = useRef(pageContext);
  pageContextRef.current = pageContext;

  const returnUrlRef = useRef(router.returnUrl);
  returnUrlRef.current = router.returnUrl;

  const openDialog = useCallback((dialogKey: string) => {
    setOpenDialogKey(dialogKey);
  }, []);

  const closeDialog = useCallback(() => {
    setOpenDialogKey(undefined);
  }, []);

  const navigate = useCallback(
    (route: string) => {
      router.navigate(route);
    },
    [router],
  );

  const applyPageState = useCallback(
    (nextState: string, options?: { replace?: boolean }) => {
      if (!pageDef?.states || !pageDef.states.values.includes(nextState)) {
        return;
      }
      const meta = pageDef.states.meta?.[nextState];
      if (meta?.enabledWhen && !evaluateConditionRule(meta.enabledWhen, pageContextRef.current)) {
        return;
      }
      setCurrentState(nextState);
      const qp = pageDef.states.queryParam;
      if (qp && router.queryParams[qp] !== nextState) {
        router.navigate(
          buildUrlWithQueryParam(router.pathname, router.search, qp, nextState),
          { replace: options?.replace },
        );
      }
    },
    [pageDef, router],
  );

  // Normalize active state via replaceState if enabledWhen becomes unsatisfied after initial load.
  useEffect(() => {
    if (!pageDef?.states || !currentState || loading || !hasLoadedOnce) {
      return;
    }
    const activeMeta = pageDef.states.meta?.[currentState];
    if (activeMeta?.enabledWhen && !evaluateConditionRule(activeMeta.enabledWhen, pageContext)) {
      const fallback =
        pageDef.states.values.find((st) => {
          const m = pageDef.states?.meta?.[st];
          return !m?.enabledWhen || evaluateConditionRule(m.enabledWhen, pageContext);
        }) ?? pageDef.states.initial;
      if (fallback !== currentState) {
        setCurrentState(fallback);
        const qp = pageDef.states.queryParam;
        if (qp) {
          router.navigate(
            buildUrlWithQueryParam(router.pathname, router.search, qp, fallback),
            { replace: true },
          );
        }
      }
    }
  }, [pageDef, currentState, loading, hasLoadedOnce, pageContext, router]);

  const stepper = useMemo<StepperView | undefined>(() => {
    if (!pageDef?.states) {
      return undefined;
    }
    const items: StepperItemView[] = pageDef.states.values.map((st) => {
      const meta = pageDef.states?.meta?.[st];
      const enabled = meta?.enabledWhen
        ? evaluateConditionRule(meta.enabledWhen, pageContext)
        : true;
      return {
        state: st,
        label: meta?.labelKey ? i18n(meta.labelKey) : st,
        badge: meta?.badge,
        active: currentState === st,
        enabled,
      };
    });
    return {
      items,
      onSelectState: (nextState) => applyPageState(nextState, { replace: false }),
    };
  }, [pageDef, pageContext, currentState, i18n, applyPageState]);

  const runReaction = useCallback(
    async (reaction: Reaction | undefined, responseData: unknown) => {
      await executeReaction(reaction, responseData, {
        pageContext: pageContextRef.current,
        returnUrl: returnUrlRef.current,
        i18n,
        effectHooks: customHooks.effects,
        establishSession: (payload) => session.establish(payload),
        clearSession: () => session.clear(),
        refreshData,
        setState: (st) => applyPageState(st, { replace: false }),
        openDialog,
        closeDialog,
        showToast: (msg, tone, key) => toast.show(msg, tone, 4500, key),
        navigate,
      });
    },
    [
      i18n,
      customHooks.effects,
      session,
      refreshData,
      applyPageState,
      openDialog,
      closeDialog,
      toast,
      navigate,
    ],
  );

  const pageHost = useMemo<PortloomPageHost>(
    () => ({
      pageKey: activePageKey,
      pageContext,
      currentState,
      workspaceMeta,
      flowUx,
      loading,
      error,
      returnUrl: router.returnUrl,
      refreshTick,
      runReaction,
      setState: (st) => applyPageState(st, { replace: false }),
      openDialog,
      closeDialog,
      refreshData,
      navigate,
    }),
    [
      activePageKey,
      pageContext,
      currentState,
      workspaceMeta,
      flowUx,
      loading,
      error,
      router.returnUrl,
      refreshTick,
      runReaction,
      applyPageState,
      openDialog,
      closeDialog,
      refreshData,
      navigate,
    ],
  );

  const visibleBlocks = useMemo<Block[]>(() => {
    if (!pageDef) {
      return [];
    }
    return pageDef.blocks.filter((blk) => {
      if (blk.inStates && currentState && !blk.inStates.includes(currentState)) {
        return false;
      }
      if (blk.visibleWhen && !evaluateConditionRule(blk.visibleWhen, pageContext)) {
        return false;
      }
      return true;
    });
  }, [pageDef, currentState, pageContext]);

  const showcaseBlocks = useMemo(
    () => visibleBlocks.filter((b) => b.slot === 'showcase'),
    [visibleBlocks],
  );
  const mainBlocks = useMemo(
    () => visibleBlocks.filter((b) => !b.slot || b.slot === 'main'),
    [visibleBlocks],
  );
  const slotNames = useMemo(() => {
    const names = new Set<string>();
    for (const blk of visibleBlocks) {
      names.add(blk.slot ?? 'main');
    }
    return [...names];
  }, [visibleBlocks]);

  const renderBlocks = (blocks: Block[]) =>
    blocks.map((blk, idx) => (
      <PlBlock
        key={`${activePageKey}:${blk.slot ?? 'main'}:${blk.kind}:${blk.operationId ?? blk.customHook ?? blk.variant ?? ''}:${idx}`}
        block={blk}
        pageContext={pageContext}
      />
    ));

  const renderSlot = (slotName: string) =>
    renderBlocks(visibleBlocks.filter((b) => (b.slot ?? 'main') === slotName));

  const navItems = useMemo<ResolvedNavItem[]>(() => {
    const currentPath = router.pathname;
    const mapNav = (items: NavigationItem[]): ResolvedNavItem[] =>
      items
        .filter((item) => !item.requiredScope || session.hasScope(item.requiredScope))
        .map((item) => ({
          label: i18n(item.labelKey),
          icon: item.icon,
          to: item.to,
          active: Boolean(
            item.to && (currentPath === item.to || currentPath.startsWith(`${item.to}/`)),
          ),
          children: item.children ? mapNav(item.children) : undefined,
        }));
    return mapNav(manifest.navigation);
  }, [manifest.navigation, router.pathname, session, i18n]);

  const actor = session.actor;
  const actorLabel = actor?.displayName ?? actor?.email ?? actor?.userId;

  const activeDialog = openDialogKey ? pageDef?.dialogs?.[openDialogKey] : undefined;

  if (!pageDef) {
    return null;
  }

  const Shell = widgetKit.shell;
  const Nav = widgetKit.nav;
  const Dialog = widgetKit.dialog;
  const Toast = widgetKit.toast;

  return (
    <PortloomPageHostContext.Provider value={pageHost}>
      <Shell
        shell={pageDef.shell ?? 'app-workspace'}
        pageKey={activePageKey || undefined}
        pageState={currentState}
        title={pageDef.titleKey ? i18n(pageDef.titleKey) : undefined}
        stepper={stepper}
        nav={
          <Nav
            items={navItems}
            authenticated={session.authenticated}
            actorLabel={actorLabel}
            brandLabel={brandLabel}
            onNavigate={navigate}
            onLogout={() => {
              session.clear();
              navigate(manifest.unauthenticatedRoute);
            }}
          />
        }
        showcase={renderBlocks(showcaseBlocks)}
        main={renderBlocks(mainBlocks)}
        slotNames={slotNames}
        renderSlot={renderSlot}
        overlays={
          <>
            {activeDialog && (
              <Dialog
                open={true}
                dialogId={openDialogKey}
                dialogRole="dialog"
                title={activeDialog.titleKey ? i18n(activeDialog.titleKey) : undefined}
                presentation={activeDialog.presentation ?? 'modal'}
                onClose={closeDialog}
              >
                {renderBlocks(activeDialog.blocks)}
              </Dialog>
            )}
            <Toast toasts={toast.toasts} onDismiss={toast.dismiss} />
          </>
        }
      />
    </PortloomPageHostContext.Provider>
  );
}
