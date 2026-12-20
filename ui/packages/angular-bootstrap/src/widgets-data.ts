import {
  Component,
  computed,
  input,
  signal,
} from '@angular/core';
import {
  ReactiveFormsModule,
  type AbstractControl,
  type FormArray,
  type FormGroup,
} from '@angular/forms';
import type { FieldWidget, SemanticTone, SortDirection } from '@portloom/client-core';
import type {
  DetailSectionView,
  FlowBarItemView,
  LookupSearchFn,
  QuickFilterView,
  SelectOption,
  SubTableColumnView,
  TableColumnView,
  TableRowView,
} from '@portloom/angular';
import { bsButtonClass, bsTone } from './tone.js';

@Component({
  selector: 'pl-bs-flow-bar',
  standalone: true,
  template: `
    @if (flows().length > 0) {
      <div class="card border-0 shadow-sm" data-pl-flow-bar="true" role="toolbar" aria-label="Available actions">
        <div class="card-body d-flex flex-wrap align-items-center gap-2 py-2 px-3">
          <span class="small text-body-secondary fw-semibold me-1 pl-flow-bar-caption">Actions</span>
          @for (flow of flows(); track flow.operationId) {
            <button
              type="button"
              [class]="flowClass(flow)"
              [disabled]="disabled() || Boolean(flow.blockedReason) || loadingFlowId() === flow.operationId"
              [title]="flow.blockedReason || null"
              [attr.data-pl-operation]="flow.operationId"
              [attr.data-pl-tone]="flow.tone"
              [attr.data-pl-blocked-reason]="flow.blockedReason || null"
              (click)="!flow.blockedReason && onTrigger()(flow)"
            >
              @if (loadingFlowId() === flow.operationId) {
                <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
              }
              <span>{{ flow.label }}</span>
              @if (flow.shortcut) {
                <kbd class="ms-2 pl-jq-kbd">{{ flow.shortcut }}</kbd>
              }
              @if (flow.blockedReason) {
                <span class="ms-2 small fw-normal">· {{ flow.blockedReason }}</span>
              }
            </button>
          }
        </div>
      </div>
    }
  `,
})
export class BsFlowBarComponent {
  protected readonly Boolean = Boolean;
  readonly flows = input<FlowBarItemView[]>([]);
  readonly disabled = input(false);
  readonly loadingFlowId = input<string | undefined>(undefined);
  readonly onTrigger = input.required<(flow: FlowBarItemView) => void>();

  protected flowClass(flow: FlowBarItemView): string {
    if (flow.blockedReason) {
      return `${bsButtonClass('neutral', 'outline')} btn-sm`;
    }
    return `${bsButtonClass(flow.tone, 'solid')} btn-sm`;
  }
}

