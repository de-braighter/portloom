import { NgComponentOutlet } from '@angular/common';
import {
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  type OnDestroy,
} from '@angular/core';
import {
  FormArray,
  FormGroup,
  type AbstractControl,
} from '@angular/forms';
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
  type JsonSchema,
  type LiveSubscription,
  type Reaction,
  type ResolvedOperation,
  type SortDirection,
} from '@portloom/client-core';
import {
  applyProblemErrorsToForm,
  buildRowFormGroup,
  buildSchemaFormGroup,
  coerceSchemaValue,
  extractFirstControlError,
  type BuiltFormFieldMeta,
} from '../form-builder.js';
import {
  PORTLOOM_CLIENT,
  PORTLOOM_CONTENT_LOADER,
  PORTLOOM_CUSTOM_HOOKS,
  PORTLOOM_I18N,
  PortloomToastService,
} from '../runtime.js';
import {
  WIDGET_KIT,
  type ButtonWidgetInputs,
  type ContentWidgetInputs,
  type DetailFieldView,
  type DetailSectionView,
  type DetailWidgetInputs,
  type DialogWidgetInputs,
  type FieldWidgetInputs,
  type FlowBarItemView,
  type FlowBarWidgetInputs,
  type KpiMetricView,
  type KpiWidgetInputs,
  type ListWidgetInputs,
  type QuickFilterView,
  type ResolvedLinkItem,
  type RowActionView,
  type SelectOption,
  type SubTableColumnView,
  type TableCellValue,
  type TableColumnView,
  type TableRowView,
  type TableWidgetInputs,
} from '../widget-kit.js';
import { PL_PAGE_HOST } from './page-host.js';

function formatShortcutDisplay(shortcut: string | undefined): string | undefined {
  if (!shortcut) {
    return undefined;
  }
  const isMac = /Mac|iPhone|iPad/i.test(globalThis.navigator?.platform ?? '');
  return shortcut
    .split('+')
    .map((part) => (part === 'Mod' ? (isMac ? '⌘' : 'Ctrl') : part))
    .join(' ');
}

function matchesShortcutEvent(shortcut: string, event: KeyboardEvent): boolean {
  const parts = shortcut.split('+');
  const key = parts[parts.length - 1];
  if (!key) {
    return false;
  }
  const mods = new Set(parts.slice(0, -1));
  const wantMod = mods.has('Mod');
  const wantCtrl = mods.has('Ctrl');
  const wantAlt = mods.has('Alt');
  const wantShift = mods.has('Shift');

  const modPressed = event.ctrlKey || event.metaKey;
  if (wantMod && !modPressed) return false;
  if (wantCtrl && !event.ctrlKey) return false;
  if (!wantMod && !wantCtrl && modPressed) return false;
  if (wantAlt !== event.altKey) return false;
  if (wantShift !== event.shiftKey) return false;

  const target = event.target as HTMLElement | null;
  const isInput =
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable);
  if (isInput && !wantMod && !wantCtrl && !wantAlt) {
    return false;
  }

  return event.key.toLowerCase() === key.toLowerCase();
}

function deriveBlockedFlowsPath(allowedPath: string): string {
  if (allowedPath.endsWith('._allowedFlows')) {
    return `${allowedPath.slice(0, -'._allowedFlows'.length)}._blockedFlows`;
  }
  if (allowedPath.endsWith('.allowedFlows')) {
    return `${allowedPath.slice(0, -'.allowedFlows'.length)}._blockedFlows`;
  }
  return '$self._blockedFlows';
}

function formatDisplayValue(
  raw: unknown,
  hint: FieldHint,
  record: Record<string, unknown>,
  lookupLabels: Record<string, Record<string, string>>,
  schemaName: string | undefined,
  fieldName: string,
): string {
  if (raw === undefined || raw === null || raw === '') {
    return '—';
  }
  if (hint.widget === 'currency' && hint.currencyField) {
    const currency = record[hint.currencyField] ? String(record[hint.currencyField]) : '';
    return currency ? `${String(raw)} ${currency}` : String(raw);
  }
  if (hint.widget === 'lookup' && hint.lookup) {
    const mapKey = `${schemaName ?? ''}:${fieldName}`;
    const resolved = lookupLabels[mapKey]?.[String(raw)];
    if (resolved) {
      return resolved;
    }
  }
  if (typeof raw === 'boolean') {
    return raw ? 'Yes' : 'No';
  }
  if (Array.isArray(raw)) {
    return `${raw.length} item${raw.length === 1 ? '' : 's'}`;
  }
  return String(raw);
}

