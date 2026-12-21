import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  type PropType,
  type VNodeChild,
} from 'vue';
import {
  evaluateConditionRule,
  getPathValue,
  humanizeIdentifier,
  inferWidgetForSchema,
  interpolateTemplate,
  resolveSchema,
  type ActionBinding,
  type Block,
  type FieldHint,
  type Reaction,
  type ResolvedOperation,
  type SortDirection,
} from '@portloom/client-core';
import {
  deriveBlockedFlowsPath,
  formatDisplayValue,
  formatShortcutDisplay,
  matchesShortcutEvent,
} from '../block-utils.js';
import {
  buildInitialFormState,
  coerceSchemaValue,
  createEmptySubTableRow,
  extractProblemFieldErrors,
  validateFormValues,
  validateSingleField,
  type BuiltFormFieldMeta,
} from '../form-engine.js';
import {
  usePortloomPageHost,
  usePortloomRuntime,
  usePortloomToast,
} from '../runtime.js';
import {
  useWidgetKit,
  type ContentWidgetProps,
  type DetailFieldView,
  type DetailSectionView,
  type FlowBarItemView,
  type KpiMetricView,
  type QuickFilterView,
  type ResolvedLinkItem,
  type RowActionView,
  type SelectOption,
  type SubTableColumnView,
  type TableCellValue,
  type TableColumnView,
  type TableRowView,
} from '../widget-kit.js';

interface PendingConfirmState {
  message: string;
  action: () => Promise<void>;
}