@Component({
  selector: 'pl-bs-list',
  standalone: true,
  template: `
    <div class="card border-0 shadow-sm" data-pl-list="true">
      @if (title() || subtitle()) {
        <div class="card-header bg-body border-bottom py-3">
          @if (title()) {
            <h2 class="h6 fw-semibold mb-0">{{ title() }}</h2>
          }
          @if (subtitle()) {
            <div class="small text-body-secondary mt-1">{{ subtitle() }}</div>
          }
        </div>
      }
      @if (error()) {
        <div class="alert alert-danger m-3" role="alert">{{ error() }}</div>
      }
      <div class="list-group list-group-flush p-2 d-flex flex-column gap-1">
        @if (loading()) {
          <div class="list-group-item py-4 text-center text-body-secondary border-0">
            <span class="spinner-border spinner-border-sm me-2" role="status"></span>
            Loading…
          </div>
        } @else if (rows().length === 0) {
          <div class="list-group-item py-4 text-center text-body-secondary small border-0">
            No items available.
          </div>
        } @else {
          @for (row of rows(); track row.id || $index) {
            <div
              class="list-group-item py-2 px-3 border-0 rounded-3"
              [class.list-group-item-action]="selectable()"
              [class.pl-jq-selected-item]="row.selected"
              [style.cursor]="selectable() ? 'pointer' : 'default'"
              [attr.data-pl-list-id]="row.id || null"
              [attr.data-pl-selected]="row.selected ? 'true' : null"
              (click)="selectable() && onSelect()(row)"
            >
              <div class="d-flex align-items-center justify-content-between gap-2">
                <span class="fw-semibold text-break">{{ primaryCellDisplay(row) }}</span>
                <div class="d-flex flex-wrap gap-1 flex-shrink-0">
                  @for (col of badgeColumns(); track col.key) {
                    @if (row.cells[col.key]?.display && row.cells[col.key]?.display !== '—') {
                      <span
                        [class]="badgeClass(row.cells[col.key]?.tone)"
                        [attr.data-pl-field]="col.key"
                        [attr.data-pl-tone]="row.cells[col.key]?.tone || 'neutral'"
                      >
                        {{ row.cells[col.key]?.display }}
                      </span>
                    }
                  }
                </div>
              </div>
              @for (col of secondaryTextColumns(); track col.key) {
                @if (row.cells[col.key]?.display && row.cells[col.key]?.display !== '—') {
                  <div class="small text-body-secondary mt-1" [attr.data-pl-field]="col.key">
                    {{ row.cells[col.key]?.display }}
                  </div>
                }
              }
              @if (row.actions && row.actions.length > 0) {
                <div class="d-flex flex-wrap gap-1 mt-2">
                  @for (act of row.actions; track act.key) {
                    <button
                      type="button"
                      [class]="actionButtonClass(act.tone)"
                      [attr.data-pl-row-action]="act.key"
                      (click)="handleActionClick($event, row, act.key)"
                    >
                      {{ act.label }}
                    </button>
                  }
                </div>
              }
            </div>
          }
        }
      </div>
    </div>
  `,
})
export class BsListComponent {
  readonly title = input<string | undefined>(undefined);
  readonly subtitle = input<string | undefined>(undefined);
  readonly columns = input<TableColumnView[]>([]);
  readonly rows = input<TableRowView[]>([]);
  readonly loading = input(false);
  readonly error = input<string | undefined>(undefined);
  readonly selectable = input(false);
  readonly onSelect = input.required<(row: TableRowView) => void>();
  readonly onRowAction = input<((row: TableRowView, actionKey: string) => void) | undefined>(undefined);

  protected readonly badgeColumns = computed(() =>
    this.columns().filter((c) => c.widget === 'badge'),
  );

  protected readonly nonBadgeColumns = computed(() =>
    this.columns().filter((c) => c.widget !== 'badge'),
  );

  protected readonly secondaryTextColumns = computed(() =>
    this.nonBadgeColumns().slice(1),
  );

  protected primaryCellDisplay(row: TableRowView): string {
    const first = this.nonBadgeColumns()[0] ?? this.columns()[0];
    return first ? (row.cells[first.key]?.display ?? row.id ?? '—') : (row.id ?? '—');
  }

  protected badgeClass(tone: SemanticTone | undefined): string {
    return `badge rounded-pill text-bg-${bsTone(tone)}`;
  }

  protected actionButtonClass(tone: SemanticTone): string {
    return `${bsButtonClass(tone, 'outline')} btn-sm py-0 px-2`;
  }

  protected handleActionClick(event: Event, row: TableRowView, actionKey: string): void {
    event.stopPropagation();
    this.onRowAction()?.(row, actionKey);
  }
}