@Component({
  selector: 'pl-block',
  standalone: true,
  imports: [NgComponentOutlet],
  host: {
    '[attr.data-pl-block]': 'block().kind',
    '[attr.data-pl-variant]': 'block().variant ?? null',
    '[attr.data-pl-operation]': 'block().operationId ?? null',
    '[attr.data-pl-hook]': 'block().customHook ?? null',
  },
  template: `
    @if (block().kind === 'content') {
      <ng-container
        [ngComponentOutlet]="widgetKit.content"
        [ngComponentOutletInputs]="contentInputs()"
      />
    } @else if (block().kind === 'view') {
      @if (block().variant === 'table') {
        <ng-container
          [ngComponentOutlet]="widgetKit.table"
          [ngComponentOutletInputs]="tableInputs()"
        />
      } @else if (block().variant === 'list') {
        <ng-container
          [ngComponentOutlet]="widgetKit.list ?? widgetKit.table"
          [ngComponentOutletInputs]="listInputs()"
        />
      } @else if (block().variant === 'detail') {
        <ng-container
          [ngComponentOutlet]="widgetKit.detail"
          [ngComponentOutletInputs]="detailInputs()"
        />
      } @else if (block().variant === 'kpi') {
        <ng-container
          [ngComponentOutlet]="widgetKit.kpi"
          [ngComponentOutletInputs]="kpiInputs()"
        />
      }
    } @else if (block().kind === 'act') {
      @if (block().variant === 'flow-bar' || (block().allowedFlowsFrom && !block().operationId)) {
        <ng-container
          [ngComponentOutlet]="widgetKit.flowBar"
          [ngComponentOutletInputs]="flowBarInputs()"
        />
      } @else if (isOverlayAct()) {
        <ng-container
          [ngComponentOutlet]="widgetKit.button"
          [ngComponentOutletInputs]="overlayTriggerInputs()"
        />
      } @else if (isButtonAct()) {
        <ng-container
          [ngComponentOutlet]="widgetKit.button"
          [ngComponentOutletInputs]="directButtonInputs()"
        />
      } @else {
        <div class="pl-act-inline">
          @if (block().titleKey) {
            <h2 class="pl-act-title">{{ t(block().titleKey!) }}</h2>
          }
          @if (formError()) {
            <div class="pl-form-error alert alert-danger" role="alert">{{ formError() }}</div>
          }
          @if (activeForm(); as fg) {
            <form (submit)="onSubmitForm($event, fg, activeOperation())" novalidate>
              @for (meta of visibleFormFields(); track meta.name) {
                <ng-container
                  [ngComponentOutlet]="widgetKit.field"
                  [ngComponentOutletInputs]="buildFieldInputs(fg, meta, activeOperation())"
                />
              }
              <div class="pl-act-actions mt-3">
                <ng-container
                  [ngComponentOutlet]="widgetKit.button"
                  [ngComponentOutletInputs]="submitButtonInputs()"
                />
              </div>
            </form>
          }
        </div>
      }
    } @else if (block().kind === 'custom') {
      @if (customComponent(); as comp) {
        <ng-container
          [ngComponentOutlet]="comp"
          [ngComponentOutletInputs]="customInputs()"
        />
      } @else {
        <div class="alert alert-warning" role="alert">
          Custom hook '{{ block().customHook }}' is not registered.
        </div>
      }
    }

    <ng-template #actDialogTpl>
      @if (formError()) {
        <div class="pl-form-error alert alert-danger" role="alert">{{ formError() }}</div>
      }
      @if (activeForm(); as fg) {
        <form (submit)="onSubmitForm($event, fg, modalOperation())" novalidate>
          @for (meta of visibleFormFields(); track meta.name) {
            <ng-container
              [ngComponentOutlet]="widgetKit.field"
              [ngComponentOutletInputs]="buildFieldInputs(fg, meta, modalOperation())"
            />
          }
          <div class="d-flex justify-content-end gap-2 mt-3">
            <ng-container
              [ngComponentOutlet]="widgetKit.button"
              [ngComponentOutletInputs]="cancelDialogButtonInputs()"
            />
            <ng-container
              [ngComponentOutlet]="widgetKit.button"
              [ngComponentOutletInputs]="submitButtonInputs()"
            />
          </div>
        </form>
      }
    </ng-template>

    <ng-template #confirmDialogTpl>
      <p class="mb-3">{{ confirmMessage() }}</p>
      <div class="d-flex justify-content-end gap-2">
        <ng-container
          [ngComponentOutlet]="widgetKit.button"
          [ngComponentOutletInputs]="cancelDialogButtonInputs()"
        />
        <ng-container
          [ngComponentOutlet]="widgetKit.button"
          [ngComponentOutletInputs]="confirmButtonInputs()"
        />
      </div>
    </ng-template>

    @if (actDialogOpen()) {
      <ng-container
        [ngComponentOutlet]="widgetKit.dialog"
        [ngComponentOutletInputs]="actDialogInputs(actDialogTpl)"
      />
    }
    @if (confirmDialogOpen()) {
      <ng-container
        [ngComponentOutlet]="widgetKit.dialog"
        [ngComponentOutletInputs]="confirmDialogInputs(confirmDialogTpl)"
      />
    }
  `,
})
export class PlBlockComponent implements OnDestroy {
  readonly block = input.required<Block>();
  readonly pageContext = input<Record<string, unknown>>({});

  protected readonly widgetKit = inject(WIDGET_KIT);
  private readonly client = inject(PORTLOOM_CLIENT);
  private readonly i18n = inject(PORTLOOM_I18N);
  private readonly contentLoader = inject(PORTLOOM_CONTENT_LOADER);
  private readonly customHooks = inject(PORTLOOM_CUSTOM_HOOKS);
  private readonly toast = inject(PortloomToastService);
  private readonly pageHost = inject(PL_PAGE_HOST, { optional: true });

  // Content state
  protected readonly markdownText = signal<string | undefined>(undefined);

  // Table state
  protected readonly tableRows = signal<Array<Record<string, unknown>>>([]);
  protected readonly tableTotal = signal(0);
  protected readonly tablePage = signal(0);
  protected readonly tableSize = signal(20);
  protected readonly tableSortField = signal<string | undefined>(undefined);
  protected readonly tableSortDirection = signal<SortDirection>('ASC');
  protected readonly quickFilterValues = signal<Record<string, string>>({});
  protected readonly tableLoading = signal(false);
  protected readonly tableError = signal<string | undefined>(undefined);
  protected readonly lookupLabels = signal<Record<string, Record<string, string>>>({});

  // Act / Form state
  protected readonly submitting = signal(false);
  protected readonly loadingFlowId = signal<string | undefined>(undefined);
  protected readonly formError = signal<string | undefined>(undefined);
  protected readonly activeForm = signal<FormGroup | undefined>(undefined);
  protected readonly formFields = signal<BuiltFormFieldMeta[]>([]);
  protected readonly mergedCurrencyFields = signal<Set<string>>(new Set());
  protected readonly actDialogOpen = signal(false);
  protected readonly actDialogTitle = signal<string | undefined>(undefined);
  protected readonly actDialogPresentation = signal<'modal' | 'drawer'>('modal');
  protected readonly modalOperation = signal<ResolvedOperation | undefined>(undefined);
  protected readonly confirmDialogOpen = signal(false);
  protected readonly confirmMessage = signal('');
  private pendingConfirmAction: (() => Promise<void>) | undefined;
  private tableSub: LiveSubscription | undefined;
  private lastFixedFilterKey = '';
  private keydownHandler: ((event: KeyboardEvent) => void) | undefined;

