import { useEffect, useRef, useState, type ChangeEvent, type MouseEvent } from 'react';
import { applyExclusiveCheckboxToggle } from '../form-engine.js';
import type {
  CardsWidgetProps,
  DetailWidgetProps,
  FieldWidgetProps,
  FlowBarWidgetProps,
  ListWidgetProps,
  SelectOption,
  TableRowView,
  TableWidgetProps,
} from '../widget-kit.js';
import { bsButtonClass, bsTone } from './tone.js';

/**
 * Ensures both real user edits and programmatic DOM mutations (`el.value = ...; dispatchEvent(new Event('input'))`)
 * propagate cleanly into React state despite React's internal `_valueTracker`.
 */
function useNativeValueSync<
  T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
>(
  currentValue: string,
  onEmit: (next: string) => void,
) {
  const ref = useRef<T | null>(null);
  const lastValueRef = useRef(currentValue);
  const onEmitRef = useRef(onEmit);
  lastValueRef.current = currentValue;
  onEmitRef.current = onEmit;

  useEffect(() => {
    const el = ref.current;
    if (!el) {
      return;
    }
    const handleNative = () => {
      const next = el.value;
      if (next !== lastValueRef.current) {
        lastValueRef.current = next;
        onEmitRef.current(next);
      }
    };
    el.addEventListener('input', handleNative);
    el.addEventListener('change', handleNative);
    return () => {
      el.removeEventListener('input', handleNative);
      el.removeEventListener('change', handleNative);
    };
  }, []);

  const handleChange = (event: ChangeEvent<T>) => {
    const next = event.target.value;
    if (next !== lastValueRef.current) {
      lastValueRef.current = next;
      onEmitRef.current(next);
    }
  };

  return { ref, handleChange };
}