@Component({
  selector: 'pl-bs-table',
  standalone: true,
  template: `
    <div class="card border-0 shadow-sm">
      <div class="card-body">
        <div class="d-flex flex-wrap align-items-center justify-content-between gap-3 mb-3">
          <div>
            @if (title()) {
              <h2 class="h5 fw-semibold mb-0">{{ title() }}</h2>
            }
            <div class="small text-body-secondary">{{ totalElements() }} record(s)</div>
          </div>
          @if (quickFilters().length > 0) {
            <div class="d-flex flex-wrap gap-2">
              @for (qf of quickFilters(); track qf.field) {
                <select
                  class="form-select form-select-sm"
                  style="width: auto; min-width: 11rem"
                  [attr.aria-label]="qf.label"
                  [attr.data-pl-quick-filter]="qf.field"
                  [value]="qf.value"
                  (change)="onFilterSelect(qf.field, $event)"
                >
                  <option value="">All {{ qf.label }}</option>
                  @for (opt of qf.options; track opt.value) {
                    <option [value]="opt.value">{{ opt.label }}</option>
                  }
                </select>
              }
            </div>
          }
        </div>

        @if (error()) {
          <div class="alert alert-danger mb-3" role="alert">{{ error() }}</div>
        }

        <div class="table-responsive">
          <table class="table table-hover align-middle mb-0" [class.pl-bs-table-clickable]="clickable()">
            <thead class="table-light">
              <tr>
                @for (col of columns(); track col.key) {
                  <th scope="col" class="text-nowrap">
                    @if (col.sortable) {
                      <button
                        type="button"
                        class="btn btn-link btn-sm p-0 text-decoration-none text-dark fw-semibold"
                        (click)="onSortChange()(col.key)"
                      >
                        {{ col.label }}
                        @if (sortField() === col.key) {
                          <span class="ms-1">{{ sortDirection() === 'DESC' ? '▼' : '▲' }}</span>
                        }
                      </button>
                    } @else {
                      <span class="fw-semibold">{{ col.label }}</span>
                    }
                  </th>
                }
              </tr>
            </thead>
            <tbody>
              @if (loading()) {
                <tr>
                  <td [attr.colspan]="columns().length" class="text-center py-4 text-body-secondary">
                    <span class="spinner-border spinner-border-sm me-2" role="status"></span>
                    Loading…
                  </td>
                </tr>
              } @else if (rows().length === 0) {
                <tr>
                  <td [attr.colspan]="columns().length" class="text-center py-4 text-body-secondary">
                    No records found.
                  </td>
                </tr>
              } @else {
                @for (row of rows(); track row.id || $index) {
                  <tr
                    [class.table-active]="row.selected"
                    [attr.data-pl-row-id]="row.id || null"
                    [attr.data-pl-selected]="row.selected ? 'true' : null"
                    (click)="clickable() && onRowClick()(row)"
                  >
                    @for (col of columns(); track col.key) {
                      <td [attr.data-pl-field]="col.key" [attr.data-pl-widget]="row.cells[col.key]?.widget || null">
                        @if (row.cells[col.key]?.widget === 'badge') {
                          <span
                            [class]="badgeClass(row.cells[col.key]?.tone)"
                            [attr.data-pl-field]="col.key"
                            [attr.data-pl-tone]="row.cells[col.key]?.tone || 'neutral'"
                          >
                            {{ row.cells[col.key]?.display }}
                          </span>
                        } @else {
                          {{ row.cells[col.key]?.display ?? '—' }}
                        }
                      </td>
                    }
                    @if (hasRowActions()) {
                      <td class="text-end text-nowrap">
                        @for (act of row.actions || []; track act.key) {
                          <button
                            type="button"
                            class="btn btn-outline-secondary btn-sm ms-1"
                            [attr.data-pl-row-action]="act.key"
                            (click)="handleRowAction($event, row, act.key)"
                          >
                            {{ act.label }}
                          </button>
                        }
                      </td>
                    }
                  </tr>
                }
              }
            </tbody>
          </table>
        </div>

        @if (totalPages() > 1) {
          <nav class="d-flex justify-content-between align-items-center mt-3" aria-label="Pagination">
            <span class="small text-body-secondary">Page {{ page() + 1 }} of {{ totalPages() }}</span>
            <div class="btn-group btn-group-sm">
              <button
                type="button"
                class="btn btn-outline-secondary"
                [disabled]="page() <= 0"
                (click)="onPageChange()(page() - 1)"
              >
                Previous
              </button>
              <button
                type="button"
                class="btn btn-outline-secondary"
                [disabled]="page() + 1 >= totalPages()"
                (click)="onPageChange()(page() + 1)"
              >
                Next
              </button>
            </div>
          </nav>
        }
      </div>
    </div>
  `,
})
export class BsTableComponent {
  readonly title = input<string | undefined>(undefined);
  readonly columns = input<TableColumnView[]>([]);
  readonly rows = input<TableRowView[]>([]);
  readonly totalElements = input(0);
  readonly page = input(0);
  readonly size = input(20);
  readonly sortField = input<string | undefined>(undefined);
  readonly sortDirection = input<SortDirection | undefined>(undefined);
  readonly quickFilters = input<QuickFilterView[]>([]);
  readonly loading = input(false);
  readonly error = input<string | undefined>(undefined);
  readonly clickable = input(false);
  readonly onSortChange = input.required<(field: string) => void>();
  readonly onPageChange = input.required<(page: number) => void>();
  readonly onQuickFilterChange = input.required<(field: string, value: string) => void>();
  readonly onRowClick = input.required<(row: TableRowView) => void>();
  readonly onRowAction = input<((row: TableRowView, actionKey: string) => void) | undefined>(undefined);