  constructor() {
    if (typeof globalThis.window?.addEventListener === 'function') {
      this.keydownHandler = (event: KeyboardEvent) => this.handleKeydown(event);
      globalThis.window.addEventListener('keydown', this.keydownHandler);
    }

    effect(() => {
      const blk = this.block();
      if (blk.kind === 'content' && blk.markdownRef) {
        const ref = blk.markdownRef;
        void Promise.resolve(this.contentLoader(ref)).then((text) => {
          this.markdownText.set(text);
        });
      }
    });

    effect(() => {
      const blk = this.block();
      const ctx = this.pageContext();
      const rv = this.pageHost?.refreshTick?.() ?? 0;
      if (blk.kind === 'view' && (blk.variant === 'table' || blk.variant === 'list') && blk.operationId) {
        const resolvedFixed: Record<string, unknown> = {};
        let missingDependency = false;
        for (const [k, path] of Object.entries(blk.fixedFilter ?? {})) {
          const val = getPathValue(ctx, path);
          if (val === undefined || val === null) {
            missingDependency = true;
          } else {
            resolvedFixed[k] = val;
          }
        }
        if (!missingDependency) {
          const key = JSON.stringify({
            op: blk.operationId,
            rv,
            fixed: resolvedFixed,
            qf: this.quickFilterValues(),
            p: this.tablePage(),
            s: this.tableSize(),
            sf: this.tableSortField(),
            sd: this.tableSortDirection(),
          });
          if (key !== this.lastFixedFilterKey) {
            this.lastFixedFilterKey = key;
            untracked(() => void this.loadTable(blk, resolvedFixed));
          }
        }
      }
    });

    effect(() => {
      const blk = this.block();
      if (blk.kind === 'view' && (blk.variant === 'table' || blk.variant === 'list') && blk.operationId) {
        this.tableSub?.unsubscribe();
        const op = this.safeGetOperation(blk.operationId);
        const topic = blk.schema ?? op?.responseItemSchemaName ?? blk.operationId;
        this.tableSub = this.client.subscribeLive([topic, '*'], () => {
          this.lastFixedFilterKey = '';
          const ctx = this.pageContext();
          const fixed: Record<string, unknown> = {};
          for (const [k, path] of Object.entries(blk.fixedFilter ?? {})) {
            const v = getPathValue(ctx, path);
            if (v !== undefined && v !== null) fixed[k] = v;
          }
          void this.loadTable(blk, fixed);
        });
      }
    });

    effect(() => {
      const blk = this.block();
      if (blk.kind === 'act' && !this.isOverlayAct() && !this.isButtonAct() && blk.operationId && !blk.allowedFlowsFrom) {
        const op = this.safeGetOperation(blk.operationId);
        if (op?.requestSchema) {
          untracked(() => this.initFormForOperation(op, blk.fields));
        }
      }
    });

    effect(() => {
      const blk = this.block();
      const ctx = this.pageContext();
      if (blk.kind === 'view' && blk.variant === 'detail' && blk.schema) {
        const record = getPathValue(ctx, blk.dataFrom ?? '$self');
        if (record && typeof record === 'object' && !Array.isArray(record)) {
          untracked(() => void this.prefetchLookupLabels(blk.schema!, [record as Record<string, unknown>]));
        }
      }
    });
  }

  ngOnDestroy(): void {
    this.tableSub?.unsubscribe();
    if (this.keydownHandler && typeof globalThis.window?.removeEventListener === 'function') {
      globalThis.window.removeEventListener('keydown', this.keydownHandler);
    }
  }

  protected t(key: string): string {
    return this.i18n(key);
  }

  protected readonly activeOperation = computed<ResolvedOperation | undefined>(() => {
    const id = this.block().operationId;
    return id ? this.safeGetOperation(id) : undefined;
  });

  protected readonly isOverlayAct = computed(() => {
    const v = this.block().variant;
    return this.block().kind === 'act' && (v === 'modal' || v === 'drawer');
  });

  protected readonly isButtonAct = computed(() => {
    const blk = this.block();
    if (blk.kind !== 'act' || !blk.operationId) {
      return false;
    }
    if (blk.variant === 'button') {
      return true;
    }
    if (blk.allowedFlowsFrom) {
      return true;
    }
    const op = this.safeGetOperation(blk.operationId);
    const propCount = Object.keys(op?.requestSchema?.properties ?? {}).length;
    return propCount === 0;
  });

  protected readonly visibleFormFields = computed<BuiltFormFieldMeta[]>(() => {
    const merged = this.mergedCurrencyFields();
    const formVal = this.activeForm()?.value ?? {};
    return this.formFields().filter((meta) => {
      if (meta.hidden || merged.has(meta.name)) {
        return false;
      }
      if (meta.hint.visibleWhen) {
        return evaluateConditionRule(meta.hint.visibleWhen, formVal);
      }
      return true;
    });
  });

  protected readonly contentInputs = computed<ContentWidgetInputs>(() => {
    const blk = this.block();
    const ctx = this.pageContext();
    const links: ResolvedLinkItem[] | undefined = blk.links?.map((l) => ({
      label: this.t(l.labelKey),
      to: l.to,
      externalHref: l.externalHref,
      openDialog: l.openDialog,
    }));
    const text = blk.textTemplate
      ? interpolateTemplate(blk.textTemplate, ctx)
      : blk.textKey
        ? this.t(blk.textKey)
        : undefined;
    return {
      variant: (blk.variant ?? 'prose') as ContentWidgetInputs['variant'],
      title: blk.titleKey ? this.t(blk.titleKey) : undefined,
      subtitle: blk.subtitleKey ? this.t(blk.subtitleKey) : undefined,
      tone: blk.tone,
      media: blk.media,
      markdown: this.markdownText(),
      text,
      links,
      onNavigate: (route) => this.pageHost?.navigate(route),
      onOpenDialog: (key) => this.pageHost?.openDialog(key),
    };
  });

