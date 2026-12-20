import {
  Fragment,
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  ref,
  watch,
  type PropType,
} from 'vue';
import type { FieldWidget, SortDirection } from '@portloom/client-core';
import type {
  DetailSectionView,
  FlowBarItemView,
  LookupSearchFn,
  QuickFilterView,
  SelectOption,
  SubTableColumnView,
  TableColumnView,
  TableRowView,
} from '../widget-kit.js';
import { bsButtonClass, bsTone } from './tone.js';

function readEventValue(event: Event): string {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
  return target ? target.value : '';
}

export const BsFlowBar = defineComponent({
  name: 'BsFlowBar',
  props: {
    flows: {
      type: Array as PropType<FlowBarItemView[]>,
      required: true,
    },
    disabled: {
      type: Boolean,
      default: false,
    },
    loadingFlowId: {
      type: String,
      default: undefined,
    },
    onTrigger: {
      type: Function as PropType<(flow: FlowBarItemView) => void>,
      required: true,
    },
  },
  setup(props) {
    return () => {
      if (props.flows.length === 0) {
        return null;
      }
      return h(
        'div',
        {
          class: 'card border-0 shadow-sm',
          'data-pl-flow-bar': 'true',
          role: 'toolbar',
          'aria-label': 'Available actions',
        },
        [
          h('div', { class: 'card-body d-flex flex-wrap align-items-center gap-2 py-2 px-3' }, [
            h(
              'span',
              { class: 'small text-body-secondary fw-semibold me-1 pl-flow-bar-caption' },
              'Actions',
            ),
            ...props.flows.map((flow) => {
              const isBlocked = Boolean(flow.blockedReason);
              const isLoading = props.loadingFlowId === flow.operationId;
              const cls = isBlocked
                ? `${bsButtonClass('neutral', 'outline')} btn-sm`
                : `${bsButtonClass(flow.tone, 'solid')} btn-sm`;
              return h(
                'button',
                {
                  key: flow.operationId,
                  type: 'button',
                  class: cls,
                  disabled: props.disabled || isBlocked || isLoading,
                  title: flow.blockedReason || undefined,
                  'data-pl-operation': flow.operationId,
                  'data-pl-tone': flow.tone,
                  'data-pl-blocked-reason': flow.blockedReason || undefined,
                  onClick: () => {
                    if (!isBlocked) {
                      props.onTrigger(flow);
                    }
                  },
                },
                [
                  isLoading
                    ? h('span', {
                        class: 'spinner-border spinner-border-sm me-2',
                        role: 'status',
                        'aria-hidden': 'true',
                      })
                    : null,
                  h('span', null, flow.label),
                  flow.shortcut ? h('kbd', { class: 'ms-2 pl-jq-kbd' }, flow.shortcut) : null,
                  flow.blockedReason
                    ? h('span', { class: 'ms-2 small fw-normal' }, `· ${flow.blockedReason}`)
                    : null,
                ],
              );
            }),
          ]),
        ],
      );
    };
  },
});

