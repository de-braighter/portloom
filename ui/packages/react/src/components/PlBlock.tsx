import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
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

export interface PlBlockProps {
  block: Block;
  pageContext: Record<string, unknown>;
}

interface PendingConfirmState {
  message: string;
  action: () => Promise<void>;
}

export function PlBlock({ block, pageContext }: PlBlockProps) {
  const widgetKit = useWidgetKit();
  const { client, i18n, contentLoader, customHooks } = usePortloomRuntime();
  const toast = usePortloomToast();
  const pageHost = usePortloomPageHost();

  const safeGetOperation = useCallback(
    (operationId: string): ResolvedOperation | undefined => {
      try {
        return client.getOperation(operationId);
      } catch {
        return undefined;
      }
    },
    [client],
  );

  // Content state
  const [markdownText, setMarkdownText] = useState<string | undefined>(undefined);

  // Table / List query state
  const [tableRows, setTableRows] = useState<Array<Record<string, unknown>>>([]);
  const [tableTotal, setTableTotal] = useState(0);
  const [tablePage, setTablePage] = useState(0);
  const [tableSize] = useState(20);
  const [tableSortField, setTableSortField] = useState<string | undefined>(undefined);
  const [tableSortDirection, setTableSortDirection] = useState<SortDirection>('ASC');
  const [quickFilterValues, setQuickFilterValues] = useState<Record<string, string>>({});
  const [cardsSearchQuery, setCardsSearchQuery] = useState('');
  const [tableLoading, setTableLoading] = useState(false);
  const [tableError, setTableError] = useState<string | undefined>(undefined);
  const [lookupLabels, setLookupLabels] = useState<Record<string, Record<string, string>>>({});
  const [tableLiveTick, setTableLiveTick] = useState(0);

  const activeOperation = useMemo(
    () => (block.operationId ? safeGetOperation(block.operationId) : undefined),
    [block.operationId, safeGetOperation],
  );

  const isOverlayAct = block.kind === 'act' && (block.variant === 'modal' || block.variant === 'drawer');
  const isFlowBarAct =
    block.kind === 'act' &&
    (block.variant === 'flow-bar' || (Boolean(block.allowedFlowsFrom) && !block.operationId));

  const isButtonAct = useMemo(() => {
    if (block.kind !== 'act' || !block.operationId || isOverlayAct || isFlowBarAct) {
      return false;
    }
    if (block.variant === 'button' || block.allowedFlowsFrom) {
      return true;
    }
    const propCount = Object.keys(activeOperation?.requestSchema?.properties ?? {}).length;
    return propCount === 0;
  }, [block, isOverlayAct, isFlowBarAct, activeOperation]);

  const initialInlineBuiltForm = useMemo(() => {
    if (
      block.kind !== 'act' ||
      isOverlayAct ||
      isFlowBarAct ||
      isButtonAct ||
      !activeOperation?.requestSchema
    ) {
      return undefined;
    }
    const rawInitial = block.initialFrom ? getPathValue(pageContext, block.initialFrom) : undefined;
    const initialRecord =
      rawInitial && typeof rawInitial === 'object' && !Array.isArray(rawInitial)
        ? (rawInitial as Record<string, unknown>)
        : undefined;
    return buildInitialFormState(
      activeOperation.requestSchemaName,
      activeOperation.requestSchema,
      client.manifest,
      client.openApi,
      block.fields,
      initialRecord,
    );
    // Only used for synchronous first-render / SSR initialization.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Act / Form state
  const [submitting, setSubmitting] = useState(false);
  const [loadingFlowId, setLoadingFlowId] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<string | undefined>(undefined);
  const [formValues, setFormValues] = useState<Record<string, unknown>>(
    () => initialInlineBuiltForm?.values ?? {},
  );
  const [formFields, setFormFields] = useState<BuiltFormFieldMeta[]>(
    () => initialInlineBuiltForm?.fields ?? [],
  );
  const [mergedCurrencyFields, setMergedCurrencyFields] = useState<Set<string>>(
    () => initialInlineBuiltForm?.mergedCurrencyFields ?? new Set(),
  );
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [actDialogOpen, setActDialogOpen] = useState(false);
  const [actDialogTitle, setActDialogTitle] = useState<string | undefined>(undefined);
  const [actDialogPresentation, setActDialogPresentation] = useState<'modal' | 'drawer'>('modal');
  const [modalOperation, setModalOperation] = useState<ResolvedOperation | undefined>(undefined);
  const [confirmState, setConfirmState] = useState<PendingConfirmState | undefined>(undefined);

  // Load markdown content for content blocks.
  useEffect(() => {
    if (block.kind !== 'content' || !block.markdownRef) {
      return;
    }
    let cancelled = false;
    void Promise.resolve(contentLoader(block.markdownRef)).then((text) => {
      if (!cancelled) {
        setMarkdownText(text);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [block.kind, block.markdownRef, contentLoader]);

  const prefetchLookupLabels = useCallback(
    async (schemaName: string, rows: Array<Record<string, unknown>>) => {
      const schemaFields = client.manifest.schemas[schemaName]?.fields ?? {};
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
          const res = await client.search<Record<string, unknown>>(
            hint.lookup.searchOperationId,
            { pagination: { page: 0, size: 100 } },
          );
          const additions: Record<string, string> = {};
          for (const item of res.items) {
            const id = item[valueField];
            if (id !== undefined && id !== null) {
              additions[String(id)] = client.formatLabel(hint.lookup.schema, item);
            }
          }
          setLookupLabels((prev) => ({
            ...prev,
            [cacheKey]: { ...(prev[cacheKey] ?? {}), ...additions },
          }));
        } catch {
          // Non-fatal fallback: raw ID remains displayed.
        }
      }
    },
    [client],
  );

  // Resolve fixedFilter dependencies deterministically for table/list queries.
  const fixedFilterResolution = useMemo(() => {
    const resolved: Record<string, unknown> = {};
    let missing = false;
    for (const [k, path] of Object.entries(block.fixedFilter ?? {})) {
      const val = getPathValue(pageContext, path);
      if (val === undefined || val === null) {
        missing = true;
      } else {
        resolved[k] = val;
      }
    }
    return { resolved, missing, key: JSON.stringify(resolved) };
  }, [block.fixedFilter, pageContext]);

  const quickFiltersKey = useMemo(() => JSON.stringify(quickFilterValues), [quickFilterValues]);
  const refreshTick = pageHost?.refreshTick ?? 0;

  // Load table/list/cards rows whenever query inputs change.
  useEffect(() => {
    if (
      block.kind !== 'view' ||
      (block.variant !== 'table' && block.variant !== 'list' && block.variant !== 'cards') ||
      !block.operationId ||
      fixedFilterResolution.missing
    ) {
      return;
    }

    let cancelled = false;
    setTableLoading(true);
    setTableError(undefined);

    const filters: Record<string, unknown> = { ...fixedFilterResolution.resolved };
    for (const [k, v] of Object.entries(quickFilterValues)) {
      if (v) {
        filters[k] = v;
      }
    }
    if (block.variant === 'cards' && cardsSearchQuery.trim()) {
      const op = safeGetOperation(block.operationId);
      const filterProps = Object.keys(op?.requestSchema?.properties ?? {});
      const queryKey = filterProps.includes('query')
        ? 'query'
        : filterProps.includes('q')
          ? 'q'
          : filterProps.includes('name')
            ? 'name'
            : undefined;
      if (queryKey) {
        filters[queryKey] = cardsSearchQuery.trim();
      }
    }
    const sort = tableSortField
      ? [{ field: tableSortField, direction: tableSortDirection }]
      : undefined;
    const effectivePageSize = block.variant === 'cards' ? 100 : tableSize;

    void (async () => {
      try {
        const resp = await client.search<Record<string, unknown>>(block.operationId!, {
          filters,
          pagination: { page: tablePage, size: effectivePageSize },
          sort,
        });
        if (cancelled) {
          return;
        }
        setTableRows(resp.items);
        setTableTotal(resp.totalElements);

        const op = safeGetOperation(block.operationId!);
        const schemaName = block.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
        if (schemaName) {
          await prefetchLookupLabels(schemaName, resp.items);
        }
      } catch (err) {
        if (!cancelled) {
          setTableError(err instanceof Error ? err.message : 'Failed to load data.');
        }
      } finally {
        if (!cancelled) {
          setTableLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    block.kind,
    block.variant,
    block.operationId,
    block.schema,
    client,
    fixedFilterResolution.missing,
    fixedFilterResolution.key,
    quickFiltersKey,
    cardsSearchQuery,
    tablePage,
    tableSize,
    tableSortField,
    tableSortDirection,
    refreshTick,
    tableLiveTick,
    safeGetOperation,
    prefetchLookupLabels,
  ]);

  // Subscribe to live invalidations for table/list/cards blocks.
  useEffect(() => {
    if (
      block.kind !== 'view' ||
      (block.variant !== 'table' && block.variant !== 'list' && block.variant !== 'cards') ||
      !block.operationId
    ) {
      return;
    }
    const op = safeGetOperation(block.operationId);
    const topic = block.schema ?? op?.responseItemSchemaName ?? block.operationId;
    const sub = client.subscribeLive([topic, '*'], () => {
      setTableLiveTick((n) => n + 1);
    });
    return () => {
      sub.unsubscribe();
    };
  }, [block.kind, block.variant, block.operationId, block.schema, client, safeGetOperation]);

  // Prefetch lookup labels for detail views.
  useEffect(() => {
    if (block.kind !== 'view' || block.variant !== 'detail' || !block.schema) {
      return;
    }
    const record = getPathValue(pageContext, block.dataFrom ?? '$self');
    if (record && typeof record === 'object' && !Array.isArray(record)) {
      void prefetchLookupLabels(block.schema, [record as Record<string, unknown>]);
    }
  }, [block.kind, block.variant, block.schema, block.dataFrom, pageContext, prefetchLookupLabels]);

  const initFormForOperation = useCallback(
    (
      op: ResolvedOperation,
      blockOverrides?: Record<string, FieldHint>,
      initialRecord?: Record<string, unknown>,
    ) => {
      if (!op.requestSchema) {
        return;
      }
      const built = buildInitialFormState(
        op.requestSchemaName,
        op.requestSchema,
        client.manifest,
        client.openApi,
        blockOverrides,
        initialRecord,
      );
      formValuesRef.current = built.values;
      setFormValues(built.values);
      setFormFields(built.fields);
      setMergedCurrencyFields(built.mergedCurrencyFields);
      setTouchedFields({});
      setClientErrors({});
      setServerErrors({});
      setFormError(undefined);
    },
    [client],
  );

  const initialFromRecord = useMemo<Record<string, unknown> | undefined>(() => {
    if (!block.initialFrom) {
      return undefined;
    }
    const raw = getPathValue(pageContext, block.initialFrom);
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  }, [block.initialFrom, pageContext]);

  const initialFromKey = useMemo(
    () => (initialFromRecord ? JSON.stringify(initialFromRecord) : ''),
    [initialFromRecord],
  );

  // Initialize inline form when block renders an inline operation (and re-sync when initialFrom loads/updates).
  useEffect(() => {
    if (
      block.kind === 'act' &&
      !isOverlayAct &&
      !isFlowBarAct &&
      !isButtonAct &&
      activeOperation?.requestSchema
    ) {
      initFormForOperation(activeOperation, block.fields, initialFromRecord);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    block.kind,
    block.fields,
    isOverlayAct,
    isFlowBarAct,
    isButtonAct,
    activeOperation,
    initFormForOperation,
    initialFromKey,
  ]);

  const pageContextRef = useRef(pageContext);
  pageContextRef.current = pageContext;

  const executeOperation = useCallback(
    async (
      op: ResolvedOperation,
      body: unknown,
      bindFormErrors: boolean,
      reactionOverride?: Reaction,
      extraPathSource?: Record<string, unknown>,
    ): Promise<boolean> => {
      setSubmitting(true);
      setFormError(undefined);
      try {
        const ctx = pageContextRef.current;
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

        const result = await client.invoke(op.operationId, {
          pathParams: Object.keys(pathParams).length > 0 ? pathParams : undefined,
          body,
        });

        const reaction = reactionOverride ?? block.onSuccess;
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
          setServerErrors(parsed.fieldErrors);
          const touched: Record<string, boolean> = {};
          for (const key of Object.keys(parsed.fieldErrors)) {
            touched[key] = true;
          }
          setTouchedFields((prev) => ({ ...prev, ...touched }));
          setFormError(parsed.bannerMessage ?? 'Request failed.');
        } else {
          const msg = err instanceof Error ? err.message : 'Request failed.';
          setFormError(msg);
          toast.show(msg, 'danger');
        }
        return false;
      } finally {
        setSubmitting(false);
      }
    },
    [client, block.onSuccess, pageHost, toast],
  );

  const openConfirm = useCallback((message: string, action: () => Promise<void>) => {
    setConfirmState({ message, action });
  }, []);

  const openOperationDialog = useCallback(
    (
      op: ResolvedOperation,
      title: string,
      presentation: 'modal' | 'drawer',
      blockOverrides?: Record<string, FieldHint>,
    ) => {
      setModalOperation(op);
      setActDialogTitle(title);
      setActDialogPresentation(presentation);
      setFormError(undefined);
      if (op.requestSchema) {
        initFormForOperation(op, blockOverrides);
      }
      setActDialogOpen(true);
    },
    [initFormForOperation],
  );

  const triggerDeclaredAction = useCallback(
    async (actionKey: string, payload?: Record<string, unknown>): Promise<boolean> => {
      const binding: ActionBinding | undefined = block.actions?.[actionKey];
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
          ? coerceSchemaValue(payload ?? {}, op.requestSchema, client.openApi)
          : undefined;
        return executeOperation(op, body, false, binding.onSuccess, payload);
      };
      if (binding.confirmKey) {
        openConfirm(i18n(binding.confirmKey), async () => {
          await run();
        });
        return true;
      }
      return run();
    },
    [block.actions, safeGetOperation, client.openApi, executeOperation, openConfirm, i18n],
  );

  const buildRowActions = useCallback(
    (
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
          label: binding.labelKey ? i18n(binding.labelKey) : humanizeIdentifier(key),
          tone: binding.tone ?? 'neutral',
          shortcut: formatShortcutDisplay(binding.shortcut),
        });
      }
      return items.length > 0 ? items : undefined;
    },
    [i18n],
  );

  const handleRowSelection = useCallback(
    (row: TableRowView) => {
      if (block.onSelect) {
        void pageHost?.runReaction(block.onSelect, row.raw);
        return;
      }
      if (!row.id) {
        return;
      }
      const wsMeta = pageHost?.workspaceMeta;
      const matchingWs =
        wsMeta?.schema === block.schema
          ? wsMeta
          : Object.entries(client.manifest.sourceWorkspaces).find(
              ([, ws]) => ws.schema === block.schema,
            )?.[1];
      if (matchingWs) {
        const base =
          'detailRoute' in matchingWs ? matchingWs.detailRoute : `${matchingWs.basePath}/:id`;
        pageHost?.navigate(base.replace(':id', encodeURIComponent(row.id)));
      }
    },
    [block.onSelect, block.schema, client.manifest.sourceWorkspaces, pageHost],
  );

  const flowBarFlows = useMemo<FlowBarItemView[]>(() => {
    if (!isFlowBarAct) {
      return [];
    }
    const path = block.allowedFlowsFrom ?? '$self.allowedFlows';
    const rawFlows = getPathValue(pageContext, path) ?? getPathValue(pageContext, '$self._allowedFlows');
    const rawBlocked =
      getPathValue(pageContext, deriveBlockedFlowsPath(path)) ??
      getPathValue(pageContext, '$self._blockedFlows');
    const blockedMap =
      rawBlocked && typeof rawBlocked === 'object' && !Array.isArray(rawBlocked)
        ? (rawBlocked as Record<string, string>)
        : {};
    const flowUxMap = {
      ...(pageHost?.flowUx ?? {}),
      ...(block.flowUx ?? {}),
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
        label: ux?.labelKey ? i18n(ux.labelKey) : humanizeIdentifier(opId),
        tone: ux?.tone ?? 'neutral',
        shortcut: formatShortcutDisplay(ux?.shortcut),
        rawShortcut: ux?.shortcut,
        blockedReason,
        confirmMessage: ux?.confirmKey ? i18n(ux.confirmKey) : undefined,
        variant: ux?.variant ?? (hasInputs ? 'modal' : 'button'),
        hasInputs,
      };
    });
  }, [isFlowBarAct, block.allowedFlowsFrom, block.flowUx, pageContext, pageHost?.flowUx, safeGetOperation, i18n]);

  const handleFlowTrigger = useCallback(
    async (flow: FlowBarItemView) => {
      const op = safeGetOperation(flow.operationId);
      if (!op) {
        return;
      }
      if (flow.hasInputs) {
        openOperationDialog(op, flow.label, flow.variant === 'drawer' ? 'drawer' : 'modal');
        return;
      }
      const run = async () => {
        setLoadingFlowId(flow.operationId);
        try {
          await executeOperation(op, undefined, false);
        } finally {
          setLoadingFlowId(undefined);
        }
      };
      if (flow.confirmMessage) {
        openConfirm(flow.confirmMessage, run);
      } else {
        await run();
      }
    },
    [safeGetOperation, openOperationDialog, executeOperation, openConfirm],
  );

  const directButtonState = useMemo(() => {
    if (!isButtonAct) {
      return undefined;
    }
    const opId = block.operationId;
    let blockedReason: string | undefined;
    let guardedOut = false;

    if (block.allowedFlowsFrom && opId) {
      const rawAllowed =
        getPathValue(pageContext, block.allowedFlowsFrom) ??
        getPathValue(pageContext, '$self._allowedFlows');
      const allowed = Array.isArray(rawAllowed) ? rawAllowed.map(String) : [];
      if (!allowed.includes(opId)) {
        guardedOut = true;
        const rawBlocked =
          getPathValue(pageContext, deriveBlockedFlowsPath(block.allowedFlowsFrom)) ??
          getPathValue(pageContext, '$self._blockedFlows');
        if (rawBlocked && typeof rawBlocked === 'object' && !Array.isArray(rawBlocked)) {
          blockedReason = (rawBlocked as Record<string, string>)[opId];
        }
      }
    }

    return {
      label: block.submitLabelKey
        ? i18n(block.submitLabelKey)
        : block.titleKey
          ? i18n(block.titleKey)
          : humanizeIdentifier(opId ?? 'Run'),
      blockedReason,
      guardedOut,
      operationId: opId,
    };
  }, [isButtonAct, block, pageContext, i18n]);

  const handleDirectButtonClick = useCallback(() => {
    if (!directButtonState || directButtonState.guardedOut || !activeOperation) {
      return;
    }
    const run = async () => {
      await executeOperation(activeOperation, undefined, false);
    };
    if (block.confirmKey) {
      openConfirm(i18n(block.confirmKey), run);
    } else {
      void run();
    }
  }, [directButtonState, activeOperation, executeOperation, block.confirmKey, openConfirm, i18n]);

  // Global keyboard shortcut listener reading latest state through refs (avoids stale closures).
  const shortcutStateRef = useRef({
    actDialogOpen,
    confirmOpen: Boolean(confirmState),
    submitting,
    isFlowBarAct,
    isButtonAct,
    block,
    flowBarFlows,
    directButtonState,
    handleFlowTrigger,
    handleDirectButtonClick,
  });
  shortcutStateRef.current = {
    actDialogOpen,
    confirmOpen: Boolean(confirmState),
    submitting,
    isFlowBarAct,
    isButtonAct,
    block,
    flowBarFlows,
    directButtonState,
    handleFlowTrigger,
    handleDirectButtonClick,
  };

  useEffect(() => {
    if (block.kind !== 'act' || typeof globalThis.window?.addEventListener !== 'function') {
      return;
    }
    const onKeydown = (event: KeyboardEvent) => {
      const s = shortcutStateRef.current;
      if (s.actDialogOpen || s.confirmOpen || s.submitting) {
        return;
      }
      if (s.isFlowBarAct) {
        for (const flow of s.flowBarFlows) {
          if (
            flow.rawShortcut &&
            !flow.blockedReason &&
            matchesShortcutEvent(flow.rawShortcut, event)
          ) {
            event.preventDefault();
            void s.handleFlowTrigger(flow);
            return;
          }
        }
      } else if (
        s.isButtonAct &&
        s.block.shortcut &&
        s.directButtonState &&
        !s.directButtonState.guardedOut &&
        matchesShortcutEvent(s.block.shortcut, event)
      ) {
        event.preventDefault();
        s.handleDirectButtonClick();
      }
    };
    globalThis.window.addEventListener('keydown', onKeydown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeydown);
    };
  }, [block.kind]);

  const visibleFormFields = useMemo(
    () =>
      formFields.filter((meta) => {
        if (meta.hidden || mergedCurrencyFields.has(meta.name)) {
          return false;
        }
        if (meta.hint.visibleWhen) {
          return evaluateConditionRule(meta.hint.visibleWhen, formValues);
        }
        return true;
      }),
    [formFields, mergedCurrencyFields, formValues],
  );

  const formFieldsRef = useRef(formFields);
  formFieldsRef.current = formFields;

  const submitCurrentFormValues = useCallback(
    async (candidateValues: Record<string, unknown>) => {
      if (!activeOperation) {
        return;
      }
      const validation = validateFormValues(candidateValues, formFieldsRef.current, client.openApi);
      setClientErrors(validation.errors);
      if (!validation.valid) {
        return;
      }
      const payload = coerceSchemaValue(candidateValues, activeOperation.requestSchema, client.openApi);
      await executeOperation(activeOperation, payload, true);
    },
    [activeOperation, client.openApi, executeOperation],
  );

  const handleFieldValueChange = useCallback(
    (meta: BuiltFormFieldMeta, nextValue: unknown) => {
      const nextValues = { ...formValuesRef.current, [meta.name]: nextValue };
      formValuesRef.current = nextValues;
      setFormValues(nextValues);
      setTouchedFields((prev) => ({ ...prev, [meta.name]: true }));
      setServerErrors((prev) => {
        if (!(meta.name in prev)) return prev;
        const copy = { ...prev };
        delete copy[meta.name];
        return copy;
      });
      const errMsg = validateSingleField(meta, nextValue, client.openApi);
      setClientErrors((prev) => {
        const copy = { ...prev };
        if (errMsg) {
          copy[meta.name] = errMsg;
        } else {
          delete copy[meta.name];
        }
        return copy;
      });

      const widget = inferWidgetForSchema(meta.schema, meta.hint);
      const isDiscreteWidget =
        widget === 'radio' ||
        widget === 'radio-cards' ||
        widget === 'checkbox-cards' ||
        widget === 'select' ||
        widget === 'toggle';
      if (block.autoSubmit && !actDialogOpen && isDiscreteWidget && !errMsg) {
        void submitCurrentFormValues(nextValues);
      }
    },
    [client.openApi, block.autoSubmit, actDialogOpen, submitCurrentFormValues],
  );

  const formValuesRef = useRef(formValues);
  formValuesRef.current = formValues;

  const handleFieldBlur = useCallback(
    (meta: BuiltFormFieldMeta) => {
      setTouchedFields((prev) => ({ ...prev, [meta.name]: true }));
      const errMsg = validateSingleField(meta, formValuesRef.current[meta.name], client.openApi);
      setClientErrors((errPrev) => {
        const copy = { ...errPrev };
        if (errMsg) {
          copy[meta.name] = errMsg;
        } else {
          delete copy[meta.name];
        }
        return copy;
      });
      const widget = inferWidgetForSchema(meta.schema, meta.hint);
      const isDiscreteWidget =
        widget === 'radio' ||
        widget === 'radio-cards' ||
        widget === 'checkbox-cards' ||
        widget === 'select' ||
        widget === 'toggle';
      if (block.autoSubmit && !actDialogOpen && !isDiscreteWidget && !errMsg) {
        void submitCurrentFormValues(formValuesRef.current);
      }
    },
    [client.openApi, block.autoSubmit, actDialogOpen, submitCurrentFormValues],
  );

  const revalidateSubTable = useCallback(
    (meta: BuiltFormFieldMeta, nextRows: Array<Record<string, unknown>>) => {
      const result = validateFormValues({ [meta.name]: nextRows }, [meta], client.openApi);
      setClientErrors((prev) => {
        const copy: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k !== meta.name && !k.startsWith(`${meta.name}.`)) {
            copy[k] = v;
          }
        }
        return { ...copy, ...result.errors };
      });
    },
    [client.openApi],
  );

  const handleSubmitForm = async (
    event: FormEvent<HTMLFormElement>,
    op: ResolvedOperation | undefined,
  ) => {
    event.preventDefault();
    if (!op) {
      return;
    }

    const currentValues = formValuesRef.current;
    const allTouched: Record<string, boolean> = {};
    for (const meta of formFields) {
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
    setTouchedFields(allTouched);
    setFormError(undefined);

    const validation = validateFormValues(currentValues, formFields, client.openApi);
    setClientErrors(validation.errors);
    if (!validation.valid) {
      setFormError('Please correct the highlighted fields.');
      return;
    }

    const payload = coerceSchemaValue(currentValues, op.requestSchema, client.openApi);
    const ok = await executeOperation(op, payload, true);
    if (ok && actDialogOpen) {
      setActDialogOpen(false);
    }
  };

  const renderFormFields = (op: ResolvedOperation | undefined) => {
    const Field = widgetKit.field;
    const schemaName = op?.requestSchemaName;

    return visibleFormFields.map((meta) => {
      const widget = inferWidgetForSchema(meta.schema, meta.hint);
      const value = formValues[meta.name];
      const itemEnum =
        meta.schema.type === 'array' && meta.schema.items
          ? (resolveSchema(client.openApi, meta.schema.items).schema ?? meta.schema.items).enum
          : undefined;
      const enumSource = meta.schema.enum ?? itemEnum;
      const options: SelectOption[] | undefined = enumSource?.map((v) => ({
        value: v,
        label: humanizeIdentifier(v),
        description: meta.hint.optionDescriptions?.[v]
          ? i18n(meta.hint.optionDescriptions[v])
          : undefined,
      }));
      const serverErr = serverErrors[meta.name];
      const clientErr = clientErrors[meta.name];
      const error = serverErr ?? (touchedFields[meta.name] ? clientErr : undefined);

      let subTableRows: Array<Record<string, unknown>> | undefined;
      let subTableColumns: SubTableColumnView[] | undefined;
      let subTableErrors: Array<Record<string, string | undefined>> | undefined;
      let onSubTableCellChange: ((rIdx: number, colName: string, val: unknown) => void) | undefined;
      let onSubTableCellBlur: ((rIdx: number, colName: string) => void) | undefined;
      let onAddRow: (() => void) | undefined;
      let onRemoveRow: ((index: number) => void) | undefined;

      if (widget === 'sub-table' && meta.schema.items) {
        const itemSchema = resolveSchema(client.openApi, meta.schema.items).schema ?? meta.schema.items;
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
            const srv = serverErrors[pathKey];
            const cli = touchedFields[pathKey] ? clientErrors[pathKey] : undefined;
            rowErrs[col] = srv ?? cli;
          }
          return rowErrs;
        });

        onSubTableCellChange = (rIdx, colName, nextVal) => {
          const pathKey = `${meta.name}.${rIdx}.${colName}`;
          setTouchedFields((prev) => ({ ...prev, [meta.name]: true, [pathKey]: true }));
          setServerErrors((prev) => {
            if (!(pathKey in prev)) return prev;
            const copy = { ...prev };
            delete copy[pathKey];
            return copy;
          });
          const existing = Array.isArray(formValuesRef.current[meta.name])
            ? [...(formValuesRef.current[meta.name] as Array<Record<string, unknown>>)]
            : [];
          const rowCopy = { ...(existing[rIdx] ?? {}), [colName]: nextVal };
          existing[rIdx] = rowCopy;
          formValuesRef.current = { ...formValuesRef.current, [meta.name]: existing };
          setFormValues((prev) => ({ ...prev, [meta.name]: existing }));
          revalidateSubTable(meta, existing);
        };

        onSubTableCellBlur = (rIdx, colName) => {
          const pathKey = `${meta.name}.${rIdx}.${colName}`;
          setTouchedFields((prev) => ({ ...prev, [meta.name]: true, [pathKey]: true }));
        };

        onAddRow = () => {
          setTouchedFields((prev) => ({ ...prev, [meta.name]: true }));
          const existing = Array.isArray(formValuesRef.current[meta.name])
            ? [...(formValuesRef.current[meta.name] as Array<Record<string, unknown>>)]
            : [];
          const nextRows = [
            ...existing,
            createEmptySubTableRow(itemSchema, client.openApi, undefined, existing.length + 1),
          ];
          formValuesRef.current = { ...formValuesRef.current, [meta.name]: nextRows };
          setFormValues((prev) => ({ ...prev, [meta.name]: nextRows }));
          revalidateSubTable(meta, nextRows);
        };

        onRemoveRow = (index) => {
          const existing = Array.isArray(formValuesRef.current[meta.name])
            ? [...(formValuesRef.current[meta.name] as Array<Record<string, unknown>>)]
            : [];
          existing.splice(index, 1);
          formValuesRef.current = { ...formValuesRef.current, [meta.name]: existing };
          setFormValues((prev) => ({ ...prev, [meta.name]: existing }));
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
            const page = await client.search<Record<string, unknown>>(
              lookupCfg.searchOperationId,
              {
                filters,
                pagination: { page: 0, size: 10 },
              },
            );
            return page.items.map((item) => ({
              value: String(item[valueField] ?? ''),
              label: client.formatLabel(lookupCfg.schema, item),
            }));
          }
        : undefined;

      const label = meta.hint.labelKey ? i18n(meta.hint.labelKey) : humanizeIdentifier(meta.name);
      const currencyFieldName = meta.mergedCurrencyField;

      return (
        <Field
          key={meta.name}
          name={meta.name}
          label={label}
          placeholder={meta.hint.placeholderKey ? i18n(meta.hint.placeholderKey) : undefined}
          help={meta.hint.helpKey ? i18n(meta.hint.helpKey) : undefined}
          widget={widget}
          customHook={meta.hint.customHook}
          value={value}
          onChange={(nextVal) => handleFieldValueChange(meta, nextVal)}
          onBlur={() => handleFieldBlur(meta)}
          currencyValue={currencyFieldName ? String(formValues[currencyFieldName] ?? 'EUR') : undefined}
          onCurrencyChange={
            currencyFieldName
              ? (cur) => {
                  const nextValues = { ...formValuesRef.current, [currencyFieldName]: cur };
                  formValuesRef.current = nextValues;
                  setFormValues(nextValues);
                }
              : undefined
          }
          currencyOptions={['EUR', 'USD', 'GBP', 'CHF']}
          options={options}
          exclusiveOption={meta.hint.exclusiveOption}
          error={error}
          readOnly={Boolean(meta.hint.readOnly)}
          required={meta.required}
          autocomplete={meta.hint.autocomplete}
          lookupSearch={lookupSearch}
          lookupInitialLabel={
            meta.hint.lookup && value
              ? lookupLabels[`${schemaName ?? ''}:${meta.name}`]?.[String(value)]
              : undefined
          }
          subTableRows={subTableRows}
          subTableColumns={subTableColumns}
          subTableErrors={subTableErrors}
          onSubTableCellChange={onSubTableCellChange}
          onSubTableCellBlur={onSubTableCellBlur}
          onAddRow={onAddRow}
          onRemoveRow={onRemoveRow}
        />
      );
    });
  };

  const renderBlockContent = () => {
    if (block.kind === 'content') {
      const Content = widgetKit.content;
      const links: ResolvedLinkItem[] | undefined = block.links?.map((l) => ({
        label: i18n(l.labelKey),
        to: l.to,
        externalHref: l.externalHref,
        openDialog: l.openDialog,
      }));
      const text = block.textTemplate
        ? interpolateTemplate(block.textTemplate, pageContext)
        : block.textKey
          ? i18n(block.textKey)
          : undefined;

      return (
        <Content
          variant={(block.variant ?? 'prose') as ContentWidgetProps['variant']}
          title={block.titleKey ? i18n(block.titleKey) : undefined}
          subtitle={block.subtitleKey ? i18n(block.subtitleKey) : undefined}
          tone={block.tone}
          media={block.media}
          markdown={markdownText}
          text={text}
          links={links}
          onNavigate={(route) => pageHost?.navigate(route)}
          onOpenDialog={(key) => pageHost?.openDialog(key)}
        />
      );
    }

    if (block.kind === 'view') {
      if (block.variant === 'table') {
        const Table = widgetKit.table;
        const op = block.operationId ? safeGetOperation(block.operationId) : undefined;
        const schemaName = block.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
        const schema = schemaName ? resolveSchema(client.openApi, schemaName).schema : undefined;
        const columnNames = block.columns ?? Object.keys(schema?.properties ?? {});

        const columns: TableColumnView[] = columnNames.map((col) => {
          const hint = client.resolveFieldHint(schemaName, col, block.fields);
          const propSchema = schema?.properties?.[col];
          return {
            key: col,
            label: hint.labelKey ? i18n(hint.labelKey) : humanizeIdentifier(col),
            widget: inferWidgetForSchema(propSchema, hint),
            sortable: propSchema?.type !== 'array' && propSchema?.type !== 'object',
            tones: hint.tones,
          };
        });

        const selectedIdVal = block.selectedIdFrom
          ? getPathValue(pageContext, block.selectedIdFrom)
          : undefined;
        const selectedId =
          selectedIdVal !== undefined && selectedIdVal !== null ? String(selectedIdVal) : undefined;

        const rows: TableRowView[] = tableRows.map((raw) => {
          const cells: Record<string, TableCellValue> = {};
          for (const col of columnNames) {
            const hint = client.resolveFieldHint(schemaName, col, block.fields);
            const propSchema = schema?.properties?.[col];
            const widget = inferWidgetForSchema(propSchema, hint);
            const val = raw[col];
            cells[col] = {
              raw: val,
              display: formatDisplayValue(val, { ...hint, widget }, raw, lookupLabels, schemaName, col),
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
            selected: Boolean(selectedId !== undefined && rowId !== undefined && rowId === selectedId),
            actions: buildRowActions(block.actions, raw),
          };
        });

        const quickFilters: QuickFilterView[] = (block.quickFilters ?? []).map((qf) => {
          const reqProp = op?.requestSchema?.properties?.[qf];
          const options: SelectOption[] = (reqProp?.enum ?? []).map((v) => ({
            value: v,
            label: humanizeIdentifier(v),
          }));
          return {
            field: qf,
            label: humanizeIdentifier(qf),
            options,
            value: quickFilterValues[qf] ?? '',
          };
        });

        const wsMeta = pageHost?.workspaceMeta;
        const clickable =
          Boolean(block.onSelect) ||
          Boolean(wsMeta && wsMeta.role === 'list' && block.schema === wsMeta.schema) ||
          Boolean(
            block.schema &&
              Object.values(client.manifest.sourceWorkspaces).some((ws) => ws.schema === block.schema),
          );

        return (
          <Table
            title={block.titleKey ? i18n(block.titleKey) : undefined}
            columns={columns}
            rows={rows}
            totalElements={tableTotal}
            page={tablePage}
            size={tableSize}
            sortField={tableSortField}
            sortDirection={tableSortDirection}
            quickFilters={quickFilters}
            loading={tableLoading}
            error={tableError}
            clickable={clickable}
            onSortChange={(field) => {
              if (tableSortField === field) {
                setTableSortDirection((d) => (d === 'ASC' ? 'DESC' : 'ASC'));
              } else {
                setTableSortField(field);
                setTableSortDirection('ASC');
              }
              setTablePage(0);
            }}
            onPageChange={(page) => setTablePage(Math.max(0, page))}
            onQuickFilterChange={(field, value) => {
              setQuickFilterValues((prev) => ({ ...prev, [field]: value }));
              setTablePage(0);
            }}
            onRowClick={handleRowSelection}
            onRowAction={(row, actionKey) => {
              void triggerDeclaredAction(actionKey, row.raw);
            }}
          />
        );
      }

      if (block.variant === 'list' || block.variant === 'cards') {
        const isCards = block.variant === 'cards';
        const List = widgetKit.list;
        const Cards = widgetKit.cards;
        const op = block.operationId ? safeGetOperation(block.operationId) : undefined;
        const schemaName = block.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
        const schema = schemaName ? resolveSchema(client.openApi, schemaName).schema : undefined;

        let sourceItems: Array<Record<string, unknown>> = [];
        if (block.operationId) {
          sourceItems = tableRows;
        } else if (block.dataFrom) {
          const fromCtx = getPathValue(pageContext, block.dataFrom);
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

        const quickFilters: QuickFilterView[] = isCards
          ? (block.quickFilters ?? []).map((qf) => {
              const reqProp = op?.requestSchema?.properties?.[qf] ?? schema?.properties?.[qf];
              const distinctValues =
                reqProp?.enum ??
                [...new Set(sourceItems.map((it) => it[qf]).filter(Boolean).map(String))];
              const options: SelectOption[] = distinctValues.map((v) => ({
                value: v,
                label: humanizeIdentifier(v),
              }));
              return {
                field: qf,
                label: humanizeIdentifier(qf),
                options,
                value: quickFilterValues[qf] ?? '',
              };
            })
          : [];

        let filteredItems = sourceItems;
        if (isCards && !block.operationId) {
          const q = cardsSearchQuery.trim().toLowerCase();
          filteredItems = sourceItems.filter((item) => {
            for (const [fKey, fVal] of Object.entries(quickFilterValues)) {
              if (!fVal) continue;
              const actual = item[fKey];
              if (Array.isArray(actual)) {
                if (!actual.map(String).includes(fVal)) return false;
              } else if (String(actual ?? '') !== fVal) {
                return false;
              }
            }
            if (q) {
              const textBlob = Object.values(item)
                .filter((v) => typeof v === 'string' || typeof v === 'number')
                .join(' ')
                .toLowerCase();
              if (!textBlob.includes(q)) return false;
            }
            return true;
          });
        }

        const columnNames =
          block.columns ??
          (schema?.properties ? Object.keys(schema.properties) : Object.keys(sourceItems[0] ?? {}));

        const columns: TableColumnView[] = columnNames.map((col) => {
          const hint = client.resolveFieldHint(schemaName, col, block.fields);
          const propSchema = schema?.properties?.[col];
          return {
            key: col,
            label: hint.labelKey ? i18n(hint.labelKey) : humanizeIdentifier(col),
            widget: inferWidgetForSchema(propSchema, hint),
            sortable: false,
            tones: hint.tones,
          };
        });

        const selectedIdVal = block.selectedIdFrom
          ? getPathValue(pageContext, block.selectedIdFrom)
          : undefined;
        const selectedId =
          selectedIdVal !== undefined && selectedIdVal !== null ? String(selectedIdVal) : undefined;

        const rows: TableRowView[] = filteredItems.map((raw) => {
          const cells: Record<string, TableCellValue> = {};
          for (const col of columnNames) {
            const hint = client.resolveFieldHint(schemaName, col, block.fields);
            const propSchema = schema?.properties?.[col];
            const widget = inferWidgetForSchema(propSchema, hint);
            const val = raw[col];
            cells[col] = {
              raw: val,
              display: formatDisplayValue(val, { ...hint, widget }, raw, lookupLabels, schemaName, col),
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
            selected: Boolean(selectedId !== undefined && rowId !== undefined && rowId === selectedId),
            actions: buildRowActions(block.actions, raw),
          };
        });

        const wsMeta = pageHost?.workspaceMeta;
        const selectable =
          Boolean(block.onSelect) ||
          Boolean(block.selectedIdFrom) ||
          Boolean(wsMeta && wsMeta.role === 'list' && block.schema === wsMeta.schema);

        if (isCards && Cards) {
          return (
            <Cards
              title={block.titleKey ? i18n(block.titleKey) : undefined}
              subtitle={block.subtitleKey ? i18n(block.subtitleKey) : undefined}
              columns={columns}
              rows={rows}
              quickFilters={quickFilters}
              searchQuery={cardsSearchQuery}
              loading={block.operationId ? tableLoading : (pageHost?.loading ?? false)}
              error={block.operationId ? tableError : pageHost?.error}
              selectable={selectable}
              onSearchQueryChange={(q) => {
                setCardsSearchQuery(q);
                setTablePage(0);
              }}
              onQuickFilterChange={(field, value) => {
                setQuickFilterValues((prev) => ({ ...prev, [field]: value }));
                setTablePage(0);
              }}
              onSelect={handleRowSelection}
              onRowAction={(row, actionKey) => {
                void triggerDeclaredAction(actionKey, row.raw);
              }}
            />
          );
        }

        if (List) {
          return (
            <List
              title={block.titleKey ? i18n(block.titleKey) : undefined}
              subtitle={block.subtitleKey ? i18n(block.subtitleKey) : undefined}
              columns={columns}
              rows={rows}
              loading={block.operationId ? tableLoading : (pageHost?.loading ?? false)}
              error={block.operationId ? tableError : pageHost?.error}
              selectable={selectable}
              onSelect={handleRowSelection}
              onRowAction={(row, actionKey) => {
                void triggerDeclaredAction(actionKey, row.raw);
              }}
            />
          );
        }

        const Table = widgetKit.table;
        return (
          <Table
            title={block.titleKey ? i18n(block.titleKey) : undefined}
            columns={columns}
            rows={rows}
            totalElements={rows.length}
            page={0}
            size={Math.max(1, rows.length)}
            quickFilters={[]}
            loading={block.operationId ? tableLoading : (pageHost?.loading ?? false)}
            error={block.operationId ? tableError : pageHost?.error}
            clickable={selectable}
            onSortChange={() => undefined}
            onPageChange={() => undefined}
            onQuickFilterChange={() => undefined}
            onRowClick={handleRowSelection}
            onRowAction={(row, actionKey) => {
              void triggerDeclaredAction(actionKey, row.raw);
            }}
          />
        );
      }

      if (block.variant === 'detail') {
        const Detail = widgetKit.detail;
        const record = (getPathValue(pageContext, block.dataFrom ?? '$self') ?? {}) as Record<
          string,
          unknown
        >;
        const schemaName = block.schema;
        const schema = schemaName ? resolveSchema(client.openApi, schemaName).schema : undefined;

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
                const hint = client.resolveFieldHint(schemaName, fieldName, block.fields);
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
                  label: hint.labelKey ? i18n(hint.labelKey) : humanizeIdentifier(fieldName),
                  raw,
                  display: formatDisplayValue(
                    raw,
                    { ...hint, widget },
                    record,
                    lookupLabels,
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
              title: sec.titleKey ? i18n(sec.titleKey) : undefined,
              columns: sec.columns ?? 1,
              fields,
            };
          });

        return (
          <Detail
            title={block.titleKey ? i18n(block.titleKey) : undefined}
            sections={sections}
            loading={pageHost?.loading ?? false}
            error={pageHost?.error}
          />
        );
      }

      if (block.variant === 'kpi') {
        const Kpi = widgetKit.kpi;
        const data = getPathValue(pageContext, block.dataFrom ?? '$self');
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
        return <Kpi title={block.titleKey ? i18n(block.titleKey) : undefined} metrics={metrics} />;
      }
    }

    if (block.kind === 'act') {
      const Button = widgetKit.button;
      if (isFlowBarAct) {
        const FlowBar = widgetKit.flowBar;
        return (
          <FlowBar
            flows={flowBarFlows}
            disabled={submitting}
            loadingFlowId={loadingFlowId}
            onTrigger={(flow) => {
              if (!flow.blockedReason) {
                void handleFlowTrigger(flow);
              }
            }}
          />
        );
      }

      if (isOverlayAct) {
        return (
          <Button
            label={
              block.titleKey
                ? i18n(block.titleKey)
                : block.operationId
                  ? humanizeIdentifier(block.operationId)
                  : 'Open'
            }
            tone={block.tone ?? 'primary'}
            variant="solid"
            type="button"
            disabled={submitting}
            loading={false}
            operationId={block.operationId}
            onClick={() => {
              if (!activeOperation) {
                return;
              }
              openOperationDialog(
                activeOperation,
                block.titleKey ? i18n(block.titleKey) : humanizeIdentifier(activeOperation.operationId),
                block.variant === 'drawer' ? 'drawer' : 'modal',
                block.fields,
              );
            }}
          />
        );
      }

      if (isButtonAct && directButtonState) {
        return (
          <Button
            label={directButtonState.label}
            tone={block.tone ?? 'primary'}
            variant="solid"
            type="button"
            disabled={submitting || directButtonState.guardedOut}
            loading={submitting}
            shortcut={formatShortcutDisplay(block.shortcut)}
            blockedReason={directButtonState.blockedReason}
            operationId={directButtonState.operationId}
            onClick={handleDirectButtonClick}
          />
        );
      }

      return (
        <div className="pl-act-inline">
          {block.titleKey && <h2 className="pl-act-title">{i18n(block.titleKey)}</h2>}
          {formError && (
            <div className="pl-form-error alert alert-danger" role="alert">
              {formError}
            </div>
          )}
          {formFields.length > 0 && (
            <form onSubmit={(e) => void handleSubmitForm(e, activeOperation)} noValidate>
              {renderFormFields(activeOperation)}
              {(!block.autoSubmit || Boolean(block.submitLabelKey)) && (
                <div className="pl-act-actions mt-3">
                  <Button
                    label={block.submitLabelKey ? i18n(block.submitLabelKey) : 'Submit'}
                    tone={block.tone ?? 'primary'}
                    variant="solid"
                    type="submit"
                    disabled={submitting}
                    loading={submitting}
                    operationId={block.operationId}
                  />
                </div>
              )}
            </form>
          )}
        </div>
      );
    }

    if (block.kind === 'custom') {
      const hookId = block.customHook;
      const CustomComp = hookId ? customHooks.blocks?.[hookId] : undefined;
      if (!CustomComp) {
        return (
          <div className="alert alert-warning" role="alert">
            Custom hook &apos;{hookId}&apos; is not registered.
          </div>
        );
      }
      const resolvedInputs: Record<string, unknown> = {};
      for (const [k, path] of Object.entries(block.inputs ?? {})) {
        resolvedInputs[k] = getPathValue(pageContext, path);
      }
      if (block.actions && Object.keys(block.actions).length > 0) {
        resolvedInputs.onAction = (actionKey: string, payload?: Record<string, unknown>) =>
          triggerDeclaredAction(actionKey, payload);
      }
      return <CustomComp {...resolvedInputs} />;
    }

    return null;
  };

  const Dialog = widgetKit.dialog;
  const Button = widgetKit.button;

  return (
    <div
      data-pl-block={block.kind}
      data-pl-variant={block.variant || undefined}
      data-pl-operation={block.operationId || undefined}
      data-pl-hook={block.customHook || undefined}
    >
      {renderBlockContent()}

      {actDialogOpen && (
        <Dialog
          open={true}
          dialogId={modalOperation?.operationId ?? 'act'}
          dialogRole="dialog"
          title={actDialogTitle}
          presentation={actDialogPresentation}
          onClose={() => {
            setActDialogOpen(false);
            setFormError(undefined);
          }}
        >
          {formError && (
            <div className="pl-form-error alert alert-danger" role="alert">
              {formError}
            </div>
          )}
          {formFields.length > 0 && (
            <form onSubmit={(e) => void handleSubmitForm(e, modalOperation)} noValidate>
              {renderFormFields(modalOperation)}
              <div className="d-flex justify-content-end gap-2 mt-3">
                <Button
                  label="Cancel"
                  tone="neutral"
                  variant="outline"
                  type="button"
                  disabled={submitting}
                  loading={false}
                  confirmRole="dismiss"
                  onClick={() => {
                    setActDialogOpen(false);
                    setFormError(undefined);
                  }}
                />
                <Button
                  label={block.submitLabelKey ? i18n(block.submitLabelKey) : 'Submit'}
                  tone={block.tone ?? 'primary'}
                  variant="solid"
                  type="submit"
                  disabled={submitting}
                  loading={submitting}
                  operationId={modalOperation?.operationId ?? block.operationId}
                />
              </div>
            </form>
          )}
        </Dialog>
      )}

      {confirmState && (
        <Dialog
          open={true}
          dialogId="confirm"
          dialogRole="alertdialog"
          title="Confirm Action"
          presentation="modal"
          onClose={() => setConfirmState(undefined)}
        >
          <p className="mb-3">{confirmState.message}</p>
          <div className="d-flex justify-content-end gap-2">
            <Button
              label="Cancel"
              tone="neutral"
              variant="outline"
              type="button"
              disabled={submitting}
              loading={false}
              confirmRole="dismiss"
              onClick={() => setConfirmState(undefined)}
            />
            <Button
              label="Confirm"
              tone="danger"
              variant="solid"
              type="button"
              disabled={submitting}
              loading={submitting}
              confirmRole="accept"
              onClick={() => {
                const action = confirmState.action;
                setConfirmState(undefined);
                void action();
              }}
            />
          </div>
        </Dialog>
      )}
    </div>
  );
}