export function BsFlowBar({
  flows,
  disabled,
  loadingFlowId,
  onTrigger,
}: FlowBarWidgetProps) {
  if (flows.length === 0) {
    return null;
  }

  return (
    <div
      className="card border-0 shadow-sm"
      data-pl-flow-bar="true"
      role="toolbar"
      aria-label="Available actions"
    >
      <div className="card-body d-flex flex-wrap align-items-center gap-2 py-2 px-3">
        <span className="small text-body-secondary fw-semibold me-1 pl-flow-bar-caption">
          Actions
        </span>
        {flows.map((flow) => {
          const isBlocked = Boolean(flow.blockedReason);
          const isLoading = loadingFlowId === flow.operationId;
          const cls = isBlocked
            ? `${bsButtonClass('neutral', 'outline')} btn-sm`
            : `${bsButtonClass(flow.tone, 'solid')} btn-sm`;
          return (
            <button
              key={flow.operationId}
              type="button"
              className={cls}
              disabled={disabled || isBlocked || isLoading}
              title={flow.blockedReason || undefined}
              data-pl-operation={flow.operationId}
              data-pl-tone={flow.tone}
              data-pl-blocked-reason={flow.blockedReason || undefined}
              onClick={() => {
                if (!isBlocked) {
                  onTrigger(flow);
                }
              }}
            >
              {isLoading && (
                <span
                  className="spinner-border spinner-border-sm me-2"
                  role="status"
                  aria-hidden="true"
                />
              )}
              <span>{flow.label}</span>
              {flow.shortcut && <kbd className="ms-2 pl-jq-kbd">{flow.shortcut}</kbd>}
              {flow.blockedReason && (
                <span className="ms-2 small fw-normal">· {flow.blockedReason}</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function BsList({
  title,
  subtitle,
  columns,
  rows,
  loading,
  error,
  selectable,
  onSelect,
  onRowAction,
}: ListWidgetProps) {
  const badgeColumns = columns.filter((c) => c.widget === 'badge');
  const nonBadgeColumns = columns.filter((c) => c.widget !== 'badge');
  const secondaryTextColumns = nonBadgeColumns.slice(1);

  const primaryCellDisplay = (row: TableRowView): string => {
    const first = nonBadgeColumns[0] ?? columns[0];
    return first ? (row.cells[first.key]?.display ?? row.id ?? '—') : (row.id ?? '—');
  };

  const handleActionClick = (
    event: MouseEvent<HTMLButtonElement>,
    row: TableRowView,
    actionKey: string,
  ) => {
    event.stopPropagation();
    onRowAction?.(row, actionKey);
  };

  return (
    <div className="card border-0 shadow-sm" data-pl-list="true">
      {(title || subtitle) && (
        <div className="card-header bg-body border-bottom py-3">
          {title && <h2 className="h6 fw-semibold mb-0">{title}</h2>}
          {subtitle && <div className="small text-body-secondary mt-1">{subtitle}</div>}
        </div>
      )}
      {error && (
        <div className="alert alert-danger m-3" role="alert">
          {error}
        </div>
      )}
      <div className="list-group list-group-flush p-2 d-flex flex-column gap-1">
        {loading ? (
          <div className="list-group-item py-4 text-center text-body-secondary border-0">
            <span className="spinner-border spinner-border-sm me-2" role="status" />
            Loading…
          </div>
        ) : rows.length === 0 ? (
          <div className="list-group-item py-4 text-center text-body-secondary small border-0">
            No items available.
          </div>
        ) : (
          rows.map((row, idx) => (
            <div
              key={row.id ?? idx}
              className={`list-group-item py-2 px-3 border-0 rounded-3${selectable ? ' list-group-item-action' : ''}${row.selected ? ' pl-jq-selected-item' : ''}`}
              style={{ cursor: selectable ? 'pointer' : 'default' }}
              data-pl-list-id={row.id || undefined}
              data-pl-selected={row.selected ? 'true' : undefined}
              onClick={() => {
                if (selectable) {
                  onSelect(row);
                }
              }}
            >
              <div className="d-flex align-items-center justify-content-between gap-2">
                <span className="fw-semibold text-break">{primaryCellDisplay(row)}</span>
                <div className="d-flex flex-wrap gap-1 flex-shrink-0">
                  {badgeColumns.map((col) => {
                    const cell = row.cells[col.key];
                    if (!cell?.display || cell.display === '—') {
                      return null;
                    }
                    const tone = cell.tone ?? 'neutral';
                    return (
                      <span
                        key={col.key}
                        className={`badge rounded-pill text-bg-${bsTone(tone)}`}
                        data-pl-field={col.key}
                        data-pl-tone={tone}
                      >
                        {cell.display}
                      </span>
                    );
                  })}
                </div>
              </div>
              {secondaryTextColumns.map((col) => {
                const cell = row.cells[col.key];
                if (!cell?.display || cell.display === '—') {
                  return null;
                }
                return (
                  <div
                    key={col.key}
                    className="small text-body-secondary mt-1"
                    data-pl-field={col.key}
                  >
                    {cell.display}
                  </div>
                );
              })}
              {row.actions && row.actions.length > 0 && (
                <div className="d-flex flex-wrap gap-1 mt-2">
                  {row.actions.map((act) => (
                    <button
                      key={act.key}
                      type="button"
                      className={`${bsButtonClass(act.tone, 'outline')} btn-sm py-0 px-2`}
                      data-pl-row-action={act.key}
                      onClick={(e) => handleActionClick(e, row, act.key)}
                    >
                      {act.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function BsTable({
  title,
  columns,
  rows,
  totalElements,
  page,
  size,
  sortField,
  sortDirection,
  quickFilters,
  loading,
  error,
  clickable,
  onSortChange,
  onPageChange,
  onQuickFilterChange,
  onRowClick,
  onRowAction,
}: TableWidgetProps) {
  const hasRowActions = rows.some((r) => (r.actions?.length ?? 0) > 0);
  const totalPages = totalElements === 0 ? 1 : Math.ceil(totalElements / Math.max(1, size));

  return (
    <div className="card border-0 shadow-sm">
      <div className="card-body">
        <div className="d-flex flex-wrap align-items-center justify-content-between gap-3 mb-3">
          <div>
            {title && <h2 className="h5 fw-semibold mb-0">{title}</h2>}
            <div className="small text-body-secondary">{totalElements} record(s)</div>
          </div>
          {quickFilters.length > 0 && (
            <div className="d-flex flex-wrap gap-2">
              {quickFilters.map((qf) => (
                <QuickFilterSelect
                  key={qf.field}
                  field={qf.field}
                  label={qf.label}
                  options={qf.options}
                  value={qf.value}
                  onChange={onQuickFilterChange}
                />
              ))}
            </div>
          )}
        </div>

        {error && (
          <div className="alert alert-danger mb-3" role="alert">
            {error}
          </div>
        )}

        <div className="table-responsive">
          <table
            className={`table table-hover align-middle mb-0${clickable ? ' pl-bs-table-clickable' : ''}`}
          >
            <thead className="table-light">
              <tr>
                {columns.map((col) => (
                  <th key={col.key} scope="col" className="text-nowrap">
                    {col.sortable ? (
                      <button
                        type="button"
                        className="btn btn-link btn-sm p-0 text-decoration-none text-dark fw-semibold"
                        onClick={() => onSortChange(col.key)}
                      >
                        {col.label}
                        {sortField === col.key && (
                          <span className="ms-1">
                            {sortDirection === 'DESC' ? '▼' : '▲'}
                          </span>
                        )}
                      </button>
                    ) : (
                      <span className="fw-semibold">{col.label}</span>
                    )}
                  </th>
                ))}
                {hasRowActions && <th scope="col" className="text-end" />}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td
                    colSpan={columns.length + (hasRowActions ? 1 : 0)}
                    className="text-center py-4 text-body-secondary"
                  >
                    <span className="spinner-border spinner-border-sm me-2" role="status" />
                    Loading…
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={columns.length + (hasRowActions ? 1 : 0)}
                    className="text-center py-4 text-body-secondary"
                  >
                    No records found.
                  </td>
                </tr>
              ) : (
                rows.map((row, idx) => (
                  <tr
                    key={row.id ?? idx}
                    className={row.selected ? 'table-active' : undefined}
                    data-pl-row-id={row.id || undefined}
                    data-pl-selected={row.selected ? 'true' : undefined}
                    onClick={() => {
                      if (clickable) {
                        onRowClick(row);
                      }
                    }}
                  >
                    {columns.map((col) => {
                      const cell = row.cells[col.key];
                      const tone = cell?.tone ?? 'neutral';
                      return (
                        <td
                          key={col.key}
                          data-pl-field={col.key}
                          data-pl-widget={cell?.widget || undefined}
                        >
                          {cell?.widget === 'badge' ? (
                            <span
                              className={`badge rounded-pill text-bg-${bsTone(tone)}`}
                              data-pl-field={col.key}
                              data-pl-tone={tone}
                            >
                              {cell.display}
                            </span>
                          ) : (
                            cell?.display ?? '—'
                          )}
                        </td>
                      );
                    })}
                    {hasRowActions && (
                      <td className="text-end text-nowrap">
                        {(row.actions ?? []).map((act) => (
                          <button
                            key={act.key}
                            type="button"
                            className="btn btn-outline-secondary btn-sm ms-1"
                            data-pl-row-action={act.key}
                            onClick={(e) => {
                              e.stopPropagation();
                              onRowAction?.(row, act.key);
                            }}
                          >
                            {act.label}
                          </button>
                        ))}
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <nav
            className="d-flex justify-content-between align-items-center mt-3"
            aria-label="Pagination"
          >
            <span className="small text-body-secondary">
              Page {page + 1} of {totalPages}
            </span>
            <div className="btn-group btn-group-sm">
              <button
                type="button"
                className="btn btn-outline-secondary"
                disabled={page <= 0}
                onClick={() => onPageChange(page - 1)}
              >
                Previous
              </button>
              <button
                type="button"
                className="btn btn-outline-secondary"
                disabled={page + 1 >= totalPages}
                onClick={() => onPageChange(page + 1)}
              >
                Next
              </button>
            </div>
          </nav>
        )}
      </div>
    </div>
  );
}

function QuickFilterSelect({
  field,
  label,
  options,
  value,
  onChange,
}: {
  field: string;
  label: string;
  options: SelectOption[];
  value: string;
  onChange: (field: string, value: string) => void;
}) {
  const sync = useNativeValueSync<HTMLSelectElement>(value, (next) => onChange(field, next));
  return (
    <select
      ref={sync.ref}
      className="form-select form-select-sm"
      style={{ width: 'auto', minWidth: '11rem' }}
      aria-label={label}
      data-pl-quick-filter={field}
      value={value}
      onChange={sync.handleChange}
    >
      <option value="">All {label}</option>
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}

export function BsDetail({ sections, loading, error }: DetailWidgetProps) {
  return (
    <div className="d-flex flex-column gap-3">
      {error && (
        <div className="alert alert-danger mb-3" role="alert">
          {error}
        </div>
      )}
      {loading ? (
        <div className="card border-0 shadow-sm">
          <div className="card-body py-4 text-center text-body-secondary">
            <span className="spinner-border spinner-border-sm me-2" role="status" />
            Loading details…
          </div>
        </div>
      ) : (
        sections.map((sec, sIdx) => {
          const clamped = Math.max(1, Math.min(4, sec.columns));
          return (
            <section key={sec.title ?? sIdx} className="card border-0 shadow-sm">
              <div className="card-body">
                {sec.title && (
                  <h2 className="h6 text-uppercase text-body-secondary fw-semibold mb-3">
                    {sec.title}
                  </h2>
                )}
                <div className={`row row-cols-1 row-cols-md-${clamped} g-3`}>
                  {sec.fields.map((field) => (
                    <div
                      key={field.key}
                      className="col"
                      data-pl-field={field.key}
                      data-pl-widget={field.widget}
                    >
                      <div className="small text-body-secondary mb-1">{field.label}</div>
                      {field.widget === 'badge' ? (
                        <span
                          className={`badge rounded-pill text-bg-${bsTone(field.tone ?? 'neutral')}`}
                          data-pl-field={field.key}
                          data-pl-tone={field.tone ?? 'neutral'}
                        >
                          {field.display}
                        </span>
                      ) : field.widget === 'sub-table' && field.subRows ? (
                        <div className="table-responsive border rounded-2 mt-1">
                          <table className="table table-sm mb-0">
                            <thead className="table-light">
                              <tr>
                                {(field.subColumns ?? []).map((sc) => (
                                  <th key={sc}>{sc}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {field.subRows.map((sr, rIdx) => (
                                <tr key={rIdx}>
                                  {(field.subColumns ?? []).map((sc) => (
                                    <td key={sc}>{String(sr[sc] ?? '—')}</td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="fw-medium">{field.display}</div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}

function SubTableCellInput({
  dataPlField,
  rowIdx,
  colName,
  label,
  widget,
  options,
  value,
  error,
  onChange,
  onBlur,
}: {
  dataPlField: string;
  rowIdx: number;
  colName: string;
  label: string;
  widget: FieldWidgetProps['widget'];
  options?: SelectOption[];
  value: unknown;
  error?: string;
  onChange: (rowIdx: number, colName: string, next: unknown) => void;
  onBlur: (rowIdx: number, colName: string) => void;
}) {
  const stringVal = value === undefined || value === null ? '' : String(value);
  const inputSync = useNativeValueSync<HTMLInputElement>(stringVal, (next) =>
    onChange(rowIdx, colName, next),
  );
  const selectSync = useNativeValueSync<HTMLSelectElement>(stringVal, (next) =>
    onChange(rowIdx, colName, next),
  );
  const fieldKey = `${label} ${rowIdx + 1}`;

  if (widget === 'select') {
    return (
      <>
        <select
          ref={selectSync.ref}
          className={`form-select form-select-sm${error ? ' is-invalid' : ''}`}
          aria-label={fieldKey}
          data-pl-field={dataPlField}
          aria-invalid={error ? 'true' : undefined}
          value={stringVal}
          onChange={selectSync.handleChange}
          onBlur={() => onBlur(rowIdx, colName)}
        >
          <option value="">Select…</option>
          {(options ?? []).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        {error && (
          <div className="invalid-feedback d-block" role="alert">
            {error}
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <input
        ref={inputSync.ref}
        type={widget === 'number' ? 'number' : 'text'}
        className={`form-control form-control-sm${error ? ' is-invalid' : ''}`}
        aria-label={fieldKey}
        data-pl-field={dataPlField}
        aria-invalid={error ? 'true' : undefined}
        value={stringVal}
        onChange={inputSync.handleChange}
        onBlur={() => onBlur(rowIdx, colName)}
      />
      {error && (
        <div className="invalid-feedback d-block" role="alert">
          {error}
        </div>
      )}
    </>
  );
}

export function BsField(props: FieldWidgetProps) {
  const {
    name,
    label,
    placeholder,
    help,
    widget,
    customHook,
    value,
    onChange,
    onBlur,
    currencyValue,
    onCurrencyChange,
    currencyOptions,
    options,
    exclusiveOption,
    error,
    readOnly,
    required,
    autocomplete,
    lookupSearch,
    lookupInitialLabel,
    subTableRows,
    subTableColumns,
    subTableErrors,
    onSubTableCellChange,
    onSubTableCellBlur,
    onAddRow,
    onRemoveRow,
  } = props;

  const strValue = value === undefined || value === null ? '' : String(value);
  const inputSync = useNativeValueSync<HTMLInputElement>(strValue, onChange);
  const textareaSync = useNativeValueSync<HTMLTextAreaElement>(strValue, onChange);
  const selectSync = useNativeValueSync<HTMLSelectElement>(strValue, onChange);
  const currencySync = useNativeValueSync<HTMLSelectElement>(
    currencyValue ?? 'EUR',
    (next) => onCurrencyChange?.(next),
  );

  // Lookup state
  const [lookupQuery, setLookupQuery] = useState(lookupInitialLabel ?? '');
  const [lookupOptions, setLookupOptions] = useState<SelectOption[]>([]);
  const [lookupOpen, setLookupOpen] = useState(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lookupSearchRef = useRef(lookupSearch);
  lookupSearchRef.current = lookupSearch;

  useEffect(() => {
    if (lookupInitialLabel && !lookupQuery) {
      setLookupQuery(lookupInitialLabel);
    }
  }, [lookupInitialLabel, lookupQuery]);

  useEffect(() => {
    return () => {
      if (blurTimerRef.current) {
        clearTimeout(blurTimerRef.current);
      }
    };
  }, []);

  const runLookup = async (query: string) => {
    const fn = lookupSearchRef.current;
    if (!fn) {
      return;
    }
    const items = await fn(query);
    setLookupOptions(items);
  };

  const lookupSync = useNativeValueSync<HTMLInputElement>(lookupQuery, (q) => {
    setLookupQuery(q);
    onChange('');
    setLookupOpen(true);
    void runLookup(q);
  });

  const inputType = (() => {
    switch (widget) {
      case 'password':
        return 'password';
      case 'number':
        return 'number';
      case 'date':
        return 'date';
      case 'datetime':
        return 'datetime-local';
      default:
        return name.toLowerCase().includes('email') ? 'email' : 'text';
    }
  })();

  const fieldId = `field-${name}`;
  const errId = `err-${name}`;

  if (widget === 'toggle') {
    return (
      <div
        className="mb-3 position-relative"
        data-pl-field={name}
        data-pl-widget={widget}
        data-pl-hook={customHook || undefined}
      >
        <div className="form-check form-switch">
          <input
            type="checkbox"
            className={`form-check-input${error ? ' is-invalid' : ''}`}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? errId : undefined}
            id={fieldId}
            checked={Boolean(value)}
            onChange={(e) => onChange(e.target.checked)}
            onBlur={onBlur}
          />
          <label className="form-check-label fw-medium" htmlFor={fieldId}>
            {label}
          </label>
          {error && (
            <div id={errId} className="invalid-feedback d-block" role="alert">
              {error}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="mb-3 position-relative"
      data-pl-field={name}
      data-pl-widget={widget}
      data-pl-hook={customHook || undefined}
    >
      <label className="form-label fw-medium" htmlFor={fieldId}>
        {label}
        {required && <span className="text-danger ms-1">*</span>}
      </label>

      {widget === 'textarea' || widget === 'markdown' ? (
        <textarea
          ref={textareaSync.ref}
          className={`form-control${error ? ' is-invalid' : ''}`}
          rows={4}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? errId : undefined}
          id={fieldId}
          placeholder={placeholder || ''}
          readOnly={readOnly}
          value={strValue}
          onChange={textareaSync.handleChange}
          onBlur={onBlur}
        />
      ) : widget === 'select' ? (
        <select
          ref={selectSync.ref}
          className={`form-select${error ? ' is-invalid' : ''}`}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? errId : undefined}
          id={fieldId}
          value={strValue}
          onChange={selectSync.handleChange}
          onBlur={onBlur}
        >
          <option value="">Select…</option>
          {(options ?? []).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      ) : widget === 'radio' || widget === 'radio-cards' ? (
        <div className="d-flex flex-wrap gap-3">
          {(options ?? []).map((opt) => (
            <div
              key={opt.value}
              className={
                widget === 'radio-cards'
                  ? `card p-3 ${strValue === opt.value ? 'border-primary shadow-sm' : ''}`
                  : 'form-check'
              }
            >
              <div className={widget === 'radio-cards' ? 'form-check mb-0' : undefined}>
                <input
                  type="radio"
                  className="form-check-input"
                  aria-invalid={error ? 'true' : undefined}
                  id={`${fieldId}-${opt.value}`}
                  name={name}
                  value={opt.value}
                  checked={strValue === opt.value}
                  onChange={() => onChange(opt.value)}
                  onBlur={onBlur}
                />
                <label className="form-check-label fw-medium" htmlFor={`${fieldId}-${opt.value}`}>
                  {opt.label}
                  {opt.description && (
                    <span className="d-block small text-body-secondary fw-normal">
                      {opt.description}
                    </span>
                  )}
                </label>
              </div>
            </div>
          ))}
        </div>
      ) : widget === 'checkbox-cards' ? (
        <div className="d-flex flex-wrap gap-3">
          {(options ?? []).map((opt) => {
            const currentArray = Array.isArray(value) ? value.map(String) : [];
            const isChecked = currentArray.includes(opt.value);
            return (
              <div
                key={opt.value}
                className={`card p-3 ${isChecked ? 'border-primary shadow-sm' : ''}`}
              >
                <div className="form-check mb-0">
                  <input
                    type="checkbox"
                    className="form-check-input"
                    aria-invalid={error ? 'true' : undefined}
                    id={`${fieldId}-${opt.value}`}
                    value={opt.value}
                    checked={isChecked}
                    onChange={() =>
                      onChange(applyExclusiveCheckboxToggle(currentArray, opt.value, exclusiveOption))
                    }
                    onBlur={onBlur}
                  />
                  <label className="form-check-label fw-medium" htmlFor={`${fieldId}-${opt.value}`}>
                    {opt.label}
                    {opt.description && (
                      <span className="d-block small text-body-secondary fw-normal">
                        {opt.description}
                      </span>
                    )}
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      ) : widget === 'currency' && onCurrencyChange ? (
        <div className="input-group has-validation">
          <input
            ref={inputSync.ref}
            type="text"
            inputMode="decimal"
            className={`form-control${error ? ' is-invalid' : ''}`}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? errId : undefined}
            id={fieldId}
            placeholder={placeholder || '0.00'}
            readOnly={readOnly}
            value={strValue}
            onChange={inputSync.handleChange}
            onBlur={onBlur}
          />
          <select
            ref={currencySync.ref}
            className="form-select"
            style={{ maxWidth: '6.5rem' }}
            aria-label="Currency"
            value={currencyValue ?? 'EUR'}
            onChange={currencySync.handleChange}
          >
            {(currencyOptions ?? ['EUR', 'USD', 'GBP', 'CHF']).map((cur) => (
              <option key={cur} value={cur}>
                {cur}
              </option>
            ))}
          </select>
          {error && (
            <div id={errId} className="invalid-feedback" role="alert">
              {error}
            </div>
          )}
        </div>
      ) : widget === 'lookup' ? (
        <>
          <input
            ref={lookupSync.ref}
            type="text"
            className={`form-control${error ? ' is-invalid' : ''}`}
            autoComplete="off"
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? errId : undefined}
            id={fieldId}
            placeholder={placeholder || 'Search…'}
            value={lookupQuery}
            onFocus={() => {
              setLookupOpen(true);
              void runLookup(lookupQuery);
            }}
            onChange={lookupSync.handleChange}
            onBlur={() => {
              onBlur();
              blurTimerRef.current = setTimeout(() => setLookupOpen(false), 120);
            }}
          />
          {lookupOpen && lookupOptions.length > 0 && (
            <div
              className="list-group position-absolute w-100 shadow pl-bs-lookup-dropdown mt-1"
              role="listbox"
            >
              {lookupOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={strValue === opt.value}
                  className="list-group-item list-group-item-action"
                  data-pl-option-value={opt.value}
                  onMouseDown={() => {
                    onChange(opt.value);
                    onBlur();
                    setLookupQuery(opt.label);
                    setLookupOpen(false);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
        </>
      ) : widget === 'sub-table' && subTableRows && subTableColumns ? (
        <div className="border rounded-3 overflow-hidden">
          <table className="table table-sm align-middle mb-0">
            <thead className="table-light">
              <tr>
                {subTableColumns.map((col) => (
                  <th key={col.name} scope="col">
                    {col.label}
                  </th>
                ))}
                <th scope="col" style={{ width: '3rem' }}>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {subTableRows.map((rowObj, rowIdx) => (
                <tr key={rowIdx}>
                  {subTableColumns.map((col) => (
                    <td key={col.name}>
                      <SubTableCellInput
                        dataPlField={`${name}.${rowIdx}.${col.name}`}
                        rowIdx={rowIdx}
                        colName={col.name}
                        label={col.label}
                        widget={col.widget}
                        options={col.options}
                        value={rowObj[col.name]}
                        error={subTableErrors?.[rowIdx]?.[col.name]}
                        onChange={(rIdx, cName, next) =>
                          onSubTableCellChange?.(rIdx, cName, next)
                        }
                        onBlur={(rIdx, cName) => onSubTableCellBlur?.(rIdx, cName)}
                      />
                    </td>
                  ))}
                  <td className="text-end">
                    <button
                      type="button"
                      className="btn btn-outline-danger btn-sm"
                      aria-label="Remove row"
                      onClick={() => onRemoveRow?.(rowIdx)}
                    >
                      ×
                    </button>
                  </td>
                </tr>
              ))}
              {subTableRows.length === 0 && (
                <tr>
                  <td
                    colSpan={subTableColumns.length + 1}
                    className="text-center text-body-secondary py-3 small"
                  >
                    No lines added yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="p-2 bg-body-tertiary border-top">
            <button
              type="button"
              className="btn btn-outline-primary btn-sm"
              data-pl-subtable-add="true"
              onClick={onAddRow}
            >
              + Add line
            </button>
          </div>
        </div>
      ) : widget === 'number' ? (
        <input
          ref={inputSync.ref}
          type="number"
          className={`form-control${error ? ' is-invalid' : ''}`}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? errId : undefined}
          id={fieldId}
          placeholder={placeholder || ''}
          readOnly={readOnly}
          autoComplete={autocomplete || undefined}
          value={strValue}
          onChange={inputSync.handleChange}
          onBlur={onBlur}
        />
      ) : (
        <input
          ref={inputSync.ref}
          type={inputType}
          className={`form-control${error ? ' is-invalid' : ''}`}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? errId : undefined}
          id={fieldId}
          placeholder={placeholder || ''}
          readOnly={readOnly}
          autoComplete={autocomplete || undefined}
          value={strValue}
          onChange={inputSync.handleChange}
          onBlur={onBlur}
        />
      )}

      {help && !error && (
        <div id={`help-${name}`} className="form-text">
          {help}
        </div>
      )}
      {error && widget !== 'currency' && (
        <div id={errId} className="invalid-feedback d-block" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

export function BsCards({
  title,
  subtitle,
  columns,
  rows,
  quickFilters,
  searchQuery,
  loading,
  error,
  selectable,
  onSearchQueryChange,
  onQuickFilterChange,
  onSelect,
  onRowAction,
}: CardsWidgetProps) {
  return (
    <section data-pl-cards="true">
      {(title || subtitle) && (
        <header className="mb-3">
          {title && <h2 className="h5 fw-semibold mb-1">{title}</h2>}
          {subtitle && <p className="text-body-secondary small mb-0">{subtitle}</p>}
        </header>
      )}
      <div className="d-flex flex-wrap gap-2 mb-3">
        <input
          type="search"
          className="form-control form-control-sm"
          style={{ maxWidth: '18rem' }}
          placeholder="Filter items…"
          aria-label="Filter items"
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
        />
        {quickFilters.map((qf) => (
          <select
            key={qf.field}
            className="form-select form-select-sm"
            style={{ maxWidth: '14rem' }}
            aria-label={qf.label}
            value={qf.value}
            onChange={(e) => onQuickFilterChange(qf.field, e.target.value)}
          >
            <option value="">All {qf.label}</option>
            {qf.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        ))}
      </div>
      {error && (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      )}
      {loading && <div className="text-body-secondary small mb-2">Loading…</div>}
      <div className="row g-3">
        {rows.map((row, idx) => {
          const primaryCol = columns[0];
          const restCols = columns.slice(1);
          return (
            <div key={row.id ?? idx} className="col-12 col-md-6 col-xl-4">
              <div
                className={`card h-100 shadow-sm ${row.selected ? 'border-primary' : ''}`}
                role={selectable ? 'button' : undefined}
                tabIndex={selectable ? 0 : undefined}
                data-pl-card-id={row.id}
                onClick={() => {
                  if (selectable) onSelect(row);
                }}
                onKeyDown={(e) => {
                  if (selectable && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    onSelect(row);
                  }
                }}
              >
                <div className="card-body d-flex flex-column gap-2">
                  {primaryCol && (
                    <h3 className="h6 fw-bold mb-0">
                      {row.cells[primaryCol.key]?.display ?? row.id}
                    </h3>
                  )}
                  {restCols.map((col) => (
                    <div key={col.key} className="small text-body-secondary">
                      <span className="fw-medium">{col.label}: </span>
                      <span>{row.cells[col.key]?.display ?? '—'}</span>
                    </div>
                  ))}
                  {row.actions && row.actions.length > 0 && (
                    <div className="mt-auto pt-2 d-flex flex-wrap gap-2">
                      {row.actions.map((act) => (
                        <button
                          key={act.key}
                          type="button"
                          className={bsButtonClass(act.tone, 'outline')}
                          onClick={(e: MouseEvent<HTMLButtonElement>) => {
                            e.stopPropagation();
                            onRowAction?.(row, act.key);
                          }}
                        >
                          {act.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