  protected readonly tableInputs = computed<TableWidgetInputs>(() => {
    const blk = this.block();
    const op = blk.operationId ? this.safeGetOperation(blk.operationId) : undefined;
    const schemaName = blk.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
    const schema = schemaName ? resolveSchema(this.client.openApi, schemaName).schema : undefined;
    const columnNames = blk.columns ?? Object.keys(schema?.properties ?? {});
    const lookupMap = this.lookupLabels();

    const columns: TableColumnView[] = columnNames.map((col) => {
      const hint = this.client.resolveFieldHint(schemaName, col, blk.fields);
      const propSchema = schema?.properties?.[col];
      return {
        key: col,
        label: hint.labelKey ? this.t(hint.labelKey) : humanizeIdentifier(col),
        widget: inferWidgetForSchema(propSchema, hint),
        sortable: propSchema?.type !== 'array' && propSchema?.type !== 'object',
        tones: hint.tones,
      };
    });

    const selectedIdVal = blk.selectedIdFrom ? getPathValue(this.pageContext(), blk.selectedIdFrom) : undefined;
    const selectedId = selectedIdVal !== undefined && selectedIdVal !== null ? String(selectedIdVal) : undefined;

    const rows: TableRowView[] = this.tableRows().map((raw) => {
      const cells: Record<string, TableCellValue> = {};
      for (const col of columnNames) {
        const hint = this.client.resolveFieldHint(schemaName, col, blk.fields);
        const propSchema = schema?.properties?.[col];
        const widget = inferWidgetForSchema(propSchema, hint);
        const val = raw[col];
        cells[col] = {
          raw: val,
          display: formatDisplayValue(val, { ...hint, widget }, raw, lookupMap, schemaName, col),
          widget,
          tone: widget === 'badge' ? hint.tones?.[String(val)] ?? 'neutral' : undefined,
          subColumns: hint.columns,
        };
      }
      const rowId = raw.id !== undefined ? String(raw.id) : (columnNames[0] && raw[columnNames[0]] !== undefined ? String(raw[columnNames[0]]) : undefined);
      return {
        id: rowId,
        raw,
        cells,
        selected: Boolean(selectedId !== undefined && rowId !== undefined && rowId === selectedId),
        actions: this.buildRowActions(blk.actions, raw),
      };
    });

    const quickFilters: QuickFilterView[] = (blk.quickFilters ?? []).map((qf) => {
      const reqProp = resolveSchema(this.client.openApi, op?.requestSchema?.properties?.[qf]).schema;
      const options: SelectOption[] = (reqProp?.enum ?? []).map((v) => ({
        value: v,
        label: humanizeIdentifier(v),
      }));
      return {
        field: qf,
        label: humanizeIdentifier(qf),
        options,
        value: this.quickFilterValues()[qf] ?? '',
      };
    });

    const wsMeta = this.pageHost?.workspaceMeta();
    const clickable =
      Boolean(blk.onSelect) ||
      Boolean(wsMeta && wsMeta.role === 'list' && blk.schema === wsMeta.schema) ||
      Boolean(blk.schema && Object.values(this.client.manifest.sourceWorkspaces).some((ws) => ws.schema === blk.schema));

    return {
      title: blk.titleKey ? this.t(blk.titleKey) : undefined,
      columns,
      rows,
      totalElements: this.tableTotal(),
      page: this.tablePage(),
      size: this.tableSize(),
      sortField: this.tableSortField(),
      sortDirection: this.tableSortDirection(),
      quickFilters,
      loading: this.tableLoading(),
      error: this.tableError(),
      clickable,
      onSortChange: (field) => {
        if (this.tableSortField() === field) {
          this.tableSortDirection.update((d) => (d === 'ASC' ? 'DESC' : 'ASC'));
        } else {
          this.tableSortField.set(field);
          this.tableSortDirection.set('ASC');
        }
        this.tablePage.set(0);
      },
      onPageChange: (page) => {
        this.tablePage.set(Math.max(0, page));
      },
      onQuickFilterChange: (field, value) => {
        this.quickFilterValues.update((prev) => ({ ...prev, [field]: value }));
        this.tablePage.set(0);
      },
      onRowClick: (row) => this.handleRowSelection(blk, row),
      onRowAction: (row, actionKey) => {
        void this.triggerDeclaredAction(actionKey, row.raw);
      },
    };
  });

  protected readonly listInputs = computed<ListWidgetInputs>(() => {
    const blk = this.block();
    const ctx = this.pageContext();
    const op = blk.operationId ? this.safeGetOperation(blk.operationId) : undefined;
    const schemaName = blk.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
    const schema = schemaName ? resolveSchema(this.client.openApi, schemaName).schema : undefined;
    const lookupMap = this.lookupLabels();

    let sourceItems: Array<Record<string, unknown>> = [];
    if (blk.operationId) {
      sourceItems = this.tableRows();
    } else if (blk.dataFrom) {
      const fromCtx = getPathValue(ctx, blk.dataFrom);
      if (Array.isArray(fromCtx)) {
        sourceItems = fromCtx as Array<Record<string, unknown>>;
      } else if (fromCtx && typeof fromCtx === 'object' && Array.isArray((fromCtx as Record<string, unknown>).items)) {
        sourceItems = (fromCtx as { items: Array<Record<string, unknown>> }).items;
      }
    }

    const columnNames =
      blk.columns ??
      (schema?.properties ? Object.keys(schema.properties) : Object.keys(sourceItems[0] ?? {}));

    const columns: TableColumnView[] = columnNames.map((col) => {
      const hint = this.client.resolveFieldHint(schemaName, col, blk.fields);
      const propSchema = schema?.properties?.[col];
      return {
        key: col,
        label: hint.labelKey ? this.t(hint.labelKey) : humanizeIdentifier(col),
        widget: inferWidgetForSchema(propSchema, hint),
        sortable: false,
        tones: hint.tones,
      };
    });

    const selectedIdVal = blk.selectedIdFrom ? getPathValue(ctx, blk.selectedIdFrom) : undefined;
    const selectedId = selectedIdVal !== undefined && selectedIdVal !== null ? String(selectedIdVal) : undefined;

    const rows: TableRowView[] = sourceItems.map((raw) => {
      const cells: Record<string, TableCellValue> = {};
      for (const col of columnNames) {
        const hint = this.client.resolveFieldHint(schemaName, col, blk.fields);
        const propSchema = schema?.properties?.[col];
        const widget = inferWidgetForSchema(propSchema, hint);
        const val = raw[col];
        cells[col] = {
          raw: val,
          display: formatDisplayValue(val, { ...hint, widget }, raw, lookupMap, schemaName, col),
          widget,
          tone: widget === 'badge' ? hint.tones?.[String(val)] ?? 'neutral' : undefined,
          subColumns: hint.columns,
        };
      }
      const rowId =
        raw.id !== undefined
          ? String(raw.id)
          : columnNames[0] && raw[columnNames[0]] !== undefined
            ? String(raw[columnNames[0]])
            : undefined;
      return {
        id: rowId,
        raw,
        cells,
        selected: Boolean(selectedId !== undefined && rowId !== undefined && rowId === selectedId),
        actions: this.buildRowActions(blk.actions, raw),
      };
    });

    const wsMeta = this.pageHost?.workspaceMeta();
    const selectable =
      Boolean(blk.onSelect) ||
      Boolean(blk.selectedIdFrom) ||
      Boolean(wsMeta && wsMeta.role === 'list' && blk.schema === wsMeta.schema);

    return {
      title: blk.titleKey ? this.t(blk.titleKey) : undefined,
      subtitle: blk.subtitleKey ? this.t(blk.subtitleKey) : undefined,
      columns,
      rows,
      loading: blk.operationId ? this.tableLoading() : (this.pageHost?.loading() ?? false),
      error: blk.operationId ? this.tableError() : this.pageHost?.error(),
      selectable,
      onSelect: (row) => this.handleRowSelection(blk, row),
      onRowAction: (row, actionKey) => {
        void this.triggerDeclaredAction(actionKey, row.raw);
      },
    };
  });