  protected readonly hasRowActions = computed(() =>
    this.rows().some((r) => (r.actions?.length ?? 0) > 0),
  );

  protected handleRowAction(event: Event, row: TableRowView, actionKey: string): void {
    event.stopPropagation();
    this.onRowAction()?.(row, actionKey);
  }

  protected readonly totalPages = computed(() =>
    this.totalElements() === 0 ? 1 : Math.ceil(this.totalElements() / Math.max(1, this.size())),
  );

  protected badgeClass(tone: SemanticTone | undefined): string {
    return `badge rounded-pill text-bg-${bsTone(tone)}`;
  }

  protected onFilterSelect(field: string, event: Event): void {
    const val = (event.target as HTMLSelectElement).value;
    this.onQuickFilterChange()(field, val);
  }
}

@Component({
  selector: 'pl-bs-detail',
  standalone: true,
  template: `
    <div class="d-flex flex-column gap-3">
      @if (error()) {
        <div class="alert alert-danger mb-3" role="alert">{{ error() }}</div>
      }
      @if (loading()) {
        <div class="card border-0 shadow-sm">
          <div class="card-body py-4 text-center text-body-secondary">
            <span class="spinner-border spinner-border-sm me-2" role="status"></span>
            Loading details…
          </div>
        </div>
      } @else {
        @for (sec of sections(); track $index) {
          <section class="card border-0 shadow-sm">
            <div class="card-body">
              @if (sec.title) {
                <h2 class="h6 text-uppercase text-body-secondary fw-semibold mb-3">{{ sec.title }}</h2>
              }
              <div [class]="gridClass(sec.columns)">
                @for (field of sec.fields; track field.key) {
                  <div class="col" [attr.data-pl-field]="field.key" [attr.data-pl-widget]="field.widget">
                    <div class="small text-body-secondary mb-1">{{ field.label }}</div>
                    @if (field.widget === 'badge') {
                      <span
                        [class]="badgeClass(field.tone)"
                        [attr.data-pl-field]="field.key"
                        [attr.data-pl-tone]="field.tone || 'neutral'"
                      >{{ field.display }}</span>
                    } @else if (field.widget === 'sub-table' && field.subRows) {
                      <div class="table-responsive border rounded-2 mt-1">
                        <table class="table table-sm mb-0">
                          <thead class="table-light">
                            <tr>
                              @for (sc of field.subColumns || []; track sc) {
                                <th>{{ sc }}</th>
                              }
                            </tr>
                          </thead>
                          <tbody>
                            @for (sr of field.subRows; track $index) {
                              <tr>
                                @for (sc of field.subColumns || []; track sc) {
                                  <td>{{ sr[sc] ?? '—' }}</td>
                                }
                              </tr>
                            }
                          </tbody>
                        </table>
                      </div>
                    } @else {
                      <div class="fw-medium">{{ field.display }}</div>
                    }
                  </div>
                }
              </div>
            </div>
          </section>
        }
      }
    </div>
  `,
})
export class BsDetailComponent {
  readonly title = input<string | undefined>(undefined);
  readonly sections = input<DetailSectionView[]>([]);
  readonly loading = input(false);
  readonly error = input<string | undefined>(undefined);

  protected gridClass(cols: number): string {
    const clamped = Math.max(1, Math.min(4, cols));
    return `row row-cols-1 row-cols-md-${clamped} g-3`;
  }

