import { InjectionToken, type TemplateRef, type Type } from '@angular/core';
import type { AbstractControl, FormArray, FormGroup } from '@angular/forms';
import type {
  ContentVariant,
  DialogPresentation,
  FieldWidget,
  SemanticTone,
  SortDirection,
} from '@portloom/client-core';

export interface SelectOption {
  value: string;
  label: string;
}

export interface ToastMessage {
  id: string;
  message: string;
  tone: SemanticTone;
  key?: string;
}

export interface ResolvedNavItem {
  label: string;
  icon?: string;
  to?: string;
  active: boolean;
  children?: ResolvedNavItem[];
}

export interface ResolvedLinkItem {
  label: string;
  to?: string;
  externalHref?: string;
  openDialog?: string;
}

export interface TableColumnView {
  key: string;
  label: string;
  widget: FieldWidget;
  sortable: boolean;
  tones?: Record<string, SemanticTone>;
}

export interface TableCellValue {
  raw: unknown;
  display: string;
  widget: FieldWidget;
  tone?: SemanticTone;
  subColumns?: string[];
}

export interface RowActionView {
  key: string;
  label: string;
  tone: SemanticTone;
  shortcut?: string;
}

export interface TableRowView {
  id?: string;
  raw: Record<string, unknown>;
  cells: Record<string, TableCellValue>;
  selected?: boolean;
  actions?: RowActionView[];
}

export interface QuickFilterView {
  field: string;
  label: string;
  options: SelectOption[];
  value: string;
}

export interface DetailFieldView {
  key: string;
  label: string;
  raw: unknown;
  display: string;
  widget: FieldWidget;
  tone?: SemanticTone;
  subColumns?: string[];
  subRows?: Array<Record<string, unknown>>;
}

export interface DetailSectionView {
  title?: string;
  columns: number;
  fields: DetailFieldView[];
}

export interface KpiMetricView {
  label: string;
  value: string;
  tone?: SemanticTone;
  subtitle?: string;
}

export interface FlowBarItemView {
  operationId: string;
  label: string;
  tone: SemanticTone;
  shortcut?: string;
  rawShortcut?: string;
  blockedReason?: string;
  confirmMessage?: string;
  variant: 'button' | 'modal' | 'drawer';
  hasInputs: boolean;
}

export interface SubTableColumnView {
  name: string;
  label: string;
  widget: FieldWidget;
  required: boolean;
  options?: SelectOption[];
}

export interface LookupSearchFn {
  (query: string): Promise<Array<{ value: string; label: string }>>;
}

// --- The 12 Semantic WidgetKit Component Contracts ---

export type ShellWidgetInputs = {
  shell: string;
  pageKey?: string;
  pageState?: string;
  title?: string;
  navTemplate?: TemplateRef<unknown>;
  showcaseTemplate?: TemplateRef<unknown>;
  mainTemplate: TemplateRef<unknown>;
  overlaysTemplate?: TemplateRef<unknown>;
  slotNames?: string[];
  slotTemplate?: TemplateRef<{ $implicit: string }>;
}

export type NavWidgetInputs = {
  items: ResolvedNavItem[];
  authenticated: boolean;
  actorLabel?: string;
  brandLabel?: string;
  onNavigate: (route: string) => void;
  onLogout: () => void;
}

export type ContentWidgetInputs = {
  variant: ContentVariant;
  title?: string;
  subtitle?: string;
  tone?: SemanticTone;
  media?: string;
  markdown?: string;
  text?: string;
  links?: ResolvedLinkItem[];
  onNavigate?: (route: string) => void;
  onOpenDialog?: (dialogKey: string) => void;
}

export type TableWidgetInputs = {
  title?: string;
  columns: TableColumnView[];
  rows: TableRowView[];
  totalElements: number;
  page: number;
  size: number;
  sortField?: string;
  sortDirection?: SortDirection;
  quickFilters: QuickFilterView[];
  loading: boolean;
  error?: string;
  clickable: boolean;
  onSortChange: (field: string) => void;
  onPageChange: (page: number) => void;
  onQuickFilterChange: (field: string, value: string) => void;
  onRowClick: (row: TableRowView) => void;
  onRowAction?: (row: TableRowView, actionKey: string) => void;
}

export type ListWidgetInputs = {
  title?: string;
  subtitle?: string;
  columns: TableColumnView[];
  rows: TableRowView[];
  loading: boolean;
  error?: string;
  selectable: boolean;
  onSelect: (row: TableRowView) => void;
  onRowAction?: (row: TableRowView, actionKey: string) => void;
}

export type DetailWidgetInputs = {
  title?: string;
  sections: DetailSectionView[];
  loading: boolean;
  error?: string;
}

export type KpiWidgetInputs = {
  title?: string;
  metrics: KpiMetricView[];
}

export type FieldWidgetInputs = {
  name: string;
  label: string;
  placeholder?: string;
  help?: string;
  widget: FieldWidget;
  customHook?: string;
  control: AbstractControl;
  currencyControl?: AbstractControl;
  currencyOptions?: string[];
  options?: SelectOption[];
  error?: string;
  readOnly: boolean;
  required: boolean;
  autocomplete?: string;
  lookupSearch?: LookupSearchFn;
  lookupInitialLabel?: string;
  subTableArray?: FormArray<FormGroup>;
  subTableColumns?: SubTableColumnView[];
  getControlError?: (control: AbstractControl | null | undefined) => string | undefined;
  onAddRow?: () => void;
  onRemoveRow?: (index: number) => void;
}

export type ButtonWidgetInputs = {
  label: string;
  tone: SemanticTone;
  variant: 'solid' | 'outline' | 'link';
  type: 'button' | 'submit';
  disabled: boolean;
  loading: boolean;
  shortcut?: string;
  blockedReason?: string;
  operationId?: string;
  confirmRole?: 'accept' | 'dismiss';
  onClick?: () => void;
}

export type FlowBarWidgetInputs = {
  flows: FlowBarItemView[];
  disabled: boolean;
  loadingFlowId?: string;
  onTrigger: (flow: FlowBarItemView) => void;
}

export type DialogWidgetInputs = {
  open: boolean;
  dialogId?: string;
  dialogRole?: 'dialog' | 'alertdialog';
  title?: string;
  presentation: DialogPresentation;
  contentTemplate: TemplateRef<unknown>;
  onClose: () => void;
}

export type ToastWidgetInputs = {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}

export type BadgeWidgetInputs = {
  label: string;
  tone: SemanticTone;
}

export interface WidgetKit {
  shell: Type<unknown>;
  nav: Type<unknown>;
  content: Type<unknown>;
  table: Type<unknown>;
  list?: Type<unknown>;
  detail: Type<unknown>;
  kpi: Type<unknown>;
  field: Type<unknown>;
  button: Type<unknown>;
  flowBar: Type<unknown>;
  dialog: Type<unknown>;
  toast: Type<unknown>;
  badge: Type<unknown>;
}

export const WIDGET_KIT = new InjectionToken<WidgetKit>('PORTLOOM_WIDGET_KIT');