export const BsList = defineComponent({
  name: 'BsList',
  props: {
    title: {
      type: String,
      default: undefined,
    },
    subtitle: {
      type: String,
      default: undefined,
    },
    columns: {
      type: Array as PropType<TableColumnView[]>,
      required: true,
    },
    rows: {
      type: Array as PropType<TableRowView[]>,
      required: true,
    },
    loading: {
      type: Boolean,
      default: false,
    },
    error: {
      type: String,
      default: undefined,
    },
    selectable: {
      type: Boolean,
      default: false,
    },
    onSelect: {
      type: Function as PropType<(row: TableRowView) => void>,
      required: true,
    },
    onRowAction: {
      type: Function as PropType<(row: TableRowView, actionKey: string) => void>,
      default: undefined,
    },
  },
  setup(props) {
    const badgeColumns = computed(() => props.columns.filter((c) => c.widget === 'badge'));
    const nonBadgeColumns = computed(() => props.columns.filter((c) => c.widget !== 'badge'));
    const secondaryTextColumns = computed(() => nonBadgeColumns.value.slice(1));

    const primaryCellDisplay = (row: TableRowView): string => {
      const first = nonBadgeColumns.value[0] ?? props.columns[0];
      return first ? (row.cells[first.key]?.display ?? row.id ?? '—') : (row.id ?? '—');
    };

    const handleActionClick = (event: MouseEvent, row: TableRowView, actionKey: string) => {
      event.stopPropagation();
      props.onRowAction?.(row, actionKey);
    };

    return () =>
      h('div', { class: 'card border-0 shadow-sm', 'data-pl-list': 'true' }, [
        props.title || props.subtitle
          ? h('div', { class: 'card-header bg-body border-bottom py-3' }, [
              props.title ? h('h2', { class: 'h6 fw-semibold mb-0' }, props.title) : null,
              props.subtitle
                ? h('div', { class: 'small text-body-secondary mt-1' }, props.subtitle)
                : null,
            ])
          : null,
        props.error
          ? h('div', { class: 'alert alert-danger m-3', role: 'alert' }, props.error)
          : null,
        h(
          'div',
          { class: 'list-group list-group-flush p-2 d-flex flex-column gap-1' },
          props.loading
            ? [
                h('div', { class: 'list-group-item py-4 text-center text-body-secondary border-0' }, [
                  h('span', { class: 'spinner-border spinner-border-sm me-2', role: 'status' }),
                  'Loading…',
                ]),
              ]
            : props.rows.length === 0
              ? [
                  h(
                    'div',
                    { class: 'list-group-item py-4 text-center text-body-secondary small border-0' },
                    'No items available.',
                  ),
                ]
              : props.rows.map((row, idx) =>
                  h(
                    'div',
                    {
                      key: row.id ?? idx,
                      class: `list-group-item py-2 px-3 border-0 rounded-3${props.selectable ? ' list-group-item-action' : ''}${row.selected ? ' pl-jq-selected-item' : ''}`,
                      style: { cursor: props.selectable ? 'pointer' : 'default' },
                      'data-pl-list-id': row.id || undefined,
                      'data-pl-selected': row.selected ? 'true' : undefined,
                      onClick: () => {
                        if (props.selectable) {
                          props.onSelect(row);
                        }
                      },
                    },
                    [
                      h('div', { class: 'd-flex align-items-center justify-content-between gap-2' }, [
                        h('span', { class: 'fw-semibold text-break' }, primaryCellDisplay(row)),
                        h(
                          'div',
                          { class: 'd-flex flex-wrap gap-1 flex-shrink-0' },
                          badgeColumns.value.map((col) => {
                            const cell = row.cells[col.key];
                            if (!cell?.display || cell.display === '—') {
                              return null;
                            }
                            const tone = cell.tone ?? 'neutral';
                            return h(
                              'span',
                              {
                                key: col.key,
                                class: `badge rounded-pill text-bg-${bsTone(tone)}`,
                                'data-pl-field': col.key,
                                'data-pl-tone': tone,
                              },
                              cell.display,
                            );
                          }),
                        ),
                      ]),
                      ...secondaryTextColumns.value.map((col) => {
                        const cell = row.cells[col.key];
                        if (!cell?.display || cell.display === '—') {
                          return null;
                        }
                        return h(
                          'div',
                          {
                            key: col.key,
                            class: 'small text-body-secondary mt-1',
                            'data-pl-field': col.key,
                          },
                          cell.display,
                        );
                      }),
                      row.actions && row.actions.length > 0
                        ? h(
                            'div',
                            { class: 'd-flex flex-wrap gap-1 mt-2' },
                            row.actions.map((act) =>
                              h(
                                'button',
                                {
                                  key: act.key,
                                  type: 'button',
                                  class: `${bsButtonClass(act.tone, 'outline')} btn-sm py-0 px-2`,
                                  'data-pl-row-action': act.key,
                                  onClick: (e: MouseEvent) => handleActionClick(e, row, act.key),
                                },
                                act.label,
                              ),
                            ),
                          )
                        : null,
                    ],
                  ),
                ),
        ),
      ]);
  },
});

const QuickFilterSelect = defineComponent({
  name: 'QuickFilterSelect',
  props: {
    field: {
      type: String,
      required: true,
    },
    label: {
      type: String,
      required: true,
    },
    options: {
      type: Array as PropType<SelectOption[]>,
      required: true,
    },
    value: {
      type: String,
      required: true,
    },
    onChange: {
      type: Function as PropType<(field: string, value: string) => void>,
      required: true,
    },
  },
  setup(props) {
    const emitIfChanged = (event: Event) => {
      const next = readEventValue(event);
      if (next !== props.value) {
        props.onChange(props.field, next);
      }
    };

    return () =>
      h(
        'select',
        {
          class: 'form-select form-select-sm',
          style: { width: 'auto', minWidth: '11rem' },
          'aria-label': props.label,
          'data-pl-quick-filter': props.field,
          value: props.value,
          onChange: emitIfChanged,
          onInput: emitIfChanged,
        },
        [
          h('option', { value: '' }, `All ${props.label}`),
          ...props.options.map((opt) =>
            h('option', { key: opt.value, value: opt.value }, opt.label),
          ),
        ],
      );
  },
});