export const PlBlock = defineComponent({
  name: 'PlBlock',
  props: {
    block: {
      type: Object as PropType<Block>,
      required: true,
    },
    pageContext: {
      type: Object as PropType<Record<string, unknown>>,
      required: true,
    },
  },
  setup(props) {
    const widgetKit = useWidgetKit();
    const runtime = usePortloomRuntime();
    const toast = usePortloomToast();
    const pageHost = usePortloomPageHost();

    const safeGetOperation = (operationId: string): ResolvedOperation | undefined => {
      try {
        return runtime.client.getOperation(operationId);
      } catch {
        return undefined;
      }
    };

    // Content state
    const markdownText = ref<string | undefined>(undefined);

    // Table / List query state
    const tableRows = shallowRef<Array<Record<string, unknown>>>([]);
    const tableTotal = ref(0);
    const tablePage = ref(0);
    const tableSize = ref(20);
    const tableSortField = ref<string | undefined>(undefined);
    const tableSortDirection = ref<SortDirection>('ASC');
    const quickFilterValues = ref<Record<string, string>>({});
    const tableLoading = ref(false);
    const tableError = ref<string | undefined>(undefined);
    const lookupLabels = ref<Record<string, Record<string, string>>>({});
    const tableLiveTick = ref(0);

    // Act / Form state
    const submitting = ref(false);
    const loadingFlowId = ref<string | undefined>(undefined);
    const formError = ref<string | undefined>(undefined);
    const formValues = ref<Record<string, unknown>>({});
    const formFields = shallowRef<BuiltFormFieldMeta[]>([]);
    const mergedCurrencyFields = shallowRef<Set<string>>(new Set());
    const touchedFields = ref<Record<string, boolean>>({});
    const clientErrors = ref<Record<string, string>>({});
    const serverErrors = ref<Record<string, string>>({});
    const actDialogOpen = ref(false);
    const actDialogTitle = ref<string | undefined>(undefined);
    const actDialogPresentation = ref<'modal' | 'drawer'>('modal');
    const modalOperation = shallowRef<ResolvedOperation | undefined>(undefined);
    const confirmState = shallowRef<PendingConfirmState | undefined>(undefined);

    const activeOperation = computed(() =>
      props.block.operationId ? safeGetOperation(props.block.operationId) : undefined,
    );

    const isOverlayAct = computed(
      () =>
        props.block.kind === 'act' &&
        (props.block.variant === 'modal' || props.block.variant === 'drawer'),
    );
    const isFlowBarAct = computed(
      () =>
        props.block.kind === 'act' &&
        (props.block.variant === 'flow-bar' ||
          (Boolean(props.block.allowedFlowsFrom) && !props.block.operationId)),
    );
    const isButtonAct = computed(() => {
      if (props.block.kind !== 'act' || !props.block.operationId || isOverlayAct.value || isFlowBarAct.value) {
        return false;
      }
      if (props.block.variant === 'button' || props.block.allowedFlowsFrom) {
        return true;
      }
      const propCount = Object.keys(activeOperation.value?.requestSchema?.properties ?? {}).length;
      return propCount === 0;
    });

    // Load markdown content for content blocks.
    watch(
      [() => props.block.kind, () => props.block.markdownRef, () => runtime.contentLoader],
      ([kind, mdRef, loader], _prev, onCleanup) => {
        if (kind !== 'content' || !mdRef) {
          return;
        }
        let cancelled = false;
        onCleanup(() => {
          cancelled = true;
        });
        void Promise.resolve(loader(mdRef)).then((text) => {
          if (!cancelled) {
            markdownText.value = text;
          }
        });
      },
      { immediate: true },
    );

    const prefetchLookupLabels = async (
      schemaName: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      const schemaFields = runtime.client.manifest.schemas[schemaName]?.fields ?? {};
      for (const [fieldName, hint] of Object.entries(schemaFields)) {
        if (hint.widget !== 'lookup' || !hint.lookup) {
          continue;
        }
        const valueField = hint.lookup.valueField ?? 'id';
        const neededIds = [
          ...new Set(rows.map((r) => r[fieldName]).filter(Boolean).map(String)),
        ];
        if (neededIds.length === 0) {
          continue;
        }
        const cacheKey = `${schemaName}:${fieldName}`;
        try {
          const res = await runtime.client.search<Record<string, unknown>>(
            hint.lookup.searchOperationId,
            { pagination: { page: 0, size: 100 } },
          );
          const additions: Record<string, string> = {};
          for (const item of res.items) {
            const id = item[valueField];
            if (id !== undefined && id !== null) {
              additions[String(id)] = runtime.client.formatLabel(hint.lookup.schema, item);
            }
          }
          lookupLabels.value = {
            ...lookupLabels.value,
            [cacheKey]: { ...(lookupLabels.value[cacheKey] ?? {}), ...additions },
          };
        } catch {
          // Non-fatal fallback: raw ID remains displayed.
        }
      }
    };

    const fixedFilterResolution = computed(() => {
      const resolved: Record<string, unknown> = {};
      let missing = false;
      for (const [k, path] of Object.entries(props.block.fixedFilter ?? {})) {
        const val = getPathValue(props.pageContext, path);
        if (val === undefined || val === null) {
          missing = true;
        } else {
          resolved[k] = val;
        }
      }
      return { resolved, missing, key: JSON.stringify(resolved) };
    });

    const quickFiltersKey = computed(() => JSON.stringify(quickFilterValues.value));
    const refreshTick = computed(() => pageHost?.refreshTick ?? 0);

    // Load table/list rows whenever query inputs change.
    watch(
      [
        () => props.block.kind,
        () => props.block.variant,
        () => props.block.operationId,
        () => props.block.schema,
        () => runtime.client,
        () => fixedFilterResolution.value.missing,
        () => fixedFilterResolution.value.key,
        quickFiltersKey,
        tablePage,
        tableSize,
        tableSortField,
        tableSortDirection,
        refreshTick,
        tableLiveTick,
      ],
      (
        [kind, variant, opId, schemaProp, client, missingFilter],
        _prev,
        onCleanup,
      ) => {
        if (kind !== 'view' || (variant !== 'table' && variant !== 'list') || !opId || missingFilter) {
          return;
        }

        let cancelled = false;
        onCleanup(() => {
          cancelled = true;
        });

        tableLoading.value = true;
        tableError.value = undefined;

        const filters: Record<string, unknown> = { ...fixedFilterResolution.value.resolved };
        for (const [k, v] of Object.entries(quickFilterValues.value)) {
          if (v) {
            filters[k] = v;
          }
        }
        const sort = tableSortField.value
          ? [{ field: tableSortField.value, direction: tableSortDirection.value }]
          : undefined;

        void (async () => {
          try {
            const resp = await client.search<Record<string, unknown>>(opId, {
              filters,
              pagination: { page: tablePage.value, size: tableSize.value },
              sort,
            });
            if (cancelled) {
              return;
            }
            tableRows.value = resp.items;
            tableTotal.value = resp.totalElements;

            const op = safeGetOperation(opId);
            const schemaName = schemaProp ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
            if (schemaName) {
              await prefetchLookupLabels(schemaName, resp.items);
            }
          } catch (err) {
            if (!cancelled) {
              tableError.value = err instanceof Error ? err.message : 'Failed to load data.';
            }
          } finally {
            if (!cancelled) {
              tableLoading.value = false;
            }
          }
        })();
      },
      { immediate: true },
    );

    // Subscribe to live invalidations for table/list blocks.
    watch(
      [
        () => props.block.kind,
        () => props.block.variant,
        () => props.block.operationId,
        () => props.block.schema,
        () => runtime.client,
      ],
      ([kind, variant, opId, schemaProp, client], _prev, onCleanup) => {
        if (kind !== 'view' || (variant !== 'table' && variant !== 'list') || !opId) {
          return;
        }
        const op = safeGetOperation(opId);
        const topic = schemaProp ?? op?.responseItemSchemaName ?? opId;
        const sub = client.subscribeLive([topic, '*'], () => {
          tableLiveTick.value += 1;
        });
        onCleanup(() => {
          sub.unsubscribe();
        });
      },
      { immediate: true },
    );

    // Prefetch lookup labels for detail views.
    watch(
      [
        () => props.block.kind,
        () => props.block.variant,
        () => props.block.schema,
        () => props.block.dataFrom,
        () => props.pageContext,
      ],
      ([kind, variant, schemaName, dataFrom, ctx]) => {
        if (kind !== 'view' || variant !== 'detail' || !schemaName) {
          return;
        }
        const record = getPathValue(ctx, dataFrom ?? '$self');
        if (record && typeof record === 'object' && !Array.isArray(record)) {
          void prefetchLookupLabels(schemaName, [record as Record<string, unknown>]);
        }
      },
      { immediate: true },
    );

    const initFormForOperation = (
      op: ResolvedOperation,
      blockOverrides?: Record<string, FieldHint>,
    ) => {
      if (!op.requestSchema) {
        return;
      }
      const built = buildInitialFormState(
        op.requestSchemaName,
        op.requestSchema,
        runtime.client.manifest,
        runtime.client.openApi,
        blockOverrides,
      );
      formValues.value = built.values;
      formFields.value = built.fields;
      mergedCurrencyFields.value = built.mergedCurrencyFields;
      touchedFields.value = {};
      clientErrors.value = {};
      serverErrors.value = {};
      formError.value = undefined;
    };

    // Initialize inline form when block renders an inline operation.
    watch(
      [() => props.block.kind, () => props.block.fields, isOverlayAct, isFlowBarAct, isButtonAct, activeOperation],
      ([kind, fields, overlay, flowBar, btn, op]) => {
        if (kind === 'act' && !overlay && !flowBar && !btn && op?.requestSchema) {
          initFormForOperation(op, fields);
        }
      },
      { immediate: true },
    );

    const executeOperation = async (
      op: ResolvedOperation,
      body: unknown,
      bindFormErrors: boolean,
      reactionOverride?: Reaction,
      extraPathSource?: Record<string, unknown>,
    ): Promise<boolean> => {
      submitting.value = true;
      formError.value = undefined;
      try {
        const ctx = props.pageContext;
        const pathParams: Record<string, string> = {};
        const paramsObj = (ctx.$params ?? {}) as Record<string, unknown>;
        for (const pName of op.pathParams) {
          const val =
            extraPathSource?.[pName] ??
            paramsObj[pName] ??
            getPathValue(ctx, `$self.${pName}`);
          if (val !== undefined && val !== null) {
            pathParams[pName] = String(val);
          }
        }

        const result = await runtime.client.invoke(op.operationId, {
          pathParams: Object.keys(pathParams).length > 0 ? pathParams : undefined,
          body,
        });

        const reaction = reactionOverride ?? props.block.onSuccess;
        if (reaction) {
          await pageHost?.runReaction(reaction, result.data);
        } else {
          pageHost?.refreshData();
          toast.show(`${humanizeIdentifier(op.operationId)} completed.`, 'success');
        }
        return true;
      } catch (err) {
        if (bindFormErrors) {
          const parsed = extractProblemFieldErrors(err);
          serverErrors.value = parsed.fieldErrors;
          const touched: Record<string, boolean> = {};
          for (const key of Object.keys(parsed.fieldErrors)) {
            touched[key] = true;
          }
          touchedFields.value = { ...touchedFields.value, ...touched };
          formError.value = parsed.bannerMessage ?? 'Request failed.';
        } else {
          const msg = err instanceof Error ? err.message : 'Request failed.';
          formError.value = msg;
          toast.show(msg, 'danger');
        }
        return false;
      } finally {
        submitting.value = false;
      }
    };

    const openConfirm = (message: string, action: () => Promise<void>) => {
      confirmState.value = { message, action };
    };

    const openOperationDialog = (
      op: ResolvedOperation,
      title: string,
      presentation: 'modal' | 'drawer',
      blockOverrides?: Record<string, FieldHint>,
    ) => {
      modalOperation.value = op;
      actDialogTitle.value = title;
      actDialogPresentation.value = presentation;
      formError.value = undefined;
      if (op.requestSchema) {
        initFormForOperation(op, blockOverrides);
      }
      actDialogOpen.value = true;
    };

    const triggerDeclaredAction = async (
      actionKey: string,
      payload?: Record<string, unknown>,
    ): Promise<boolean> => {
      const binding: ActionBinding | undefined = props.block.actions?.[actionKey];
      if (!binding) {
        return false;
      }
      const op = safeGetOperation(binding.operationId);
      if (!op) {
        return false;
      }
      const run = async (): Promise<boolean> => {
        const hasReqProps = Object.keys(op.requestSchema?.properties ?? {}).length > 0;
        const body = hasReqProps
          ? coerceSchemaValue(payload ?? {}, op.requestSchema, runtime.client.openApi)
          : undefined;
        return executeOperation(op, body, false, binding.onSuccess, payload);
      };
      if (binding.confirmKey) {
        openConfirm(runtime.i18n(binding.confirmKey), async () => {
          await run();
        });
        return true;
      }
      return run();
    };

    const buildRowActions = (
      actions: Record<string, ActionBinding> | undefined,
      rowRecord: Record<string, unknown>,
    ): RowActionView[] | undefined => {
      if (!actions) {
        return undefined;
      }
      const items: RowActionView[] = [];
      for (const [key, binding] of Object.entries(actions)) {
        if (binding.visibleWhen && !evaluateConditionRule(binding.visibleWhen, rowRecord)) {
          continue;
        }
        items.push({
          key,
          label: binding.labelKey ? runtime.i18n(binding.labelKey) : humanizeIdentifier(key),
          tone: binding.tone ?? 'neutral',
          shortcut: formatShortcutDisplay(binding.shortcut),
        });
      }
      return items.length > 0 ? items : undefined;
    };

    const handleRowSelection = (row: TableRowView) => {
      if (props.block.onSelect) {
        void pageHost?.runReaction(props.block.onSelect, row.raw);
        return;
      }
      if (!row.id) {
        return;
      }
      const wsMeta = pageHost?.workspaceMeta;
      const matchingWs =
        wsMeta?.schema === props.block.schema
          ? wsMeta
          : Object.entries(runtime.client.manifest.sourceWorkspaces).find(
              ([, ws]) => ws.schema === props.block.schema,
            )?.[1];
      if (matchingWs) {
        const base =
          'detailRoute' in matchingWs ? matchingWs.detailRoute : `${matchingWs.basePath}/:id`;
        pageHost?.navigate(base.replace(':id', encodeURIComponent(row.id)));
      }
    };

    const flowBarFlows = computed<FlowBarItemView[]>(() => {
      if (!isFlowBarAct.value) {
        return [];
      }
      const path = props.block.allowedFlowsFrom ?? '$self.allowedFlows';
      const rawFlows =
        getPathValue(props.pageContext, path) ??
        getPathValue(props.pageContext, '$self._allowedFlows');
      const rawBlocked =
        getPathValue(props.pageContext, deriveBlockedFlowsPath(path)) ??
        getPathValue(props.pageContext, '$self._blockedFlows');
      const blockedMap =
        rawBlocked && typeof rawBlocked === 'object' && !Array.isArray(rawBlocked)
          ? (rawBlocked as Record<string, string>)
          : {};
      const flowUxMap = {
        ...(pageHost?.flowUx ?? {}),
        ...(props.block.flowUx ?? {}),
      };
      const allowedIds = Array.isArray(rawFlows)
        ? rawFlows.filter((f): f is string => typeof f === 'string')
        : [];
      const allowedSet = new Set(allowedIds);
      const orderedIds = [
        ...allowedIds,
        ...Object.keys(blockedMap).filter((opId) => !allowedSet.has(opId)),
      ];

      return orderedIds.map((opId) => {
        const ux = flowUxMap[opId];
        const op = safeGetOperation(opId);
        const hasInputs = Object.keys(op?.requestSchema?.properties ?? {}).length > 0;
        const blockedReason = allowedSet.has(opId) ? undefined : blockedMap[opId];
        return {
          operationId: opId,
          label: ux?.labelKey ? runtime.i18n(ux.labelKey) : humanizeIdentifier(opId),
          tone: ux?.tone ?? 'neutral',
          shortcut: formatShortcutDisplay(ux?.shortcut),
          rawShortcut: ux?.shortcut,
          blockedReason,
          confirmMessage: ux?.confirmKey ? runtime.i18n(ux.confirmKey) : undefined,
          variant: ux?.variant ?? (hasInputs ? 'modal' : 'button'),
          hasInputs,
        };
      });
    });

    const handleFlowTrigger = async (flow: FlowBarItemView) => {
      const op = safeGetOperation(flow.operationId);
      if (!op) {
        return;
      }
      if (flow.hasInputs) {
        openOperationDialog(op, flow.label, flow.variant === 'drawer' ? 'drawer' : 'modal');
        return;
      }
      const run = async () => {
        loadingFlowId.value = flow.operationId;
        try {
          await executeOperation(op, undefined, false);
        } finally {
          loadingFlowId.value = undefined;
        }
      };
      if (flow.confirmMessage) {
        openConfirm(flow.confirmMessage, run);
      } else {
        await run();
      }
    };

    const directButtonState = computed(() => {
      if (!isButtonAct.value) {
        return undefined;
      }
      const opId = props.block.operationId;
      let blockedReason: string | undefined;
      let guardedOut = false;

      if (props.block.allowedFlowsFrom && opId) {
        const rawAllowed =
          getPathValue(props.pageContext, props.block.allowedFlowsFrom) ??
          getPathValue(props.pageContext, '$self._allowedFlows');
        const allowed = Array.isArray(rawAllowed) ? rawAllowed.map(String) : [];
        if (!allowed.includes(opId)) {
          guardedOut = true;
          const rawBlocked =
            getPathValue(props.pageContext, deriveBlockedFlowsPath(props.block.allowedFlowsFrom)) ??
            getPathValue(props.pageContext, '$self._blockedFlows');
          if (rawBlocked && typeof rawBlocked === 'object' && !Array.isArray(rawBlocked)) {
            blockedReason = (rawBlocked as Record<string, string>)[opId];
          }
        }
      }

      return {
        label: props.block.submitLabelKey
          ? runtime.i18n(props.block.submitLabelKey)
          : props.block.titleKey
            ? runtime.i18n(props.block.titleKey)
            : humanizeIdentifier(opId ?? 'Run'),
        blockedReason,
        guardedOut,
        operationId: opId,
      };
    });

    const handleDirectButtonClick = () => {
      if (!directButtonState.value || directButtonState.value.guardedOut || !activeOperation.value) {
        return;
      }
      const op = activeOperation.value;
      const run = async () => {
        await executeOperation(op, undefined, false);
      };
      if (props.block.confirmKey) {
        openConfirm(runtime.i18n(props.block.confirmKey), run);
      } else {
        void run();
      }
    };

    // Global keyboard shortcut listener (reads live reactive refs).
    const onKeydown = (event: KeyboardEvent) => {
      if (props.block.kind !== 'act' || actDialogOpen.value || confirmState.value || submitting.value) {
        return;
      }
      if (isFlowBarAct.value) {
        for (const flow of flowBarFlows.value) {
          if (
            flow.rawShortcut &&
            !flow.blockedReason &&
            matchesShortcutEvent(flow.rawShortcut, event)
          ) {
            event.preventDefault();
            void handleFlowTrigger(flow);
            return;
          }
        }
      } else if (
        isButtonAct.value &&
        props.block.shortcut &&
        directButtonState.value &&
        !directButtonState.value.guardedOut &&
        matchesShortcutEvent(props.block.shortcut, event)
      ) {
        event.preventDefault();
        handleDirectButtonClick();
      }
    };

    onMounted(() => {
      if (props.block.kind === 'act' && typeof globalThis.window?.addEventListener === 'function') {
        globalThis.window.addEventListener('keydown', onKeydown);
      }
    });

    onBeforeUnmount(() => {
      if (typeof globalThis.window?.removeEventListener === 'function') {
        globalThis.window.removeEventListener('keydown', onKeydown);
      }
    });

    const visibleFormFields = computed(() =>
      formFields.value.filter((meta) => {
        if (meta.hidden || mergedCurrencyFields.value.has(meta.name)) {
          return false;
        }
        if (meta.hint.visibleWhen) {
          return evaluateConditionRule(meta.hint.visibleWhen, formValues.value);
        }
        return true;
      }),
    );

    const handleFieldValueChange = (meta: BuiltFormFieldMeta, nextValue: unknown) => {
      formValues.value = { ...formValues.value, [meta.name]: nextValue };
      touchedFields.value = { ...touchedFields.value, [meta.name]: true };
      if (meta.name in serverErrors.value) {
        const copy = { ...serverErrors.value };
        delete copy[meta.name];
        serverErrors.value = copy;
      }
      const errMsg = validateSingleField(meta, nextValue, runtime.client.openApi);
      const nextClientErrors = { ...clientErrors.value };
      if (errMsg) {
        nextClientErrors[meta.name] = errMsg;
      } else {
        delete nextClientErrors[meta.name];
      }
      clientErrors.value = nextClientErrors;
    };

    const handleFieldBlur = (meta: BuiltFormFieldMeta) => {
      touchedFields.value = { ...touchedFields.value, [meta.name]: true };
      const errMsg = validateSingleField(meta, formValues.value[meta.name], runtime.client.openApi);
      const nextClientErrors = { ...clientErrors.value };
      if (errMsg) {
        nextClientErrors[meta.name] = errMsg;
      } else {
        delete nextClientErrors[meta.name];
      }
      clientErrors.value = nextClientErrors;
    };

    const revalidateSubTable = (
      meta: BuiltFormFieldMeta,
      nextRows: Array<Record<string, unknown>>,
    ) => {
      const result = validateFormValues({ [meta.name]: nextRows }, [meta], runtime.client.openApi);
      const copy: Record<string, string> = {};
      for (const [k, v] of Object.entries(clientErrors.value)) {
        if (k !== meta.name && !k.startsWith(`${meta.name}.`)) {
          copy[k] = v;
        }
      }
      clientErrors.value = { ...copy, ...result.errors };
    };

    const handleSubmitForm = async (event: Event, op: ResolvedOperation | undefined) => {
      event.preventDefault();
      if (!op) {
        return;
      }

      const currentValues = formValues.value;
      const allTouched: Record<string, boolean> = {};
      for (const meta of formFields.value) {
        allTouched[meta.name] = true;
        const rows = currentValues[meta.name];
        if (Array.isArray(rows)) {
          rows.forEach((rowObj, idx) => {
            if (rowObj && typeof rowObj === 'object') {
              for (const subKey of Object.keys(rowObj as Record<string, unknown>)) {
                allTouched[`${meta.name}.${idx}.${subKey}`] = true;
              }
            }
          });
        }
      }
      touchedFields.value = allTouched;
      formError.value = undefined;

      const validation = validateFormValues(currentValues, formFields.value, runtime.client.openApi);
      clientErrors.value = validation.errors;
      if (!validation.valid) {
        formError.value = 'Please correct the highlighted fields.';
        return;
      }

      const payload = coerceSchemaValue(currentValues, op.requestSchema, runtime.client.openApi);
      const ok = await executeOperation(op, payload, true);
      if (ok && actDialogOpen.value) {
        actDialogOpen.value = false;
      }
    };

    const renderFormFields = (op: ResolvedOperation | undefined) => {
      const schemaName = op?.requestSchemaName;

      return visibleFormFields.value.map((meta) => {
        const widget = inferWidgetForSchema(meta.schema, meta.hint);
        const value = formValues.value[meta.name];
        const options: SelectOption[] | undefined = meta.schema.enum?.map((v) => ({
          value: v,
          label: humanizeIdentifier(v),
        }));
        const serverErr = serverErrors.value[meta.name];
        const clientErr = clientErrors.value[meta.name];
        const error = serverErr ?? (touchedFields.value[meta.name] ? clientErr : undefined);

        let subTableRows: Array<Record<string, unknown>> | undefined;
        let subTableColumns: SubTableColumnView[] | undefined;
        let subTableErrors: Array<Record<string, string | undefined>> | undefined;
        let onSubTableCellChange: ((rIdx: number, colName: string, val: unknown) => void) | undefined;
        let onSubTableCellBlur: ((rIdx: number, colName: string) => void) | undefined;
        let onAddRow: (() => void) | undefined;
        let onRemoveRow: ((index: number) => void) | undefined;

        if (widget === 'sub-table' && meta.schema.items) {
          const itemSchema =
            resolveSchema(runtime.client.openApi, meta.schema.items).schema ?? meta.schema.items;
          const itemRequired = new Set(itemSchema.required ?? []);
          const colNames = meta.hint.columns ?? Object.keys(itemSchema.properties ?? {});
          subTableRows = Array.isArray(value) ? (value as Array<Record<string, unknown>>) : [];
          subTableColumns = colNames.map((col) => {
            const colSchema = itemSchema.properties?.[col];
            return {
              name: col,
              label: humanizeIdentifier(col),
              widget: inferWidgetForSchema(colSchema),
              required: itemRequired.has(col),
              options: colSchema?.enum?.map((v) => ({ value: v, label: humanizeIdentifier(v) })),
            };
          });
          subTableErrors = subTableRows.map((_r, rIdx) => {
            const rowErrs: Record<string, string | undefined> = {};
            for (const col of colNames) {
              const pathKey = `${meta.name}.${rIdx}.${col}`;
              const srv = serverErrors.value[pathKey];
              const cli = touchedFields.value[pathKey] ? clientErrors.value[pathKey] : undefined;
              rowErrs[col] = srv ?? cli;
            }
            return rowErrs;
          });

          onSubTableCellChange = (rIdx, colName, nextVal) => {
            const pathKey = `${meta.name}.${rIdx}.${colName}`;
            touchedFields.value = { ...touchedFields.value, [meta.name]: true, [pathKey]: true };
            if (pathKey in serverErrors.value) {
              const copy = { ...serverErrors.value };
              delete copy[pathKey];
              serverErrors.value = copy;
            }
            const existing = Array.isArray(formValues.value[meta.name])
              ? [...(formValues.value[meta.name] as Array<Record<string, unknown>>)]
              : [];
            const rowCopy = { ...(existing[rIdx] ?? {}), [colName]: nextVal };
            existing[rIdx] = rowCopy;
            formValues.value = { ...formValues.value, [meta.name]: existing };
            revalidateSubTable(meta, existing);
          };

          onSubTableCellBlur = (rIdx, colName) => {
            const pathKey = `${meta.name}.${rIdx}.${colName}`;
            touchedFields.value = { ...touchedFields.value, [meta.name]: true, [pathKey]: true };
          };

          onAddRow = () => {
            touchedFields.value = { ...touchedFields.value, [meta.name]: true };
            const existing = Array.isArray(formValues.value[meta.name])
              ? [...(formValues.value[meta.name] as Array<Record<string, unknown>>)]
              : [];
            const nextRows = [
              ...existing,
              createEmptySubTableRow(itemSchema, runtime.client.openApi, undefined, existing.length + 1),
            ];
            formValues.value = { ...formValues.value, [meta.name]: nextRows };
            revalidateSubTable(meta, nextRows);
          };

          onRemoveRow = (index) => {
            const existing = Array.isArray(formValues.value[meta.name])
              ? [...(formValues.value[meta.name] as Array<Record<string, unknown>>)]
              : [];
            existing.splice(index, 1);
            formValues.value = { ...formValues.value, [meta.name]: existing };
            revalidateSubTable(meta, existing);
          };
        }

        const lookupSearch = meta.hint.lookup
          ? async (query: string) => {
              const lookupCfg = meta.hint.lookup!;
              const valueField = lookupCfg.valueField ?? 'id';
              const searchOp = safeGetOperation(lookupCfg.searchOperationId);
              const filterProps = Object.keys(searchOp?.requestSchema?.properties ?? {});
              const queryKey = filterProps.includes('query')
                ? 'query'
                : filterProps.includes('name')
                  ? 'name'
                  : filterProps.includes('q')
                    ? 'q'
                    : filterProps[0];
              const trimmed = query.trim();
              const filters: Record<string, unknown> =
                trimmed && queryKey ? { [queryKey]: trimmed } : {};
              const page = await runtime.client.search<Record<string, unknown>>(
                lookupCfg.searchOperationId,
                {
                  filters,
                  pagination: { page: 0, size: 10 },
                },
              );
              return page.items.map((item) => ({
                value: String(item[valueField] ?? ''),
                label: runtime.client.formatLabel(lookupCfg.schema, item),
              }));
            }
          : undefined;

        const label = meta.hint.labelKey
          ? runtime.i18n(meta.hint.labelKey)
          : humanizeIdentifier(meta.name);
        const currencyFieldName = meta.mergedCurrencyField;

        return h(widgetKit.field, {
          key: meta.name,
          name: meta.name,
          label,
          placeholder: meta.hint.placeholderKey ? runtime.i18n(meta.hint.placeholderKey) : undefined,
          help: meta.hint.helpKey ? runtime.i18n(meta.hint.helpKey) : undefined,
          widget,
          customHook: meta.hint.customHook,
          value,
          onChange: (nextVal: unknown) => handleFieldValueChange(meta, nextVal),
          onBlur: () => handleFieldBlur(meta),
          currencyValue: currencyFieldName
            ? String(formValues.value[currencyFieldName] ?? 'EUR')
            : undefined,
          onCurrencyChange: currencyFieldName
            ? (cur: string) => {
                formValues.value = { ...formValues.value, [currencyFieldName]: cur };
              }
            : undefined,
          currencyOptions: ['EUR', 'USD', 'GBP', 'CHF'],
          options,
          error,
          readOnly: Boolean(meta.hint.readOnly),
          required: meta.required,
          autocomplete: meta.hint.autocomplete,
          lookupSearch,
          lookupInitialLabel:
            meta.hint.lookup && value
              ? lookupLabels.value[`${schemaName ?? ''}:${meta.name}`]?.[String(value)]
              : undefined,
          subTableRows,
          subTableColumns,
          subTableErrors,
          onSubTableCellChange,
          onSubTableCellBlur,
          onAddRow,
          onRemoveRow,
        });
      });
    };

    const renderBlockContent = (): VNodeChild => {
      const block = props.block;

      if (block.kind === 'content') {
        const links: ResolvedLinkItem[] | undefined = block.links?.map((l) => ({
          label: runtime.i18n(l.labelKey),
          to: l.to,
          externalHref: l.externalHref,
          openDialog: l.openDialog,
        }));
        const text = block.textTemplate
          ? interpolateTemplate(block.textTemplate, props.pageContext)
          : block.textKey
            ? runtime.i18n(block.textKey)
            : undefined;

        return h(widgetKit.content, {
          variant: (block.variant ?? 'prose') as ContentWidgetProps['variant'],
          title: block.titleKey ? runtime.i18n(block.titleKey) : undefined,
          subtitle: block.subtitleKey ? runtime.i18n(block.subtitleKey) : undefined,
          tone: block.tone,
          media: block.media,
          markdown: markdownText.value,
          text,
          links,
          onNavigate: (route: string) => pageHost?.navigate(route),
          onOpenDialog: (key: string) => pageHost?.openDialog(key),
        });
      }

      if (block.kind === 'view') {
        if (block.variant === 'table') {
          const op = block.operationId ? safeGetOperation(block.operationId) : undefined;
          const schemaName = block.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
          const schema = schemaName
            ? resolveSchema(runtime.client.openApi, schemaName).schema
            : undefined;
          const columnNames = block.columns ?? Object.keys(schema?.properties ?? {});

          const columns: TableColumnView[] = columnNames.map((col) => {
            const hint = runtime.client.resolveFieldHint(schemaName, col, block.fields);
            const propSchema = schema?.properties?.[col];
            return {
              key: col,
              label: hint.labelKey ? runtime.i18n(hint.labelKey) : humanizeIdentifier(col),
              widget: inferWidgetForSchema(propSchema, hint),
              sortable: propSchema?.type !== 'array' && propSchema?.type !== 'object',
              tones: hint.tones,
            };
          });

          const selectedIdVal = block.selectedIdFrom
            ? getPathValue(props.pageContext, block.selectedIdFrom)
            : undefined;
          const selectedId =
            selectedIdVal !== undefined && selectedIdVal !== null
              ? String(selectedIdVal)
              : undefined;

          const rows: TableRowView[] = tableRows.value.map((raw) => {
            const cells: Record<string, TableCellValue> = {};
            for (const col of columnNames) {
              const hint = runtime.client.resolveFieldHint(schemaName, col, block.fields);
              const propSchema = schema?.properties?.[col];
              const widget = inferWidgetForSchema(propSchema, hint);
              const val = raw[col];
              cells[col] = {
                raw: val,
                display: formatDisplayValue(
                  val,
                  { ...hint, widget },
                  raw,
                  lookupLabels.value,
                  schemaName,
                  col,
                ),
                widget,
                tone: widget === 'badge' ? (hint.tones?.[String(val)] ?? 'neutral') : undefined,
                subColumns: hint.columns,
              };
            }
            const firstCol = columnNames[0];
            const rowId =
              raw.id !== undefined
                ? String(raw.id)
                : firstCol && raw[firstCol] !== undefined
                  ? String(raw[firstCol])
                  : undefined;
            return {
              id: rowId,
              raw,
              cells,
              selected: Boolean(
                selectedId !== undefined && rowId !== undefined && rowId === selectedId,
              ),
              actions: buildRowActions(block.actions, raw),
            };
          });

          const quickFilters: QuickFilterView[] = (block.quickFilters ?? []).map((qf) => {
            const reqProp = resolveSchema(runtime.client.openApi, op?.requestSchema?.properties?.[qf]).schema;
            const options: SelectOption[] = (reqProp?.enum ?? []).map((v) => ({
              value: v,
              label: humanizeIdentifier(v),
            }));
            return {
              field: qf,
              label: humanizeIdentifier(qf),
              options,
              value: quickFilterValues.value[qf] ?? '',
            };
          });

          const wsMeta = pageHost?.workspaceMeta;
          const clickable =
            Boolean(block.onSelect) ||
            Boolean(wsMeta && wsMeta.role === 'list' && block.schema === wsMeta.schema) ||
            Boolean(
              block.schema &&
                Object.values(runtime.client.manifest.sourceWorkspaces).some(
                  (ws) => ws.schema === block.schema,
                ),
            );

          return h(widgetKit.table, {
            title: block.titleKey ? runtime.i18n(block.titleKey) : undefined,
            columns,
            rows,
            totalElements: tableTotal.value,
            page: tablePage.value,
            size: tableSize.value,
            sortField: tableSortField.value,
            sortDirection: tableSortDirection.value,
            quickFilters,
            loading: tableLoading.value,
            error: tableError.value,
            clickable,
            onSortChange: (field: string) => {
              if (tableSortField.value === field) {
                tableSortDirection.value = tableSortDirection.value === 'ASC' ? 'DESC' : 'ASC';
              } else {
                tableSortField.value = field;
                tableSortDirection.value = 'ASC';
              }
              tablePage.value = 0;
            },
            onPageChange: (page: number) => {
              tablePage.value = Math.max(0, page);
            },
            onQuickFilterChange: (field: string, value: string) => {
              quickFilterValues.value = { ...quickFilterValues.value, [field]: value };
              tablePage.value = 0;
            },
            onRowClick: handleRowSelection,
            onRowAction: (row: TableRowView, actionKey: string) => {
              void triggerDeclaredAction(actionKey, row.raw);
            },
          });
        }

        if (block.variant === 'list') {
          const op = block.operationId ? safeGetOperation(block.operationId) : undefined;
          const schemaName = block.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
          const schema = schemaName
            ? resolveSchema(runtime.client.openApi, schemaName).schema
            : undefined;

          let sourceItems: Array<Record<string, unknown>> = [];
          if (block.operationId) {
            sourceItems = tableRows.value;
          } else if (block.dataFrom) {
            const fromCtx = getPathValue(props.pageContext, block.dataFrom);
            if (Array.isArray(fromCtx)) {
              sourceItems = fromCtx as Array<Record<string, unknown>>;
            } else if (
              fromCtx &&
              typeof fromCtx === 'object' &&
              Array.isArray((fromCtx as Record<string, unknown>).items)
            ) {
              sourceItems = (fromCtx as { items: Array<Record<string, unknown>> }).items;
            }
          }

          const columnNames =
            block.columns ??
            (schema?.properties ? Object.keys(schema.properties) : Object.keys(sourceItems[0] ?? {}));

          const columns: TableColumnView[] = columnNames.map((col) => {
            const hint = runtime.client.resolveFieldHint(schemaName, col, block.fields);
            const propSchema = schema?.properties?.[col];
            return {
              key: col,
              label: hint.labelKey ? runtime.i18n(hint.labelKey) : humanizeIdentifier(col),
              widget: inferWidgetForSchema(propSchema, hint),
              sortable: false,
              tones: hint.tones,
            };
          });

          const selectedIdVal = block.selectedIdFrom
            ? getPathValue(props.pageContext, block.selectedIdFrom)
            : undefined;
          const selectedId =
            selectedIdVal !== undefined && selectedIdVal !== null
              ? String(selectedIdVal)
              : undefined;

          const rows: TableRowView[] = sourceItems.map((raw) => {
            const cells: Record<string, TableCellValue> = {};
            for (const col of columnNames) {
              const hint = runtime.client.resolveFieldHint(schemaName, col, block.fields);
              const propSchema = schema?.properties?.[col];
              const widget = inferWidgetForSchema(propSchema, hint);
              const val = raw[col];
              cells[col] = {
                raw: val,
                display: formatDisplayValue(
                  val,
                  { ...hint, widget },
                  raw,
                  lookupLabels.value,
                  schemaName,
                  col,
                ),
                widget,
                tone: widget === 'badge' ? (hint.tones?.[String(val)] ?? 'neutral') : undefined,
                subColumns: hint.columns,
              };
            }
            const firstCol = columnNames[0];
            const rowId =
              raw.id !== undefined
                ? String(raw.id)
                : firstCol && raw[firstCol] !== undefined
                  ? String(raw[firstCol])
                  : undefined;
            return {
              id: rowId,
              raw,
              cells,
              selected: Boolean(
                selectedId !== undefined && rowId !== undefined && rowId === selectedId,
              ),
              actions: buildRowActions(block.actions, raw),
            };
          });

          const wsMeta = pageHost?.workspaceMeta;
          const selectable =
            Boolean(block.onSelect) ||
            Boolean(block.selectedIdFrom) ||
            Boolean(wsMeta && wsMeta.role === 'list' && block.schema === wsMeta.schema);

          if (widgetKit.list) {
            return h(widgetKit.list, {
              title: block.titleKey ? runtime.i18n(block.titleKey) : undefined,
              subtitle: block.subtitleKey ? runtime.i18n(block.subtitleKey) : undefined,
              columns,
              rows,
              loading: block.operationId ? tableLoading.value : (pageHost?.loading ?? false),
              error: block.operationId ? tableError.value : pageHost?.error,
              selectable,
              onSelect: handleRowSelection,
              onRowAction: (row: TableRowView, actionKey: string) => {
                void triggerDeclaredAction(actionKey, row.raw);
              },
            });
          }

          return h(widgetKit.table, {
            title: block.titleKey ? runtime.i18n(block.titleKey) : undefined,
            columns,
            rows,
            totalElements: rows.length,
            page: 0,
            size: Math.max(1, rows.length),
            quickFilters: [],
            loading: block.operationId ? tableLoading.value : (pageHost?.loading ?? false),
            error: block.operationId ? tableError.value : pageHost?.error,
            clickable: selectable,
            onSortChange: () => undefined,
            onPageChange: () => undefined,
            onQuickFilterChange: () => undefined,
            onRowClick: handleRowSelection,
            onRowAction: (row: TableRowView, actionKey: string) => {
              void triggerDeclaredAction(actionKey, row.raw);
            },
          });
        }

        if (block.variant === 'detail') {
          const record = (getPathValue(props.pageContext, block.dataFrom ?? '$self') ?? {}) as Record<
            string,
            unknown
          >;
          const schemaName = block.schema;
          const schema = schemaName
            ? resolveSchema(runtime.client.openApi, schemaName).schema
            : undefined;

          const groups = block.sections ?? [
            {
              columns: 2,
              fields: Object.keys(schema?.properties ?? record).filter((k) => !k.startsWith('_')),
            },
          ];

          const sections: DetailSectionView[] = groups
            .filter((sec) => evaluateConditionRule(sec.visibleWhen, record))
            .map((sec) => {
              const fields: DetailFieldView[] = sec.fields
                .map((fieldName): DetailFieldView | undefined => {
                  const hint = runtime.client.resolveFieldHint(schemaName, fieldName, block.fields);
                  if (hint.hidden) {
                    return undefined;
                  }
                  const propSchema = schema?.properties?.[fieldName];
                  const widget = inferWidgetForSchema(propSchema, hint);
                  const raw = record[fieldName];
                  const subRows = Array.isArray(raw)
                    ? (raw as Array<Record<string, unknown>>)
                    : undefined;
                  const subColumns =
                    hint.columns ?? (subRows?.[0] ? Object.keys(subRows[0]) : undefined);
                  return {
                    key: fieldName,
                    label: hint.labelKey ? runtime.i18n(hint.labelKey) : humanizeIdentifier(fieldName),
                    raw,
                    display: formatDisplayValue(
                      raw,
                      { ...hint, widget },
                      record,
                      lookupLabels.value,
                      schemaName,
                      fieldName,
                    ),
                    widget,
                    tone: widget === 'badge' ? (hint.tones?.[String(raw)] ?? 'neutral') : undefined,
                    subColumns,
                    subRows,
                  };
                })
                .filter((f): f is DetailFieldView => f !== undefined);
              return {
                title: sec.titleKey ? runtime.i18n(sec.titleKey) : undefined,
                columns: sec.columns ?? 1,
                fields,
              };
            });

          return h(widgetKit.detail, {
            title: block.titleKey ? runtime.i18n(block.titleKey) : undefined,
            sections,
            loading: pageHost?.loading ?? false,
            error: pageHost?.error,
          });
        }

        if (block.variant === 'kpi') {
          const data = getPathValue(props.pageContext, block.dataFrom ?? '$self');
          const metrics: KpiMetricView[] = [];
          if (data && typeof data === 'object' && !Array.isArray(data)) {
            const record = data as Record<string, unknown>;
            for (const col of block.columns ?? Object.keys(record).filter((k) => !k.startsWith('_'))) {
              metrics.push({
                label: humanizeIdentifier(col),
                value: String(record[col] ?? '—'),
                tone: block.tone,
              });
            }
          }
          return h(widgetKit.kpi, {
            title: block.titleKey ? runtime.i18n(block.titleKey) : undefined,
            metrics,
          });
        }
      }

      if (block.kind === 'act') {
        if (isFlowBarAct.value) {
          return h(widgetKit.flowBar, {
            flows: flowBarFlows.value,
            disabled: submitting.value,
            loadingFlowId: loadingFlowId.value,
            onTrigger: (flow: FlowBarItemView) => {
              if (!flow.blockedReason) {
                void handleFlowTrigger(flow);
              }
            },
          });
        }

        if (isOverlayAct.value) {
          return h(widgetKit.button, {
            label: block.titleKey
              ? runtime.i18n(block.titleKey)
              : block.operationId
                ? humanizeIdentifier(block.operationId)
                : 'Open',
            tone: block.tone ?? 'primary',
            variant: 'solid',
            type: 'button',
            disabled: submitting.value,
            loading: false,
            operationId: block.operationId,
            onClick: () => {
              const op = activeOperation.value;
              if (!op) {
                return;
              }
              openOperationDialog(
                op,
                block.titleKey ? runtime.i18n(block.titleKey) : humanizeIdentifier(op.operationId),
                block.variant === 'drawer' ? 'drawer' : 'modal',
                block.fields,
              );
            },
          });
        }

        if (isButtonAct.value && directButtonState.value) {
          return h(widgetKit.button, {
            label: directButtonState.value.label,
            tone: block.tone ?? 'primary',
            variant: 'solid',
            type: 'button',
            disabled: submitting.value || directButtonState.value.guardedOut,
            loading: submitting.value,
            shortcut: formatShortcutDisplay(block.shortcut),
            blockedReason: directButtonState.value.blockedReason,
            operationId: directButtonState.value.operationId,
            onClick: handleDirectButtonClick,
          });
        }

        return h('div', { class: 'pl-act-inline' }, [
          block.titleKey ? h('h2', { class: 'pl-act-title' }, runtime.i18n(block.titleKey)) : null,
          formError.value
            ? h('div', { class: 'pl-form-error alert alert-danger', role: 'alert' }, formError.value)
            : null,
          formFields.value.length > 0
            ? h(
                'form',
                {
                  novalidate: true,
                  onSubmit: (e: Event) => {
                    void handleSubmitForm(e, activeOperation.value);
                  },
                },
                [
                  ...renderFormFields(activeOperation.value),
                  h('div', { class: 'pl-act-actions mt-3' }, [
                    h(widgetKit.button, {
                      label: block.submitLabelKey ? runtime.i18n(block.submitLabelKey) : 'Submit',
                      tone: block.tone ?? 'primary',
                      variant: 'solid',
                      type: 'submit',
                      disabled: submitting.value,
                      loading: submitting.value,
                      operationId: block.operationId,
                    }),
                  ]),
                ],
              )
            : null,
        ]);
      }

      if (block.kind === 'custom') {
        const hookId = block.customHook;
        const CustomComp = hookId ? runtime.customHooks.blocks?.[hookId] : undefined;
        if (!CustomComp) {
          return h(
            'div',
            { class: 'alert alert-warning', role: 'alert' },
            `Custom hook '${hookId}' is not registered.`,
          );
        }
        const resolvedInputs: Record<string, unknown> = {};
        for (const [k, path] of Object.entries(block.inputs ?? {})) {
          resolvedInputs[k] = getPathValue(props.pageContext, path);
        }
        if (block.actions && Object.keys(block.actions).length > 0) {
          resolvedInputs.onAction = (actionKey: string, payload?: Record<string, unknown>) =>
            triggerDeclaredAction(actionKey, payload);
        }
        return h(CustomComp, resolvedInputs);
      }

      return null;
    };

    return () => {
      const block = props.block;
      const pendingConfirm = confirmState.value;

      return h(
        'div',
        {
          'data-pl-block': block.kind,
          'data-pl-variant': block.variant || undefined,
          'data-pl-operation': block.operationId || undefined,
          'data-pl-hook': block.customHook || undefined,
        },
        [
          renderBlockContent(),

          actDialogOpen.value
            ? h(
                widgetKit.dialog,
                {
                  open: true,
                  dialogId: modalOperation.value?.operationId ?? 'act',
                  dialogRole: 'dialog',
                  title: actDialogTitle.value,
                  presentation: actDialogPresentation.value,
                  onClose: () => {
                    actDialogOpen.value = false;
                    formError.value = undefined;
                  },
                },
                {
                  default: () => [
                    formError.value
                      ? h(
                          'div',
                          { class: 'pl-form-error alert alert-danger', role: 'alert' },
                          formError.value,
                        )
                      : null,
                    formFields.value.length > 0
                      ? h(
                          'form',
                          {
                            novalidate: true,
                            onSubmit: (e: Event) => {
                              void handleSubmitForm(e, modalOperation.value);
                            },
                          },
                          [
                            ...renderFormFields(modalOperation.value),
                            h('div', { class: 'd-flex justify-content-end gap-2 mt-3' }, [
                              h(widgetKit.button, {
                                label: 'Cancel',
                                tone: 'neutral',
                                variant: 'outline',
                                type: 'button',
                                disabled: submitting.value,
                                loading: false,
                                confirmRole: 'dismiss',
                                onClick: () => {
                                  actDialogOpen.value = false;
                                  formError.value = undefined;
                                },
                              }),
                              h(widgetKit.button, {
                                label: block.submitLabelKey
                                  ? runtime.i18n(block.submitLabelKey)
                                  : 'Submit',
                                tone: block.tone ?? 'primary',
                                variant: 'solid',
                                type: 'submit',
                                disabled: submitting.value,
                                loading: submitting.value,
                                operationId: modalOperation.value?.operationId ?? block.operationId,
                              }),
                            ]),
                          ],
                        )
                      : null,
                  ],
                },
              )
            : null,

          pendingConfirm
            ? h(
                widgetKit.dialog,
                {
                  open: true,
                  dialogId: 'confirm',
                  dialogRole: 'alertdialog',
                  title: 'Confirm Action',
                  presentation: 'modal',
                  onClose: () => {
                    confirmState.value = undefined;
                  },
                },
                {
                  default: () => [
                    h('p', { class: 'mb-3' }, pendingConfirm.message),
                    h('div', { class: 'd-flex justify-content-end gap-2' }, [
                      h(widgetKit.button, {
                        label: 'Cancel',
                        tone: 'neutral',
                        variant: 'outline',
                        type: 'button',
                        disabled: submitting.value,
                        loading: false,
                        confirmRole: 'dismiss',
                        onClick: () => {
                          confirmState.value = undefined;
                        },
                      }),
                      h(widgetKit.button, {
                        label: 'Confirm',
                        tone: 'danger',
                        variant: 'solid',
                        type: 'button',
                        disabled: submitting.value,
                        loading: submitting.value,
                        confirmRole: 'accept',
                        onClick: () => {
                          const action = pendingConfirm.action;
                          confirmState.value = undefined;
                          void action();
                        },
                      }),
                    ]),
                  ],
                },
              )
            : null,
        ],
      );
    };
  },
});