  protected badgeClass(tone: SemanticTone | undefined): string {
    return `badge rounded-pill text-bg-${bsTone(tone)}`;
  }
}

@Component({
  selector: 'pl-bs-field',
  standalone: true,
  imports: [ReactiveFormsModule],
  template: `
    <div
      class="mb-3 position-relative"
      [attr.data-pl-field]="name()"
      [attr.data-pl-widget]="widget()"
      [attr.data-pl-hook]="customHook() || null"
    >
      @if (widget() === 'toggle') {
        <div class="form-check form-switch">
          <input
            type="checkbox"
            class="form-check-input"
            [class.is-invalid]="!!error()"
            [attr.aria-invalid]="error() ? 'true' : null"
            [attr.aria-describedby]="error() ? ('err-' + name()) : null"
            [id]="'field-' + name()"
            [formControl]="$any(control())"
          />
          <label class="form-check-label fw-medium" [for]="'field-' + name()">
            {{ label() }}
          </label>
          @if (error()) {
            <div [id]="'err-' + name()" class="invalid-feedback d-block" role="alert">{{ error() }}</div>
          }
        </div>
      } @else {
        <label class="form-label fw-medium" [for]="'field-' + name()">
          {{ label() }}
          @if (required()) {
            <span class="text-danger ms-1">*</span>
          }
        </label>

        @if (widget() === 'textarea' || widget() === 'markdown') {
          <textarea
            class="form-control"
            rows="4"
            [class.is-invalid]="!!error()"
            [attr.aria-invalid]="error() ? 'true' : null"
            [attr.aria-describedby]="error() ? ('err-' + name()) : null"
            [id]="'field-' + name()"
            [placeholder]="placeholder() || ''"
            [readOnly]="readOnly()"
            [formControl]="$any(control())"
          ></textarea>
        } @else if (widget() === 'select') {
          <select
            class="form-select"
            [class.is-invalid]="!!error()"
            [attr.aria-invalid]="error() ? 'true' : null"
            [attr.aria-describedby]="error() ? ('err-' + name()) : null"
            [id]="'field-' + name()"
            [formControl]="$any(control())"
          >
            <option value="">Select…</option>
            @for (opt of options() || []; track opt.value) {
              <option [value]="opt.value">{{ opt.label }}</option>
            }
          </select>
        } @else if (widget() === 'radio') {
          <div class="d-flex flex-wrap gap-3">
            @for (opt of options() || []; track opt.value) {
              <div class="form-check">
                <input
                  type="radio"
                  class="form-check-input"
                  [attr.aria-invalid]="error() ? 'true' : null"
                  [id]="'field-' + name() + '-' + opt.value"
                  [value]="opt.value"
                  [formControl]="$any(control())"
                />
                <label class="form-check-label" [for]="'field-' + name() + '-' + opt.value">
                  {{ opt.label }}
                </label>
              </div>
            }
          </div>
        } @else if (widget() === 'currency' && currencyControl()) {
          <div class="input-group has-validation">
            <input
              type="text"
              inputmode="decimal"
              class="form-control"
              [class.is-invalid]="!!error()"
              [attr.aria-invalid]="error() ? 'true' : null"
              [attr.aria-describedby]="error() ? ('err-' + name()) : null"
              [id]="'field-' + name()"
              [placeholder]="placeholder() || '0.00'"
              [readOnly]="readOnly()"
              [formControl]="$any(control())"
            />
            <select
              class="form-select"
              style="max-width: 6.5rem"
              aria-label="Currency"
              [formControl]="$any(currencyControl())"
            >
              @for (cur of currencyOptions() || ['EUR', 'USD', 'GBP', 'CHF']; track cur) {
                <option [value]="cur">{{ cur }}</option>
              }
            </select>
            @if (error()) {
              <div [id]="'err-' + name()" class="invalid-feedback" role="alert">{{ error() }}</div>
            }
          </div>
        } @else if (widget() === 'lookup') {
          <input
            type="text"
            class="form-control"
            autocomplete="off"
            [class.is-invalid]="!!error()"
            [attr.aria-invalid]="error() ? 'true' : null"
            [attr.aria-describedby]="error() ? ('err-' + name()) : null"
            [id]="'field-' + name()"
            [placeholder]="placeholder() || 'Search…'"
            [value]="lookupQuery()"
            (focus)="onLookupFocus()"
            (input)="onLookupInput($event)"
            (blur)="onLookupBlur()"
          />
          @if (lookupOpen() && lookupOptions().length > 0) {
            <div class="list-group position-absolute w-100 shadow pl-bs-lookup-dropdown mt-1" role="listbox">
              @for (opt of lookupOptions(); track opt.value) {
                <button
                  type="button"
                  role="option"
                  class="list-group-item list-group-item-action"
                  [attr.data-pl-option-value]="opt.value"
                  (mousedown)="selectLookupOption(opt)"
                >
                  {{ opt.label }}
                </button>
              }
            </div>
          }
        } @else if (widget() === 'sub-table' && subTableArray()) {
          <div class="border rounded-3 overflow-hidden">
            <table class="table table-sm align-middle mb-0">
              <thead class="table-light">
                <tr>
                  @for (col of subTableColumns() || []; track col.name) {
                    <th scope="col">{{ col.label }}</th>
                  }
                  <th scope="col" style="width: 3rem"><span class="visually-hidden">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                @for (rowGroup of subTableArray()!.controls; track $index; let rowIdx = $index) {
                  <tr>
                    @for (col of subTableColumns() || []; track col.name) {
                      <td>
                        @if (col.widget === 'number') {
                          <input
                            type="number"
                            class="form-control form-control-sm"
                            [attr.aria-label]="col.label + ' ' + (rowIdx + 1)"
                            [attr.data-pl-field]="name() + '.' + rowIdx + '.' + col.name"
                            [class.is-invalid]="!!getControlError()?.(rowGroup.get(col.name))"
                            [attr.aria-invalid]="getControlError()?.(rowGroup.get(col.name)) ? 'true' : null"
                            [formControl]="$any(rowGroup.get(col.name))"
                          />
                        } @else if (col.widget === 'select') {
                          <select
                            class="form-select form-select-sm"
                            [attr.aria-label]="col.label + ' ' + (rowIdx + 1)"
                            [attr.data-pl-field]="name() + '.' + rowIdx + '.' + col.name"
                            [class.is-invalid]="!!getControlError()?.(rowGroup.get(col.name))"
                            [attr.aria-invalid]="getControlError()?.(rowGroup.get(col.name)) ? 'true' : null"
                            [formControl]="$any(rowGroup.get(col.name))"
                          >
                            <option value="">Select…</option>
                            @for (opt of col.options || []; track opt.value) {
                              <option [value]="opt.value">{{ opt.label }}</option>
                            }
                          </select>
                        } @else {
                          <input
                            type="text"
                            class="form-control form-control-sm"
                            [attr.aria-label]="col.label + ' ' + (rowIdx + 1)"
                            [attr.data-pl-field]="name() + '.' + rowIdx + '.' + col.name"
                            [class.is-invalid]="!!getControlError()?.(rowGroup.get(col.name))"
                            [attr.aria-invalid]="getControlError()?.(rowGroup.get(col.name)) ? 'true' : null"
                            [formControl]="$any(rowGroup.get(col.name))"
                          />
                        }
                        @if (getControlError()?.(rowGroup.get(col.name)); as cellErr) {
                          <div class="invalid-feedback d-block" role="alert">{{ cellErr }}</div>
                        }
                      </td>
                    }
                    <td class="text-end">
                      <button
                        type="button"
                        class="btn btn-outline-danger btn-sm"
                        aria-label="Remove row"
                        (click)="onRemoveRow()?.(rowIdx)"
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                }
                @if (subTableArray()!.length === 0) {
                  <tr>
                    <td
                      [attr.colspan]="(subTableColumns()?.length || 0) + 1"
                      class="text-center text-body-secondary py-3 small"
                    >
                      No lines added yet.
                    </td>
                  </tr>
                }
              </tbody>
            </table>
            <div class="p-2 bg-body-tertiary border-top">
              <button type="button" class="btn btn-outline-primary btn-sm" data-pl-subtable-add="true" (click)="onAddRow()?.()">
                + Add line
              </button>
            </div>
          </div>
        } @else if (widget() === 'number') {
          <input
            type="number"
            class="form-control"
            [class.is-invalid]="!!error()"
            [attr.aria-invalid]="error() ? 'true' : null"
            [attr.aria-describedby]="error() ? ('err-' + name()) : null"
            [id]="'field-' + name()"
            [placeholder]="placeholder() || ''"
            [readOnly]="readOnly()"
            [attr.autocomplete]="autocomplete() || null"
            [formControl]="$any(control())"
          />
        } @else {
          <input
            [type]="inputType()"
            class="form-control"
            [class.is-invalid]="!!error()"
            [attr.aria-invalid]="error() ? 'true' : null"
            [attr.aria-describedby]="error() ? ('err-' + name()) : null"
            [id]="'field-' + name()"
            [placeholder]="placeholder() || ''"
            [readOnly]="readOnly()"
            [attr.autocomplete]="autocomplete() || null"
            [formControl]="$any(control())"
          />
        }

        @if (help() && !error()) {
          <div [id]="'help-' + name()" class="form-text">{{ help() }}</div>
        }
        @if (error() && widget() !== 'currency') {
          <div [id]="'err-' + name()" class="invalid-feedback d-block" role="alert">{{ error() }}</div>
        }
      }
    </div>
  `,
})
export class BsFieldComponent {
  readonly name = input.required<string>();
  readonly label = input.required<string>();
  readonly placeholder = input<string | undefined>(undefined);
  readonly help = input<string | undefined>(undefined);
  readonly widget = input<FieldWidget>('text');
  readonly customHook = input<string | undefined>(undefined);
  readonly control = input.required<AbstractControl>();
  readonly currencyControl = input<AbstractControl | undefined>(undefined);
  readonly currencyOptions = input<string[] | undefined>(undefined);
  readonly options = input<SelectOption[] | undefined>(undefined);
  readonly error = input<string | undefined>(undefined);
  readonly readOnly = input(false);
  readonly required = input(false);
  readonly autocomplete = input<string | undefined>(undefined);
  readonly lookupSearch = input<LookupSearchFn | undefined>(undefined);
  readonly lookupInitialLabel = input<string | undefined>(undefined);
  readonly subTableArray = input<FormArray<FormGroup> | undefined>(undefined);
  readonly subTableColumns = input<SubTableColumnView[] | undefined>(undefined);
  readonly getControlError = input<((ctrl: AbstractControl | null | undefined) => string | undefined) | undefined>(undefined);
  readonly onAddRow = input<(() => void) | undefined>(undefined);
  readonly onRemoveRow = input<((index: number) => void) | undefined>(undefined);

