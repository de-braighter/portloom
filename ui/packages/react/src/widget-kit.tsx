import { createContext, useContext, type ComponentType, type ReactNode } from 'react';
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
  description?: string;
}

export interface StepperItemView {
  state: string;
  label: string;
  badge?: string;
  active: boolean;
  enabled: boolean;
}

export interface StepperView {
  items: StepperItemView[];
  onSelectState: (nextState: string) => void;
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

// --- The 12+1 Semantic WidgetKit Component Contracts (React 19) ---

export interface ShellWidgetProps {
  shell: string;
  pageKey?: string;
  pageState?: string;
  title?: string;
  stepper?: StepperView;
  nav?: ReactNode;
  showcase?: ReactNode;
  main: ReactNode;
  overlays?: ReactNode;
  slotNames?: string[];
  renderSlot?: (slotName: string) => ReactNode;
}

export interface NavWidgetProps {
  items: ResolvedNavItem[];
  authenticated: boolean;
  actorLabel?: string;
  brandLabel?: string;
  onNavigate: (route: string) => void;
  onLogout: () => void;
}

export interface ContentWidgetProps {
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

export interface TableWidgetProps {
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

export interface ListWidgetProps {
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

export interface CardsWidgetProps {
  title?: string;
  subtitle?: string;
  columns: TableColumnView[];
  rows: TableRowView[];
  quickFilters: QuickFilterView[];
  searchQuery: string;
  loading: boolean;
  error?: string;
  selectable: boolean;
  onSearchQueryChange: (query: string) => void;
  onQuickFilterChange: (field: string, value: string) => void;
  onSelect: (row: TableRowView) => void;
  onRowAction?: (row: TableRowView, actionKey: string) => void;
}

export interface DetailWidgetProps {
  title?: string;
  sections: DetailSectionView[];
  loading: boolean;
  error?: string;
}

export interface KpiWidgetProps {
  title?: string;
  metrics: KpiMetricView[];
}

export interface FieldWidgetProps {
  name: string;
  label: string;
  placeholder?: string;
  help?: string;
  widget: FieldWidget;
  customHook?: string;
  value: unknown;
  onChange: (value: unknown) => void;
  onBlur: () => void;
  currencyValue?: string;
  onCurrencyChange?: (currency: string) => void;
  currencyOptions?: string[];
  options?: SelectOption[];
  exclusiveOption?: string;
  error?: string;
  readOnly: boolean;
  required: boolean;
  autocomplete?: string;
  lookupSearch?: LookupSearchFn;
  lookupInitialLabel?: string;
  subTableRows?: Array<Record<string, unknown>>;
  subTableColumns?: SubTableColumnView[];
  subTableErrors?: Array<Record<string, string | undefined>>;
  onSubTableCellChange?: (rowIndex: number, colName: string, value: unknown) => void;
  onSubTableCellBlur?: (rowIndex: number, colName: string) => void;
  onAddRow?: () => void;
  onRemoveRow?: (index: number) => void;
}

export interface ButtonWidgetProps {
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

export interface FlowBarWidgetProps {
  flows: FlowBarItemView[];
  disabled: boolean;
  loadingFlowId?: string;
  onTrigger: (flow: FlowBarItemView) => void;
}

export interface DialogWidgetProps {
  open: boolean;
  dialogId?: string;
  dialogRole?: 'dialog' | 'alertdialog';
  title?: string;
  presentation: DialogPresentation;
  children: ReactNode;
  onClose: () => void;
}

export interface ToastWidgetProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}

export interface BadgeWidgetProps {
  label: string;
  tone: SemanticTone;
}

export interface WidgetKit {
  shell: ComponentType<ShellWidgetProps>;
  nav: ComponentType<NavWidgetProps>;
  content: ComponentType<ContentWidgetProps>;
  table: ComponentType<TableWidgetProps>;
  list?: ComponentType<ListWidgetProps>;
  cards?: ComponentType<CardsWidgetProps>;
  detail: ComponentType<DetailWidgetProps>;
  kpi: ComponentType<KpiWidgetProps>;
  field: ComponentType<FieldWidgetProps>;
  button: ComponentType<ButtonWidgetProps>;
  flowBar: ComponentType<FlowBarWidgetProps>;
  dialog: ComponentType<DialogWidgetProps>;
  toast: ComponentType<ToastWidgetProps>;
  badge: ComponentType<BadgeWidgetProps>;
}

export const WidgetKitContext = createContext<WidgetKit | null>(null);

export interface WidgetKitProviderProps {
  kit: WidgetKit;
  children: ReactNode;
}

export function WidgetKitProvider({ kit, children }: WidgetKitProviderProps) {
  return <WidgetKitContext.Provider value={kit}>{children}</WidgetKitContext.Provider>;
}

export function useWidgetKit(): WidgetKit {
  const kit = useContext(WidgetKitContext);
  if (!kit) {
    throw new Error('useWidgetKit must be used inside a <PortloomProvider> or <WidgetKitProvider>.');
  }
  return kit;
}
