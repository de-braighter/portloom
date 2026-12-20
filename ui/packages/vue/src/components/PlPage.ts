import {
  Fragment,
  computed,
  defineComponent,
  h,
  provide,
  reactive,
  ref,
  shallowRef,
  watch,
  type PropType,
} from 'vue';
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
  PortloomPageHostKey,
  usePortloomRuntime,
  usePortloomSession,
  usePortloomToast,
  type PortloomPageHost,
} from '../runtime.js';
import { useWidgetKit, type ResolvedNavItem } from '../widget-kit.js';
import { PlBlock } from './PlBlock.js';

export const PlPage = defineComponent({
  name: 'PlPage',
  props: {
    /** Optional explicit pageKey override (used in tests or standalone embedding). */
    pageKey: {
      type: String,
      default: undefined,
    },
    /** Optional route params override when `pageKey` is supplied explicitly. */
    routeParams: {
      type: Object as PropType<Record<string, string>>,
      default: undefined,
    },
  },
  setup(props) {
    const widgetKit = useWidgetKit();
    const runtime = usePortloomRuntime();
    const session = usePortloomSession();
    const toast = usePortloomToast();
    const router = usePortloomRouter();

    const activePageKey = computed(() => props.pageKey ?? router.pageKey ?? '');
    const pageDef = computed(() =>
      activePageKey.value ? runtime.manifest.pages[activePageKey.value] : undefined,
    );
    const workspaceMeta = computed(() =>
      activePageKey.value ? runtime.manifest.workspaceMetaByPage[activePageKey.value] : undefined,
    );
    const flowUx = computed(() => workspaceMeta.value?.flowUx ?? {});
    const params = computed(() => props.routeParams ?? router.params);
    const paramsKey = computed(() => JSON.stringify(params.value));

    const loadedSlots = shallowRef<Record<string, unknown>>({});
    const currentState = ref<string | undefined>(pageDef.value?.states?.initial);
    const openDialogKey = ref<string | undefined>(undefined);
    const loading = ref(false);
    const error = ref<string | undefined>(undefined);
    const refreshTick = ref(0);

    let lastPageKey = activePageKey.value;

    // Reset local page state on route transitions and load declared data slots in parallel.
    watch(
      [activePageKey, pageDef, paramsKey, refreshTick],
      ([nextPageKey, def, nextParamsKey], _prev, onCleanup) => {
        if (lastPageKey !== nextPageKey) {
          lastPageKey = nextPageKey;
          currentState.value = def?.states?.initial;
          openDialogKey.value = undefined;
          loadedSlots.value = {};
          error.value = undefined;
        } else if (def?.states && currentState.value === undefined) {
          currentState.value = def.states.initial;
        }

        if (!def?.load) {
          loadedSlots.value = {};
          loading.value = false;
          error.value = undefined;
          return;
        }

        let cancelled = false;
        onCleanup(() => {
          cancelled = true;
        });

        loading.value = true;
        error.value = undefined;

        const parsedParams = JSON.parse(nextParamsKey) as Record<string, string>;
        const evalCtx = {
          $params: parsedParams,
          $context: {
            authenticated: session.authenticated,
            actor: session.actor,
            scopes: session.scopes,
          },
        };

        const nextSlots: Record<string, unknown> = {};
        void (async () => {
          try {
            await Promise.all(
              Object.entries(def.load!).map(async ([slotName, slot]) => {
                const pathParams: Record<string, string> = {};
                for (const [paramName, dataPath] of Object.entries(slot.params ?? {})) {
                  const val = getPathValue(evalCtx, dataPath);
                  if (val !== undefined && val !== null) {
                    pathParams[paramName] = String(val);
                  }
                }
                try {
                  const res = await runtime.client.invoke(slot.operationId, {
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
              loadedSlots.value = nextSlots;
            }
          } catch (err) {
            if (!cancelled) {
              error.value = err instanceof Error ? err.message : 'Failed to load page data.';
            }
          } finally {
            if (!cancelled) {
              loading.value = false;
            }
          }
        })();
      },
      { immediate: true },
    );

    const refreshData = () => {
      refreshTick.value += 1;
    };

    // Subscribe to live invalidation topics for slots marked `liveRefresh`.
    watch(
      [() => runtime.client, pageDef],
      ([client, def], _prev, onCleanup) => {
        const liveEntries = Object.entries(def?.load ?? {}).filter(([, s]) => s.liveRefresh);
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
        onCleanup(() => {
          sub.unsubscribe();
        });
      },
      { immediate: true },
    );

    const pageContext = computed<Record<string, unknown>>(() => ({
      ...loadedSlots.value,
      $self: loadedSlots.value.self ?? {},
      $params: params.value,
      $context: {
        authenticated: session.authenticated,
        actor: session.actor,
        scopes: session.scopes,
      },
    }));

    const openDialog = (dialogKey: string) => {
      openDialogKey.value = dialogKey;
    };

    const closeDialog = () => {
      openDialogKey.value = undefined;
    };

    const navigate = (route: string) => {
      router.navigate(route);
    };

    const runReaction = async (reaction: Reaction | undefined, responseData: unknown) => {
      await executeReaction(reaction, responseData, {
        pageContext: pageContext.value,
        returnUrl: router.returnUrl,
        i18n: runtime.i18n,
        effectHooks: runtime.customHooks.effects,
        establishSession: (payload) => session.establish(payload),
        clearSession: () => session.clear(),
        refreshData,
        setState: (st) => {
          currentState.value = st;
        },
        openDialog,
        closeDialog,
        showToast: (msg, tone, key) => toast.show(msg, tone, 4500, key),
        navigate,
      });
    };

    const pageHost: PortloomPageHost = reactive({
      pageKey: activePageKey,
      pageContext,
      currentState,
      workspaceMeta,
      flowUx,
      loading,
      error,
      returnUrl: computed(() => router.returnUrl),
      refreshTick,
      runReaction,
      setState: (st: string) => {
        currentState.value = st;
      },
      openDialog,
      closeDialog,
      refreshData,
      navigate,
    });

    provide(PortloomPageHostKey, pageHost);

    const visibleBlocks = computed<Block[]>(() => {
      const def = pageDef.value;
      if (!def) {
        return [];
      }
      const stateVal = currentState.value;
      const ctxVal = pageContext.value;
      return def.blocks.filter((blk) => {
        if (blk.inStates && stateVal && !blk.inStates.includes(stateVal)) {
          return false;
        }
        if (blk.visibleWhen && !evaluateConditionRule(blk.visibleWhen, ctxVal)) {
          return false;
        }
        return true;
      });
    });

    const showcaseBlocks = computed(() =>
      visibleBlocks.value.filter((b) => b.slot === 'showcase'),
    );
    const mainBlocks = computed(() =>
      visibleBlocks.value.filter((b) => !b.slot || b.slot === 'main'),
    );
    const slotNames = computed(() => {
      const names = new Set<string>();
      for (const blk of visibleBlocks.value) {
        names.add(blk.slot ?? 'main');
      }
      return [...names];
    });

    const renderBlocks = (blocks: Block[]) =>
      blocks.map((blk, idx) =>
        h(PlBlock, {
          key: `${activePageKey.value}:${blk.slot ?? 'main'}:${blk.kind}:${blk.operationId ?? blk.customHook ?? blk.variant ?? ''}:${idx}`,
          block: blk,
          pageContext: pageContext.value,
        }),
      );

    const renderSlot = (slotName: string) =>
      renderBlocks(visibleBlocks.value.filter((b) => (b.slot ?? 'main') === slotName));

    const navItems = computed<ResolvedNavItem[]>(() => {
      const currentPath = router.pathname;
      const mapNav = (items: NavigationItem[]): ResolvedNavItem[] =>
        items
          .filter((item) => !item.requiredScope || session.hasScope(item.requiredScope))
          .map((item) => ({
            label: runtime.i18n(item.labelKey),
            icon: item.icon,
            to: item.to,
            active: Boolean(
              item.to && (currentPath === item.to || currentPath.startsWith(`${item.to}/`)),
            ),
            children: item.children ? mapNav(item.children) : undefined,
          }));
      return mapNav(runtime.manifest.navigation);
    });

    return () => {
      const def = pageDef.value;
      if (!def) {
        return null;
      }

      const actor = session.actor;
      const actorLabel = actor?.displayName ?? actor?.email ?? actor?.userId;
      const activeDialog = openDialogKey.value ? def.dialogs?.[openDialogKey.value] : undefined;

      return h(
        widgetKit.shell,
        {
          shell: def.shell ?? 'app-workspace',
          pageKey: activePageKey.value || undefined,
          pageState: currentState.value,
          title: def.titleKey ? runtime.i18n(def.titleKey) : undefined,
          slotNames: slotNames.value,
          renderSlot,
        },
        {
          nav: () =>
            h(widgetKit.nav, {
              items: navItems.value,
              authenticated: session.authenticated,
              actorLabel,
              brandLabel: runtime.brandLabel,
              onNavigate: navigate,
              onLogout: () => {
                session.clear();
                navigate(runtime.manifest.unauthenticatedRoute);
              },
            }),
          showcase: () => renderBlocks(showcaseBlocks.value),
          main: () => renderBlocks(mainBlocks.value),
          overlays: () =>
            h(Fragment, null, [
              activeDialog
                ? h(
                    widgetKit.dialog,
                    {
                      open: true,
                      dialogId: openDialogKey.value,
                      dialogRole: 'dialog',
                      title: activeDialog.titleKey ? runtime.i18n(activeDialog.titleKey) : undefined,
                      presentation: activeDialog.presentation ?? 'modal',
                      onClose: closeDialog,
                    },
                    {
                      default: () => renderBlocks(activeDialog.blocks),
                    },
                  )
                : null,
              h(widgetKit.toast, {
                toasts: toast.toasts,
                onDismiss: toast.dismiss,
              }),
            ]),
        },
      );
    };
  },
});