  protected readonly detailInputs = computed<DetailWidgetInputs>(() => {
    const blk = this.block();
    const ctx = this.pageContext();
    const record = (getPathValue(ctx, blk.dataFrom ?? '$self') ?? {}) as Record<string, unknown>;
    const schemaName = blk.schema;
    const schema = schemaName ? resolveSchema(this.client.openApi, schemaName).schema : undefined;
    const lookupMap = this.lookupLabels();

    const groups =
      blk.sections ??
      [{ columns: 2, fields: Object.keys(schema?.properties ?? record).filter((k) => !k.startsWith('_')) }];

    const sections: DetailSectionView[] = groups
      .filter((sec) => evaluateConditionRule(sec.visibleWhen, record))
      .map((sec) => {
        const fields: DetailFieldView[] = sec.fields
          .map((fieldName): DetailFieldView | undefined => {
            const hint = this.client.resolveFieldHint(schemaName, fieldName, blk.fields);
            if (hint.hidden) {
              return undefined;
            }
            const propSchema = schema?.properties?.[fieldName];
            const widget = inferWidgetForSchema(propSchema, hint);
            const raw = record[fieldName];
            const subRows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : undefined;
            const subColumns =
              hint.columns ??
              (subRows?.[0] ? Object.keys(subRows[0]) : undefined);
            return {
              key: fieldName,
              label: hint.labelKey ? this.t(hint.labelKey) : humanizeIdentifier(fieldName),
              raw,
              display: formatDisplayValue(raw, { ...hint, widget }, record, lookupMap, schemaName, fieldName),
              widget,
              tone: widget === 'badge' ? hint.tones?.[String(raw)] ?? 'neutral' : undefined,
              subColumns,
              subRows,
            };
          })
          .filter((f): f is DetailFieldView => f !== undefined);
        return {
          title: sec.titleKey ? this.t(sec.titleKey) : undefined,
          columns: sec.columns ?? 1,
          fields,
        };
      });

    return {
      title: blk.titleKey ? this.t(blk.titleKey) : undefined,
      sections,
      loading: this.pageHost?.loading() ?? false,
      error: this.pageHost?.error(),
    };
  });