  protected readonly lookupQuery = signal('');
  protected readonly lookupOptions = signal<SelectOption[]>([]);
  protected readonly lookupOpen = signal(false);

  protected readonly inputType = computed(() => {
    switch (this.widget()) {
      case 'password':
        return 'password';
      case 'number':
        return 'number';
      case 'date':
        return 'date';
      case 'datetime':
        return 'datetime-local';
      default:
        return this.name().toLowerCase().includes('email') ? 'email' : 'text';
    }
  });

  protected async onLookupFocus(): Promise<void> {
    this.lookupOpen.set(true);
    await this.runLookup(this.lookupQuery());
  }

  protected async onLookupInput(event: Event): Promise<void> {
    const q = (event.target as HTMLInputElement).value;
    this.lookupQuery.set(q);
    this.control().setValue('');
    this.control().markAsDirty();
    this.lookupOpen.set(true);
    await this.runLookup(q);
  }

  protected selectLookupOption(opt: SelectOption): void {
    this.control().setValue(opt.value);
    this.control().markAsDirty();
    this.control().markAsTouched();
    this.lookupQuery.set(opt.label);
    this.lookupOpen.set(false);
  }

  protected onLookupBlur(): void {
    this.control().markAsTouched();
    setTimeout(() => this.lookupOpen.set(false), 120);
  }

  private async runLookup(query: string): Promise<void> {
    const fn = this.lookupSearch();
    if (!fn) {
      return;
    }
    const items = await fn(query);
    this.lookupOptions.set(items);
  }
}