export const BsTable = defineComponent({
  name: 'BsTable',
  props: {
    title: {
      type: String,
      default: undefined,
    },
    columns: {
      type: Array as PropType<TableColumnView[]>,
      required: true,
    },
    rows: {
      type: Array as PropType<TableRowView[]>,
      required: true,
    },
    totalElements: {
      type: Number,
      required: true,
    },
    page: {
      type: Number,
      required: true,
    },
    size: {
      type: Number,
      required: true,
    },
    sortField: {
      type: String,
      default: undefined,
    },
    sortDirection: {
      type: String as PropType<SortDirection>,
      default: undefined,
    },
    quickFilters: {
      type: Array as PropType<QuickFilterView[]>,
      required: true,
    },
    loading: {
      type: Boolean,
      default: false,
    },
    error: {
      type: String,
      default: undefined,
    },
    clickable: {
      type: Boolean,
      default: false,
    },
    onSortChange: {
      type: Function as PropType<(field: string) => void>,
      required: true,
    },
    onPageChange: {
      type: Function as PropType<(page: number) => void>,
      required: true,
    },
    onQuickFilterChange: {
      type: Function as PropType<(field: string, value: string) => void>,
      required: true,
    },
    onRowClick: {
      type: Function as PropType<(row: TableRowView) => void>,
      required: true,
    },
    onRowAction: {
      type: Function as PropType<(row: TableRowView, actionKey: string) => void>,
      default: undefined,
    },
  },
  setup(props) {
    const hasRowActions = computed(() =>
      props.rows.some((r) => (r.actions?.length ?? 0) > 0),
    );
    const totalPages = computed(() =>
      props.totalElements === 0
        ? 1
        : Math.ceil(props.totalElements / Math.max(1, props.size)),
    );

    return () =>
      h('div', { class: 'card border-0 shadow-sm' }, [
        h('div', { class: 'card-body' }, [
          h(
            'div',
            { class: 'd-flex flex-wrap align-items-center justify-content-between gap-3 mb-3' },
            [
              h('div', null, [
                props.title ? h('h2', { class: 'h5 fw-semibold mb-0' }, props.title) : null,
                h(
                  'div',
                  { class: 'small text-body-secondary' },
                  `${props.totalElements} record(s)`,
                ),
              ]),
              props.quickFilters.length > 0
                ? h(
                    'div',
                    { class: 'd-flex flex-wrap gap-2' },
                    props.quickFilters.map((qf) =>
                      h(QuickFilterSelect, {
                        key: qf.field,
                        field: qf.field,
                        label: qf.label,
                        options: qf.options,
                        value: qf.value,
                        onChange: props.onQuickFilterChange,
                      }),
                    ),
                  )
                : null,
            ],
          ),

          props.error
            ? h('div', { class: 'alert alert-danger mb-3', role: 'alert' }, props.error)
            : null,

          h('div', { class: 'table-responsive' }, [
            h(
              'table',
              {
                class: `table table-hover align-middle mb-0${props.clickable ? ' pl-bs-table-clickable' : ''}`,
              },
              [
                h('thead', { class: 'table-light' }, [
                  h('tr', null, [
                    ...props.columns.map((col) =>
                      h('th', { key: col.key, scope: 'col', class: 'text-nowrap' }, [
                        col.sortable
                          ? h(
                              'button',
                              {
                                type: 'button',
                                class:
                                  'btn btn-link btn-sm p-0 text-decoration-none text-dark fw-semibold',
                                onClick: () => props.onSortChange(col.key),
                              },
                              [
                                col.label,
                                props.sortField === col.key
                                  ? h(
                                      'span',
                                      { class: 'ms-1' },
                                      props.sortDirection === 'DESC' ? '▼' : '▲',
                                    )
                                  : null,
                              ],
                            )
                          : h('span', { class: 'fw-semibold' }, col.label),
                      ]),
                    ),
                    hasRowActions.value ? h('th', { scope: 'col', class: 'text-end' }) : null,
                  ]),
                ]),
                h(
                  'tbody',
                  null,
                  props.loading
                    ? [
                        h('tr', null, [
                          h(
                            'td',
                            {
                              colspan: props.columns.length + (hasRowActions.value ? 1 : 0),
                              class: 'text-center py-4 text-body-secondary',
                            },
                            [
                              h('span', {
                                class: 'spinner-border spinner-border-sm me-2',
                                role: 'status',
                              }),
                              'Loading…',
                            ],
                          ),
                        ]),
                      ]
                    : props.rows.length === 0
                      ? [
                          h('tr', null, [
                            h(
                              'td',
                              {
                                colspan: props.columns.length + (hasRowActions.value ? 1 : 0),
                                class: 'text-center py-4 text-body-secondary',
                              },
                              'No records found.',
                            ),
                          ]),
                        ]
                      : props.rows.map((row, idx) =>
                          h(
                            'tr',
                            {
                              key: row.id ?? idx,
                              class: row.selected ? 'table-active' : undefined,
                              'data-pl-row-id': row.id || undefined,
                              'data-pl-selected': row.selected ? 'true' : undefined,
                              onClick: () => {
                                if (props.clickable) {
                                  props.onRowClick(row);
                                }
                              },
                            },
                            [
                              ...props.columns.map((col) => {
                                const cell = row.cells[col.key];
                                const tone = cell?.tone ?? 'neutral';
                                return h(
                                  'td',
                                  {
                                    key: col.key,
                                    'data-pl-field': col.key,
                                    'data-pl-widget': cell?.widget || undefined,
                                  },
                                  [
                                    cell?.widget === 'badge'
                                      ? h(
                                          'span',
                                          {
                                            class: `badge rounded-pill text-bg-${bsTone(tone)}`,
                                            'data-pl-field': col.key,
                                            'data-pl-tone': tone,
                                          },
                                          cell.display,
                                        )
                                      : (cell?.display ?? '—'),
                                  ],
                                );
                              }),
                              hasRowActions.value
                                ? h(
                                    'td',
                                    { class: 'text-end text-nowrap' },
                                    (row.actions ?? []).map((act) =>
                                      h(
                                        'button',
                                        {
                                          key: act.key,
                                          type: 'button',
                                          class: 'btn btn-outline-secondary btn-sm ms-1',
                                          'data-pl-row-action': act.key,
                                          onClick: (e: MouseEvent) => {
                                            e.stopPropagation();
                                            props.onRowAction?.(row, act.key);
                                          },
                                        },
                                        act.label,
                                      ),
                                    ),
                                  )
                                : null,
                            ],
                          ),
                        ),
                ),
              ],
            ),
          ]),

          totalPages.value > 1
            ? h(
                'nav',
                {
                  class: 'd-flex justify-content-between align-items-center mt-3',
                  'aria-label': 'Pagination',
                },
                [
                  h(
                    'span',
                    { class: 'small text-body-secondary' },
                    `Page ${props.page + 1} of ${totalPages.value}`,
                  ),
                  h('div', { class: 'btn-group btn-group-sm' }, [
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-outline-secondary',
                        disabled: props.page <= 0,
                        onClick: () => props.onPageChange(props.page - 1),
                      },
                      'Previous',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-outline-secondary',
                        disabled: props.page + 1 >= totalPages.value,
                        onClick: () => props.onPageChange(props.page + 1),
                      },
                      'Next',
                    ),
                  ]),
                ],
              )
            : null,
        ]),
      ]);
  },
});