  protected readonly kpiInputs = computed<KpiWidgetInputs>(() => {
    const blk = this.block();
    const ctx = this.pageContext();
    const data = getPathValue(ctx, blk.dataFrom ?? '$self');
    const metrics: KpiMetricView[] = [];
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      for (const col of blk.columns ?? Object.keys(record).filter((k) => !k.startsWith('_'))) {
        metrics.push({
          label: humanizeIdentifier(col),
          value: String(record[col] ?? '—'),
          tone: blk.tone,
        });
      }
    }
    return {
      title: blk.titleKey ? this.t(blk.titleKey) : undefined,
      metrics,
    };
  });

  protected readonly flowBarInputs = computed<FlowBarWidgetInputs>(() => {
    const blk = this.block();
    const ctx = this.pageContext();
    const path = blk.allowedFlowsFrom ?? '$self.allowedFlows';
    const rawFlows =
      getPathValue(ctx, path) ??
      getPathValue(ctx, '$self._allowedFlows');
    const rawBlocked =
      getPathValue(ctx, deriveBlockedFlowsPath(path)) ??
      getPathValue(ctx, '$self._blockedFlows');
    const blockedMap =
      rawBlocked && typeof rawBlocked === 'object' && !Array.isArray(rawBlocked)
        ? (rawBlocked as Record<string, string>)
        : {};
    const flowUxMap = {
      ...(this.pageHost?.flowUx() ?? {}),
      ...(blk.flowUx ?? {}),
    };

    const allowedIds = Array.isArray(rawFlows)
      ? rawFlows.filter((f): f is string => typeof f === 'string')
      : [];
    const allowedSet = new Set(allowedIds);
    const orderedIds = [
      ...allowedIds,
      ...Object.keys(blockedMap).filter((opId) => !allowedSet.has(opId)),
    ];

    const flows: FlowBarItemView[] = orderedIds.map((opId) => {
      const ux = flowUxMap[opId];
      const op = this.safeGetOperation(opId);
      const hasInputs = Object.keys(op?.requestSchema?.properties ?? {}).length > 0;
      const blockedReason = allowedSet.has(opId) ? undefined : blockedMap[opId];
      return {
        operationId: opId,
        label: ux?.labelKey ? this.t(ux.labelKey) : humanizeIdentifier(opId),
        tone: ux?.tone ?? 'neutral',
        shortcut: formatShortcutDisplay(ux?.shortcut),
        rawShortcut: ux?.shortcut,
        blockedReason,
        confirmMessage: ux?.confirmKey ? this.t(ux.confirmKey) : undefined,
        variant: ux?.variant ?? (hasInputs ? 'modal' : 'button'),
        hasInputs,
      };
    });

    return {
      flows,
      disabled: this.submitting(),
      loadingFlowId: this.loadingFlowId(),
      onTrigger: (flow) => {
        if (!flow.blockedReason) {
          void this.handleFlowTrigger(flow);
        }
      },
    };
  });

  protected readonly overlayTriggerInputs = computed<ButtonWidgetInputs>(() => ({
    label: this.block().titleKey
      ? this.t(this.block().titleKey!)
      : this.block().operationId
        ? humanizeIdentifier(this.block().operationId!)
        : 'Open',
    tone: this.block().tone ?? 'primary',
    variant: 'solid',
    type: 'button',
    disabled: this.submitting(),
    loading: false,
    operationId: this.block().operationId,
    onClick: () => {
      const op = this.activeOperation();
      if (!op) {
        return;
      }
      this.openOperationDialog(
        op,
        this.block().titleKey ? this.t(this.block().titleKey!) : humanizeIdentifier(op.operationId),
        this.block().variant === 'drawer' ? 'drawer' : 'modal',
        this.block().fields,
      );
    },
  }));

  protected readonly directButtonInputs = computed<ButtonWidgetInputs>(() => {
    const blk = this.block();
    const opId = blk.operationId;
    let blockedReason: string | undefined;
    let guardedOut = false;

    if (blk.allowedFlowsFrom && opId) {
      const ctx = this.pageContext();
      const rawAllowed = getPathValue(ctx, blk.allowedFlowsFrom) ?? getPathValue(ctx, '$self._allowedFlows');
      const allowed = Array.isArray(rawAllowed) ? rawAllowed.map(String) : [];
      if (!allowed.includes(opId)) {
        guardedOut = true;
        const rawBlocked =
          getPathValue(ctx, deriveBlockedFlowsPath(blk.allowedFlowsFrom)) ??
          getPathValue(ctx, '$self._blockedFlows');
        if (rawBlocked && typeof rawBlocked === 'object' && !Array.isArray(rawBlocked)) {
          blockedReason = (rawBlocked as Record<string, string>)[opId];
        }
      }
    }

    return {
      label: blk.submitLabelKey
        ? this.t(blk.submitLabelKey)
        : blk.titleKey
          ? this.t(blk.titleKey)
          : humanizeIdentifier(opId ?? 'Run'),
      tone: blk.tone ?? 'primary',
      variant: 'solid',
      type: 'button',
      disabled: this.submitting() || guardedOut,
      loading: this.submitting(),
      shortcut: formatShortcutDisplay(blk.shortcut),
      blockedReason,
      operationId: opId,
      onClick: () => {
        if (guardedOut) {
          return;
        }
        const op = this.activeOperation();
        if (!op) {
          return;
        }
        const run = async () => {
          await this.executeOperation(op, undefined);
        };
        if (blk.confirmKey) {
          this.openConfirm(this.t(blk.confirmKey), run);
        } else {
          void run();
        }
      },
    };
  });

  protected readonly submitButtonInputs = computed<ButtonWidgetInputs>(() => ({
    label: this.block().submitLabelKey
      ? this.t(this.block().submitLabelKey!)
      : 'Submit',
    tone: this.block().tone ?? 'primary',
    variant: 'solid',
    type: 'submit',
    disabled: this.submitting(),
    loading: this.submitting(),
    operationId: this.modalOperation()?.operationId ?? this.block().operationId,
  }));

  protected readonly cancelDialogButtonInputs = computed<ButtonWidgetInputs>(() => ({
    label: 'Cancel',
    tone: 'neutral',
    variant: 'outline',
    type: 'button',
    disabled: this.submitting(),
    loading: false,
    confirmRole: 'dismiss',
    onClick: () => {
      this.actDialogOpen.set(false);
      this.confirmDialogOpen.set(false);
      this.formError.set(undefined);
    },
  }));

  protected readonly confirmButtonInputs = computed<ButtonWidgetInputs>(() => ({
    label: 'Confirm',
    tone: 'danger',
    variant: 'solid',
    type: 'button',
    disabled: this.submitting(),
    loading: this.submitting(),
    confirmRole: 'accept',
    onClick: () => {
      const action = this.pendingConfirmAction;
      this.confirmDialogOpen.set(false);
      if (action) {
        void action();
      }
    },
  }));

  protected readonly customComponent = computed(() => {
    const hookId = this.block().customHook;
    return hookId ? this.customHooks.blocks?.[hookId] : undefined;
  });

  protected readonly customInputs = computed<Record<string, unknown>>(() => {
    const blk = this.block();
    const ctx = this.pageContext();
    const resolved: Record<string, unknown> = {};
    for (const [k, path] of Object.entries(blk.inputs ?? {})) {
      resolved[k] = getPathValue(ctx, path);
    }
    if (blk.actions && Object.keys(blk.actions).length > 0) {
      resolved['onAction'] = (actionKey: string, payload?: Record<string, unknown>) =>
        this.triggerDeclaredAction(actionKey, payload);
    }
    return resolved;
  });

  protected actDialogInputs(contentTemplate: DialogWidgetInputs['contentTemplate']): DialogWidgetInputs {
    return {
      open: this.actDialogOpen(),
      dialogId: this.modalOperation()?.operationId ?? 'act',
      dialogRole: 'dialog',
      title: this.actDialogTitle(),
      presentation: this.actDialogPresentation(),
      contentTemplate,
      onClose: () => {
        this.actDialogOpen.set(false);
        this.formError.set(undefined);
      },
    };
  }

  protected confirmDialogInputs(contentTemplate: DialogWidgetInputs['contentTemplate']): DialogWidgetInputs {
    return {
      open: this.confirmDialogOpen(),
      dialogId: 'confirm',
      dialogRole: 'alertdialog',
      title: 'Confirm Action',
      presentation: 'modal',
      contentTemplate,
      onClose: () => {
        this.confirmDialogOpen.set(false);
      },
    };
  }

  protected buildFieldInputs(
    form: FormGroup,
    meta: BuiltFormFieldMeta,
    op: ResolvedOperation | undefined,
  ): FieldWidgetInputs {
    const control = form.get(meta.name)!;
    const widget = inferWidgetForSchema(meta.schema, meta.hint);
    const currencyControl =
      meta.mergedCurrencyField ? form.get(meta.mergedCurrencyField) ?? undefined : undefined;
    const options: SelectOption[] | undefined = meta.schema.enum?.map((v) => ({
      value: v,
      label: humanizeIdentifier(v),
    }));

    const showErr = control.touched || control.dirty || Boolean(control.errors?.['portloomServer']);
    const error = showErr ? extractFirstControlError(control) : undefined;

    let subTableArray: FormArray<FormGroup> | undefined;
    let subTableColumns: SubTableColumnView[] | undefined;
    let onAddRow: (() => void) | undefined;
    let onRemoveRow: ((index: number) => void) | undefined;

    if (widget === 'sub-table' && control instanceof FormArray && meta.schema.items) {
      const itemSchema = resolveSchema(this.client.openApi, meta.schema.items).schema ?? meta.schema.items;
      const itemRequired = new Set(itemSchema.required ?? []);
      const colNames = meta.hint.columns ?? Object.keys(itemSchema.properties ?? {});
      subTableArray = control as FormArray<FormGroup>;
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
      onAddRow = () => {
        subTableArray!.push(buildRowFormGroup(itemSchema, this.client.openApi, undefined, subTableArray!.length + 1));
        subTableArray!.markAsDirty();
        subTableArray!.updateValueAndValidity();
      };
      onRemoveRow = (index: number) => {
        subTableArray!.removeAt(index);
        subTableArray!.markAsDirty();
        subTableArray!.updateValueAndValidity();
      };
    }

    const lookupSearch = meta.hint.lookup
      ? async (query: string) => {
          const lookupCfg = meta.hint.lookup!;
          const valueField = lookupCfg.valueField ?? 'id';
          const searchOp = this.safeGetOperation(lookupCfg.searchOperationId);
          const filterProps = Object.keys(searchOp?.requestSchema?.properties ?? {});
          const queryKey =
            filterProps.includes('query')
              ? 'query'
              : filterProps.includes('name')
                ? 'name'
                : filterProps.includes('q')
                  ? 'q'
                  : filterProps[0];
          const trimmed = query.trim();
          const filters: Record<string, unknown> =
            trimmed && queryKey ? { [queryKey]: trimmed } : {};
          const page = await this.client.search<Record<string, unknown>>(lookupCfg.searchOperationId, {
            filters,
            pagination: { page: 0, size: 10 },
          });
          return page.items.map((item) => ({
            value: String(item[valueField] ?? ''),
            label: this.client.formatLabel(lookupCfg.schema, item),
          }));
        }
      : undefined;

    const schemaName = op?.requestSchemaName;
    const label = meta.hint.labelKey ? this.t(meta.hint.labelKey) : humanizeIdentifier(meta.name);

    return {
      name: meta.name,
      label,
      placeholder: meta.hint.placeholderKey ? this.t(meta.hint.placeholderKey) : undefined,
      help: meta.hint.helpKey ? this.t(meta.hint.helpKey) : undefined,
      widget,
      customHook: meta.hint.customHook,
      control,
      currencyControl,
      currencyOptions: ['EUR', 'USD', 'GBP', 'CHF'],
      options,
      error,
      readOnly: Boolean(meta.hint.readOnly),
      required: meta.required,
      autocomplete: meta.hint.autocomplete,
      lookupSearch,
      lookupInitialLabel:
        meta.hint.lookup && control.value
          ? this.lookupLabels()[`${schemaName ?? ''}:${meta.name}`]?.[String(control.value)]
          : undefined,
      subTableArray,
      subTableColumns,
      getControlError: (ctrl: AbstractControl | null | undefined) =>
        ctrl && (ctrl.touched || ctrl.dirty || ctrl.errors?.['portloomServer'])
          ? extractFirstControlError(ctrl)
          : undefined,
      onAddRow,
      onRemoveRow,
    };
  }

  protected async onSubmitForm(
    event: Event,
    form: FormGroup,
    op: ResolvedOperation | undefined,
  ): Promise<void> {
    event.preventDefault();
    if (!op) {
      return;
    }
    form.markAllAsTouched();
    this.formError.set(undefined);

    const raw = form.getRawValue();
    const payload = coerceSchemaValue(raw, op.requestSchema, this.client.openApi);

    // Trigger sync Angular validators on coerced values
    if (form.invalid) {
      this.formError.set('Please correct the highlighted fields.');
      return;
    }

    const ok = await this.executeOperation(op, payload, form);
    if (ok && this.actDialogOpen()) {
      this.actDialogOpen.set(false);
    }
  }

  private async handleFlowTrigger(flow: FlowBarItemView): Promise<void> {
    const op = this.safeGetOperation(flow.operationId);
    if (!op) {
      return;
    }
    if (flow.hasInputs) {
      this.openOperationDialog(op, flow.label, flow.variant === 'drawer' ? 'drawer' : 'modal');
      return;
    }
    const run = async () => {
      this.loadingFlowId.set(flow.operationId);
      try {
        await this.executeOperation(op, undefined);
      } finally {
        this.loadingFlowId.set(undefined);
      }
    };
    if (flow.confirmMessage) {
      this.openConfirm(flow.confirmMessage, run);
    } else {
      await run();
    }
  }

  private openConfirm(message: string, action: () => Promise<void>): void {
    this.confirmMessage.set(message);
    this.pendingConfirmAction = action;
    this.confirmDialogOpen.set(true);
  }

  private openOperationDialog(
    op: ResolvedOperation,
    title: string,
    presentation: 'modal' | 'drawer',
    blockOverrides?: Record<string, FieldHint>,
  ): void {
    this.modalOperation.set(op);
    this.actDialogTitle.set(title);
    this.actDialogPresentation.set(presentation);
    this.formError.set(undefined);
    if (op.requestSchema) {
      this.initFormForOperation(op, blockOverrides);
    }
    this.actDialogOpen.set(true);
  }

  private initFormForOperation(
    op: ResolvedOperation,
    blockOverrides?: Record<string, FieldHint>,
  ): void {
    const built = buildSchemaFormGroup(
      op.requestSchemaName,
      op.requestSchema!,
      this.client.manifest,
      this.client.openApi,
      blockOverrides,
    );
    this.activeForm.set(built.form);
    this.formFields.set(built.fields);
    this.mergedCurrencyFields.set(built.mergedCurrencyFields);
  }

  private buildRowActions(
    actions: Record<string, ActionBinding> | undefined,
    rowRecord: Record<string, unknown>,
  ): RowActionView[] | undefined {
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
        label: binding.labelKey ? this.t(binding.labelKey) : humanizeIdentifier(key),
        tone: binding.tone ?? 'neutral',
        shortcut: formatShortcutDisplay(binding.shortcut),
      });
    }
    return items.length > 0 ? items : undefined;
  }

  private handleRowSelection(blk: Block, row: TableRowView): void {
    if (blk.onSelect) {
      void this.pageHost?.runReaction(blk.onSelect, row.raw);
      return;
    }
    if (!row.id) {
      return;
    }
    const wsMeta = this.pageHost?.workspaceMeta();
    const matchingWs =
      wsMeta?.schema === blk.schema
        ? wsMeta
        : Object.entries(this.client.manifest.sourceWorkspaces).find(
            ([, ws]) => ws.schema === blk.schema,
          )?.[1];
    if (matchingWs) {
      const base = 'detailRoute' in matchingWs ? matchingWs.detailRoute : `${matchingWs.basePath}/:id`;
      this.pageHost?.navigate(base.replace(':id', encodeURIComponent(row.id)));
    }
  }

  private async triggerDeclaredAction(
    actionKey: string,
    payload?: Record<string, unknown>,
  ): Promise<boolean> {
    const binding = this.block().actions?.[actionKey];
    if (!binding) {
      return false;
    }
    const op = this.safeGetOperation(binding.operationId);
    if (!op) {
      return false;
    }
    const run = async (): Promise<boolean> => {
      const hasReqProps = Object.keys(op.requestSchema?.properties ?? {}).length > 0;
      const body = hasReqProps
        ? coerceSchemaValue(payload ?? {}, op.requestSchema, this.client.openApi)
        : undefined;
      return this.executeOperation(op, body, undefined, binding.onSuccess, payload);
    };
    if (binding.confirmKey) {
      this.openConfirm(this.t(binding.confirmKey), async () => {
        await run();
      });
      return true;
    }
    return run();
  }

  private handleKeydown(event: KeyboardEvent): void {
    if (this.actDialogOpen() || this.confirmDialogOpen() || this.submitting()) {
      return;
    }
    const blk = this.block();
    if (blk.kind === 'act') {
      if (blk.variant === 'flow-bar' || (blk.allowedFlowsFrom && !blk.operationId)) {
        for (const flow of this.flowBarInputs().flows) {
          if (flow.rawShortcut && !flow.blockedReason && matchesShortcutEvent(flow.rawShortcut, event)) {
            event.preventDefault();
            void this.handleFlowTrigger(flow);
            return;
          }
        }
      } else if (blk.shortcut && this.isButtonAct() && matchesShortcutEvent(blk.shortcut, event)) {
        const btn = this.directButtonInputs();
        if (!btn.disabled) {
          event.preventDefault();
          btn.onClick?.();
        }
      }
    }
  }

  private async executeOperation(
    op: ResolvedOperation,
    body: unknown,
    form?: FormGroup,
    reactionOverride?: Reaction,
    extraPathSource?: Record<string, unknown>,
  ): Promise<boolean> {
    this.submitting.set(true);
    this.formError.set(undefined);
    try {
      const ctx = this.pageContext();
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

      const result = await this.client.invoke(op.operationId, {
        pathParams: Object.keys(pathParams).length > 0 ? pathParams : undefined,
        body,
      });

      const reaction = reactionOverride ?? this.block().onSuccess;
      if (reaction) {
        await this.pageHost?.runReaction(reaction, result.data);
      } else {
        this.pageHost?.refreshData();
        this.toast.show(`${humanizeIdentifier(op.operationId)} completed.`, 'success');
      }
      return true;
    } catch (err) {
      const msg = form
        ? applyProblemErrorsToForm(form, err)
        : err instanceof Error
          ? err.message
          : 'Request failed.';
      this.formError.set(msg ?? 'Request failed.');
      if (!form) {
        this.toast.show(msg ?? 'Request failed.', 'danger');
      }
      return false;
    } finally {
      this.submitting.set(false);
    }
  }

  private async loadTable(blk: Block, fixedFilter: Record<string, unknown>): Promise<void> {
    if (!blk.operationId) {
      return;
    }
    this.tableLoading.set(true);
    this.tableError.set(undefined);
    try {
      const filters: Record<string, unknown> = { ...fixedFilter };
      for (const [k, v] of Object.entries(this.quickFilterValues())) {
        if (v) {
          filters[k] = v;
        }
      }
      const sort = this.tableSortField()
        ? [{ field: this.tableSortField()!, direction: this.tableSortDirection() }]
        : undefined;
      const resp = await this.client.search<Record<string, unknown>>(blk.operationId, {
        filters,
        pagination: { page: this.tablePage(), size: this.tableSize() },
        sort,
      });
      this.tableRows.set(resp.items);
      this.tableTotal.set(resp.totalElements);

      const op = this.safeGetOperation(blk.operationId);
      const schemaName = blk.schema ?? op?.responseItemSchemaName ?? op?.responseSchemaName;
      if (schemaName) {
        await this.prefetchLookupLabels(schemaName, resp.items);
      }
    } catch (err) {
      this.tableError.set(err instanceof Error ? err.message : 'Failed to load data.');
    } finally {
      this.tableLoading.set(false);
    }
  }

  private async prefetchLookupLabels(
    schemaName: string,
    rows: Array<Record<string, unknown>>,
  ): Promise<void> {
    const schemaFields = this.client.manifest.schemas[schemaName]?.fields ?? {};
    for (const [fieldName, hint] of Object.entries(schemaFields)) {
      if (hint.widget !== 'lookup' || !hint.lookup) {
        continue;
      }
      const valueField = hint.lookup.valueField ?? 'id';
      const neededIds = [...new Set(rows.map((r) => r[fieldName]).filter(Boolean).map(String))];
      if (neededIds.length === 0) {
        continue;
      }
      const cacheKey = `${schemaName}:${fieldName}`;
      try {
        const res = await this.client.search<Record<string, unknown>>(hint.lookup.searchOperationId, {
          pagination: { page: 0, size: 100 },
        });
        const next: Record<string, string> = { ...(this.lookupLabels()[cacheKey] ?? {}) };
        for (const item of res.items) {
          const id = item[valueField];
          if (id !== undefined && id !== null) {
            next[String(id)] = this.client.formatLabel(hint.lookup.schema, item);
          }
        }
        this.lookupLabels.update((prev) => ({ ...prev, [cacheKey]: next }));
      } catch {
        // Non-fatal fallback: raw ID remains displayed.
      }
    }
  }

  private safeGetOperation(operationId: string): ResolvedOperation | undefined {
    try {
      return this.client.getOperation(operationId);
    } catch {
      return undefined;
    }
  }
}