export const BsDetail = defineComponent({
  name: 'BsDetail',
  props: {
    title: {
      type: String,
      default: undefined,
    },
    sections: {
      type: Array as PropType<DetailSectionView[]>,
      required: true,
    },
    loading: {
      type: Boolean,
      default: false,
    },
    error: {
      type: String,
      default: undefined,
    },
  },
  setup(props) {
    return () =>
      h('div', { class: 'd-flex flex-column gap-3' }, [
        props.error
          ? h('div', { class: 'alert alert-danger mb-3', role: 'alert' }, props.error)
          : null,
        ...(props.loading
          ? [
              h('div', { class: 'card border-0 shadow-sm' }, [
                h('div', { class: 'card-body py-4 text-center text-body-secondary' }, [
                  h('span', { class: 'spinner-border spinner-border-sm me-2', role: 'status' }),
                  'Loading details…',
                ]),
              ]),
            ]
          : props.sections.map((sec, sIdx) => {
              const clamped = Math.max(1, Math.min(4, sec.columns));
              return h('section', { key: sec.title ?? sIdx, class: 'card border-0 shadow-sm' }, [
                h('div', { class: 'card-body' }, [
                  sec.title
                    ? h(
                        'h2',
                        { class: 'h6 text-uppercase text-body-secondary fw-semibold mb-3' },
                        sec.title,
                      )
                    : null,
                  h(
                    'div',
                    { class: `row row-cols-1 row-cols-md-${clamped} g-3` },
                    sec.fields.map((field) =>
                      h(
                        'div',
                        {
                          key: field.key,
                          class: 'col',
                          'data-pl-field': field.key,
                          'data-pl-widget': field.widget,
                        },
                        [
                          h('div', { class: 'small text-body-secondary mb-1' }, field.label),
                          field.widget === 'badge'
                            ? h(
                                'span',
                                {
                                  class: `badge rounded-pill text-bg-${bsTone(field.tone ?? 'neutral')}`,
                                  'data-pl-field': field.key,
                                  'data-pl-tone': field.tone ?? 'neutral',
                                },
                                field.display,
                              )
                            : field.widget === 'sub-table' && field.subRows
                              ? h('div', { class: 'table-responsive border rounded-2 mt-1' }, [
                                  h('table', { class: 'table table-sm mb-0' }, [
                                    h('thead', { class: 'table-light' }, [
                                      h(
                                        'tr',
                                        null,
                                        (field.subColumns ?? []).map((sc) =>
                                          h('th', { key: sc }, sc),
                                        ),
                                      ),
                                    ]),
                                    h(
                                      'tbody',
                                      null,
                                      field.subRows.map((sr, rIdx) =>
                                        h(
                                          'tr',
                                          { key: rIdx },
                                          (field.subColumns ?? []).map((sc) =>
                                            h('td', { key: sc }, String(sr[sc] ?? '—')),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ]),
                                ])
                              : h('div', { class: 'fw-medium' }, field.display),
                        ],
                      ),
                    ),
                  ),
                ]),
              ]);
            })),
      ]);
  },
});

const SubTableCellInput = defineComponent({
  name: 'SubTableCellInput',
  props: {
    dataPlField: {
      type: String,
      required: true,
    },
    rowIdx: {
      type: Number,
      required: true,
    },
    colName: {
      type: String,
      required: true,
    },
    label: {
      type: String,
      required: true,
    },
    widget: {
      type: String as PropType<FieldWidget>,
      required: true,
    },
    options: Array as PropType<SelectOption[]>,
    value: {
      type: null as unknown as PropType<unknown>,
    },
    error: String,
    onChange: {
      type: Function as PropType<(rowIdx: number, colName: string, next: unknown) => void>,
      required: true,
    },
    onBlur: {
      type: Function as PropType<(rowIdx: number, colName: string) => void>,
      required: true,
    },
  },
  setup(props) {
    const stringVal = computed(() =>
      props.value === undefined || props.value === null ? '' : String(props.value),
    );
    const emitIfChanged = (event: Event) => {
      const next = readEventValue(event);
      if (next !== stringVal.value) {
        props.onChange(props.rowIdx, props.colName, next);
      }
    };

    return () => {
      const fieldKey = `${props.label} ${props.rowIdx + 1}`;
      if (props.widget === 'select') {
        return h(Fragment, null, [
          h(
            'select',
            {
              class: `form-select form-select-sm${props.error ? ' is-invalid' : ''}`,
              'aria-label': fieldKey,
              'data-pl-field': props.dataPlField,
              'aria-invalid': props.error ? 'true' : undefined,
              value: stringVal.value,
              onInput: emitIfChanged,
              onChange: emitIfChanged,
              onBlur: () => props.onBlur(props.rowIdx, props.colName),
            },
            [
              h('option', { value: '' }, 'Select…'),
              ...(props.options ?? []).map((opt) =>
                h('option', { key: opt.value, value: opt.value }, opt.label),
              ),
            ],
          ),
          props.error
            ? h('div', { class: 'invalid-feedback d-block', role: 'alert' }, props.error)
            : null,
        ]);
      }

      return h(Fragment, null, [
        h('input', {
          type: props.widget === 'number' ? 'number' : 'text',
          class: `form-control form-control-sm${props.error ? ' is-invalid' : ''}`,
          'aria-label': fieldKey,
          'data-pl-field': props.dataPlField,
          'aria-invalid': props.error ? 'true' : undefined,
          value: stringVal.value,
          onInput: emitIfChanged,
          onChange: emitIfChanged,
          onBlur: () => props.onBlur(props.rowIdx, props.colName),
        }),
        props.error
          ? h('div', { class: 'invalid-feedback d-block', role: 'alert' }, props.error)
          : null,
      ]);
    };
  },
});

export const BsField = defineComponent({
  name: 'BsField',
  props: {
    name: {
      type: String,
      required: true,
    },
    label: {
      type: String,
      required: true,
    },
    placeholder: {
      type: String,
      default: undefined,
    },
    help: {
      type: String,
      default: undefined,
    },
    widget: {
      type: String as PropType<FieldWidget>,
      required: true,
    },
    customHook: {
      type: String,
      default: undefined,
    },
    value: {
      type: null as unknown as PropType<unknown>,
    },
    onChange: {
      type: Function as PropType<(value: unknown) => void>,
      required: true,
    },
    onBlur: {
      type: Function as PropType<() => void>,
      required: true,
    },
    currencyValue: {
      type: String,
      default: undefined,
    },
    onCurrencyChange: {
      type: Function as PropType<(currency: string) => void>,
      default: undefined,
    },
    currencyOptions: {
      type: Array as PropType<string[]>,
      default: undefined,
    },
    options: {
      type: Array as PropType<SelectOption[]>,
      default: undefined,
    },
    error: {
      type: String,
      default: undefined,
    },
    readOnly: {
      type: Boolean,
      default: false,
    },
    required: {
      type: Boolean,
      default: false,
    },
    autocomplete: {
      type: String,
      default: undefined,
    },
    lookupSearch: {
      type: Function as PropType<LookupSearchFn>,
      default: undefined,
    },
    lookupInitialLabel: {
      type: String,
      default: undefined,
    },
    subTableRows: {
      type: Array as PropType<Array<Record<string, unknown>>>,
      default: undefined,
    },
    subTableColumns: {
      type: Array as PropType<SubTableColumnView[]>,
      default: undefined,
    },
    subTableErrors: {
      type: Array as PropType<Array<Record<string, string | undefined>>>,
      default: undefined,
    },
    onSubTableCellChange: {
      type: Function as PropType<(rowIndex: number, colName: string, value: unknown) => void>,
      default: undefined,
    },
    onSubTableCellBlur: {
      type: Function as PropType<(rowIndex: number, colName: string) => void>,
      default: undefined,
    },
    onAddRow: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
    onRemoveRow: {
      type: Function as PropType<(index: number) => void>,
      default: undefined,
    },
  },
  setup(props) {
    const strValue = computed(() =>
      props.value === undefined || props.value === null ? '' : String(props.value),
    );

    const lookupQuery = ref(props.lookupInitialLabel ?? '');
    const lookupOptions = ref<SelectOption[]>([]);
    const lookupOpen = ref(false);
    let blurTimer: ReturnType<typeof setTimeout> | undefined;

    watch(
      () => props.lookupInitialLabel,
      (nextLabel) => {
        if (nextLabel && !lookupQuery.value) {
          lookupQuery.value = nextLabel;
        }
      },
      { immediate: true },
    );

    onBeforeUnmount(() => {
      if (blurTimer) {
        clearTimeout(blurTimer);
      }
    });

    const runLookup = async (query: string) => {
      const fn = props.lookupSearch;
      if (!fn) {
        return;
      }
      lookupOptions.value = await fn(query);
    };

    const emitValueIfChanged = (event: Event) => {
      const next = readEventValue(event);
      if (next !== strValue.value) {
        props.onChange(next);
      }
    };

    const emitCurrencyIfChanged = (event: Event) => {
      const next = readEventValue(event);
      if (next !== (props.currencyValue ?? 'EUR')) {
        props.onCurrencyChange?.(next);
      }
    };

    const handleLookupInput = (event: Event) => {
      const q = readEventValue(event);
      if (q !== lookupQuery.value) {
        lookupQuery.value = q;
        props.onChange('');
        lookupOpen.value = true;
        void runLookup(q);
      }
    };

    const inputType = computed(() => {
      switch (props.widget) {
        case 'password':
          return 'password';
        case 'number':
          return 'number';
        case 'date':
          return 'date';
        case 'datetime':
          return 'datetime-local';
        default:
          return props.name.toLowerCase().includes('email') ? 'email' : 'text';
      }
    });

    return () => {
      const fieldId = `field-${props.name}`;
      const errId = `err-${props.name}`;

      if (props.widget === 'toggle') {
        return h(
          'div',
          {
            class: 'mb-3 position-relative',
            'data-pl-field': props.name,
            'data-pl-widget': props.widget,
            'data-pl-hook': props.customHook || undefined,
          },
          [
            h('div', { class: 'form-check form-switch' }, [
              h('input', {
                type: 'checkbox',
                class: `form-check-input${props.error ? ' is-invalid' : ''}`,
                'aria-invalid': props.error ? 'true' : undefined,
                'aria-describedby': props.error ? errId : undefined,
                id: fieldId,
                checked: Boolean(props.value),
                onChange: (e: Event) => props.onChange((e.target as HTMLInputElement).checked),
                onBlur: () => props.onBlur(),
              }),
              h('label', { class: 'form-check-label fw-medium', for: fieldId }, props.label),
              props.error
                ? h(
                    'div',
                    { id: errId, class: 'invalid-feedback d-block', role: 'alert' },
                    props.error,
                  )
                : null,
            ]),
          ],
        );
      }

      let control;
      if (props.widget === 'textarea' || props.widget === 'markdown') {
        control = h('textarea', {
          class: `form-control${props.error ? ' is-invalid' : ''}`,
          rows: 4,
          'aria-invalid': props.error ? 'true' : undefined,
          'aria-describedby': props.error ? errId : undefined,
          id: fieldId,
          placeholder: props.placeholder || '',
          readonly: props.readOnly,
          value: strValue.value,
          onInput: emitValueIfChanged,
          onChange: emitValueIfChanged,
          onBlur: () => props.onBlur(),
        });
      } else if (props.widget === 'select') {
        control = h(
          'select',
          {
            class: `form-select${props.error ? ' is-invalid' : ''}`,
            'aria-invalid': props.error ? 'true' : undefined,
            'aria-describedby': props.error ? errId : undefined,
            id: fieldId,
            value: strValue.value,
            onInput: emitValueIfChanged,
            onChange: emitValueIfChanged,
            onBlur: () => props.onBlur(),
          },
          [
            h('option', { value: '' }, 'Select…'),
            ...(props.options ?? []).map((opt) =>
              h('option', { key: opt.value, value: opt.value }, opt.label),
            ),
          ],
        );
      } else if (props.widget === 'radio') {
        control = h(
          'div',
          { class: 'd-flex flex-wrap gap-3' },
          (props.options ?? []).map((opt) =>
            h('div', { key: opt.value, class: 'form-check' }, [
              h('input', {
                type: 'radio',
                class: 'form-check-input',
                'aria-invalid': props.error ? 'true' : undefined,
                id: `${fieldId}-${opt.value}`,
                name: props.name,
                value: opt.value,
                checked: strValue.value === opt.value,
                onChange: () => props.onChange(opt.value),
                onBlur: () => props.onBlur(),
              }),
              h(
                'label',
                { class: 'form-check-label', for: `${fieldId}-${opt.value}` },
                opt.label,
              ),
            ]),
          ),
        );
      } else if (props.widget === 'currency' && props.onCurrencyChange) {
        control = h('div', { class: 'input-group has-validation' }, [
          h('input', {
            type: 'text',
            inputmode: 'decimal',
            class: `form-control${props.error ? ' is-invalid' : ''}`,
            'aria-invalid': props.error ? 'true' : undefined,
            'aria-describedby': props.error ? errId : undefined,
            id: fieldId,
            placeholder: props.placeholder || '0.00',
            readonly: props.readOnly,
            value: strValue.value,
            onInput: emitValueIfChanged,
            onChange: emitValueIfChanged,
            onBlur: () => props.onBlur(),
          }),
          h(
            'select',
            {
              class: 'form-select',
              style: { maxWidth: '6.5rem' },
              'aria-label': 'Currency',
              value: props.currencyValue ?? 'EUR',
              onInput: emitCurrencyIfChanged,
              onChange: emitCurrencyIfChanged,
            },
            (props.currencyOptions ?? ['EUR', 'USD', 'GBP', 'CHF']).map((cur) =>
              h('option', { key: cur, value: cur }, cur),
            ),
          ),
          props.error
            ? h('div', { id: errId, class: 'invalid-feedback', role: 'alert' }, props.error)
            : null,
        ]);
      } else if (props.widget === 'lookup') {
        control = h(Fragment, null, [
          h('input', {
            type: 'text',
            class: `form-control${props.error ? ' is-invalid' : ''}`,
            autocomplete: 'off',
            'aria-invalid': props.error ? 'true' : undefined,
            'aria-describedby': props.error ? errId : undefined,
            id: fieldId,
            placeholder: props.placeholder || 'Search…',
            value: lookupQuery.value,
            onFocus: () => {
              lookupOpen.value = true;
              void runLookup(lookupQuery.value);
            },
            onInput: handleLookupInput,
            onChange: handleLookupInput,
            onBlur: () => {
              props.onBlur();
              blurTimer = setTimeout(() => {
                lookupOpen.value = false;
              }, 120);
            },
          }),
          lookupOpen.value && lookupOptions.value.length > 0
            ? h(
                'div',
                {
                  class: 'list-group position-absolute w-100 shadow pl-bs-lookup-dropdown mt-1',
                  role: 'listbox',
                },
                lookupOptions.value.map((opt) =>
                  h(
                    'button',
                    {
                      key: opt.value,
                      type: 'button',
                      role: 'option',
                      'aria-selected': strValue.value === opt.value ? 'true' : 'false',
                      class: 'list-group-item list-group-item-action',
                      'data-pl-option-value': opt.value,
                      onMousedown: () => {
                        props.onChange(opt.value);
                        props.onBlur();
                        lookupQuery.value = opt.label;
                        lookupOpen.value = false;
                      },
                    },
                    opt.label,
                  ),
                ),
              )
            : null,
        ]);
      } else if (props.widget === 'sub-table' && props.subTableRows && props.subTableColumns) {
        control = h('div', { class: 'border rounded-3 overflow-hidden' }, [
          h('table', { class: 'table table-sm align-middle mb-0' }, [
            h('thead', { class: 'table-light' }, [
              h('tr', null, [
                ...props.subTableColumns.map((col) =>
                  h('th', { key: col.name, scope: 'col' }, col.label),
                ),
                h('th', { scope: 'col', style: { width: '3rem' } }, [
                  h('span', { class: 'visually-hidden' }, 'Actions'),
                ]),
              ]),
            ]),
            h('tbody', null, [
              ...props.subTableRows.map((rowObj, rowIdx) =>
                h('tr', { key: rowIdx }, [
                  ...props.subTableColumns!.map((col) =>
                    h('td', { key: col.name }, [
                      h(SubTableCellInput, {
                        dataPlField: `${props.name}.${rowIdx}.${col.name}`,
                        rowIdx,
                        colName: col.name,
                        label: col.label,
                        widget: col.widget,
                        options: col.options,
                        value: rowObj[col.name],
                        error: props.subTableErrors?.[rowIdx]?.[col.name],
                        onChange: (rIdx: number, cName: string, next: unknown) =>
                          props.onSubTableCellChange?.(rIdx, cName, next),
                        onBlur: (rIdx: number, cName: string) =>
                          props.onSubTableCellBlur?.(rIdx, cName),
                      }),
                    ]),
                  ),
                  h('td', { class: 'text-end' }, [
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-outline-danger btn-sm',
                        'aria-label': 'Remove row',
                        onClick: () => props.onRemoveRow?.(rowIdx),
                      },
                      '×',
                    ),
                  ]),
                ]),
              ),
              props.subTableRows.length === 0
                ? h('tr', null, [
                    h(
                      'td',
                      {
                        colspan: props.subTableColumns.length + 1,
                        class: 'text-center text-body-secondary py-3 small',
                      },
                      'No lines added yet.',
                    ),
                  ])
                : null,
            ]),
          ]),
          h('div', { class: 'p-2 bg-body-tertiary border-top' }, [
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-outline-primary btn-sm',
                'data-pl-subtable-add': 'true',
                onClick: () => props.onAddRow?.(),
              },
              '+ Add line',
            ),
          ]),
        ]);
      } else if (props.widget === 'number') {
        control = h('input', {
          type: 'number',
          class: `form-control${props.error ? ' is-invalid' : ''}`,
          'aria-invalid': props.error ? 'true' : undefined,
          'aria-describedby': props.error ? errId : undefined,
          id: fieldId,
          placeholder: props.placeholder || '',
          readonly: props.readOnly,
          autocomplete: props.autocomplete || undefined,
          value: strValue.value,
          onInput: emitValueIfChanged,
          onChange: emitValueIfChanged,
          onBlur: () => props.onBlur(),
        });
      } else {
        control = h('input', {
          type: inputType.value,
          class: `form-control${props.error ? ' is-invalid' : ''}`,
          'aria-invalid': props.error ? 'true' : undefined,
          'aria-describedby': props.error ? errId : undefined,
          id: fieldId,
          placeholder: props.placeholder || '',
          readonly: props.readOnly,
          autocomplete: props.autocomplete || undefined,
          value: strValue.value,
          onInput: emitValueIfChanged,
          onChange: emitValueIfChanged,
          onBlur: () => props.onBlur(),
        });
      }

      return h(
        'div',
        {
          class: 'mb-3 position-relative',
          'data-pl-field': props.name,
          'data-pl-widget': props.widget,
          'data-pl-hook': props.customHook || undefined,
        },
        [
          h('label', { class: 'form-label fw-medium', for: fieldId }, [
            props.label,
            props.required ? h('span', { class: 'text-danger ms-1' }, '*') : null,
          ]),
          control,
          props.help && !props.error
            ? h('div', { id: `help-${props.name}`, class: 'form-text' }, props.help)
            : null,
          props.error && props.widget !== 'currency'
            ? h(
                'div',
                { id: errId, class: 'invalid-feedback d-block', role: 'alert' },
                props.error,
              )
            : null,
        ],
      );
    };
  },
});
