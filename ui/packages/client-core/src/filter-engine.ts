import { getPathValue, getPathValuesAcrossArrays } from './schema-utils.js';
import type {
  FilterExpression,
  FilterOperator,
  JsonSchema,
  SearchRequest,
  SearchResponse,
  SortCriteria,
} from './types.js';

export const Filter = {
  empty(): FilterExpression {
    return { kind: 'empty' };
  },
  comparison(field: string, op: FilterOperator, value: unknown): FilterExpression {
    return { kind: 'comparison', field, op, value };
  },
  eq(field: string, value: unknown): FilterExpression {
    return { kind: 'comparison', field, op: 'eq', value };
  },
  neq(field: string, value: unknown): FilterExpression {
    return { kind: 'comparison', field, op: 'neq', value };
  },
  in(field: string, values: unknown[]): FilterExpression {
    return { kind: 'comparison', field, op: 'in', value: values };
  },
  gt(field: string, value: unknown): FilterExpression {
    return { kind: 'comparison', field, op: 'gt', value };
  },
  gte(field: string, value: unknown): FilterExpression {
    return { kind: 'comparison', field, op: 'gte', value };
  },
  lt(field: string, value: unknown): FilterExpression {
    return { kind: 'comparison', field, op: 'lt', value };
  },
  lte(field: string, value: unknown): FilterExpression {
    return { kind: 'comparison', field, op: 'lte', value };
  },
  contains(field: string, value: string): FilterExpression {
    return { kind: 'comparison', field, op: 'contains', value };
  },
  containsIgnoreCase(field: string, value: string): FilterExpression {
    return { kind: 'comparison', field, op: 'containsIgnoreCase', value };
  },
  startsWith(field: string, value: string): FilterExpression {
    return { kind: 'comparison', field, op: 'startsWith', value };
  },
  isNull(field: string, expectNull: boolean): FilterExpression {
    return { kind: 'comparison', field, op: 'isNull', value: expectNull };
  },
  and(expressions: FilterExpression[]): FilterExpression {
    const nonEmpty = expressions.filter((e) => e.kind !== 'empty');
    if (nonEmpty.length === 0) {
      return { kind: 'empty' };
    }
    if (nonEmpty.length === 1) {
      return nonEmpty[0]!;
    }
    return { kind: 'and', expressions: nonEmpty };
  },
  or(expressions: FilterExpression[]): FilterExpression {
    const nonEmpty = expressions.filter((e) => e.kind !== 'empty');
    if (nonEmpty.length === 0) {
      return { kind: 'empty' };
    }
    if (nonEmpty.length === 1) {
      return nonEmpty[0]!;
    }
    return { kind: 'or', expressions: nonEmpty };
  },
  not(expression: FilterExpression): FilterExpression {
    return { kind: 'not', expression };
  },
};

function toComparable(value: unknown): number | string | boolean | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    if (/^-?\d+(\.\d+)?$/.test(value)) {
      return Number(value);
    }
    return value;
  }
  return String(value);
}

function compareValues(left: unknown, right: unknown): number {
  const a = toComparable(left);
  const b = toComparable(right);
  if (a === b) {
    return 0;
  }
  if (a === null) {
    return -1;
  }
  if (b === null) {
    return 1;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return String(a).localeCompare(String(b));
}

function matchesOperator(candidate: unknown, op: FilterOperator, expected: unknown): boolean {
  switch (op) {
    case 'isNull':
      return expected ? candidate === null || candidate === undefined : candidate !== null && candidate !== undefined;
    case 'eq':
      return candidate === expected || (candidate !== null && candidate !== undefined && String(candidate) === String(expected) && typeof candidate !== 'boolean');
    case 'neq':
      return !matchesOperator(candidate, 'eq', expected);
    case 'in': {
      if (!Array.isArray(expected)) {
        return false;
      }
      return expected.some((item) => matchesOperator(candidate, 'eq', item));
    }
    case 'gt':
      return candidate !== null && candidate !== undefined && compareValues(candidate, expected) > 0;
    case 'gte':
      return candidate !== null && candidate !== undefined && compareValues(candidate, expected) >= 0;
    case 'lt':
      return candidate !== null && candidate !== undefined && compareValues(candidate, expected) < 0;
    case 'lte':
      return candidate !== null && candidate !== undefined && compareValues(candidate, expected) <= 0;
    case 'contains':
      return typeof candidate === 'string' && typeof expected === 'string' && candidate.includes(expected);
    case 'containsIgnoreCase':
      return (
        typeof candidate === 'string' &&
        typeof expected === 'string' &&
        candidate.toLowerCase().includes(expected.toLowerCase())
      );
    case 'startsWith':
      return (
        typeof candidate === 'string' &&
        typeof expected === 'string' &&
        candidate.toLowerCase().startsWith(expected.toLowerCase())
      );
  }
}

export function evaluateFilter(record: unknown, expr: FilterExpression | undefined): boolean {
  if (!expr || expr.kind === 'empty') {
    return true;
  }
  switch (expr.kind) {
    case 'and':
      return expr.expressions.every((child) => evaluateFilter(record, child));
    case 'or':
      return expr.expressions.some((child) => evaluateFilter(record, child));
    case 'not':
      return !evaluateFilter(record, expr.expression);
    case 'comparison': {
      const candidates = getPathValuesAcrossArrays(record, expr.field);
      if (expr.op === 'isNull') {
        if (candidates.length === 0) {
          return Boolean(expr.value);
        }
        return candidates.every((c) => matchesOperator(c, 'isNull', expr.value));
      }
      if (expr.op === 'neq') {
        if (candidates.length === 0) {
          return true;
        }
        return candidates.every((c) => matchesOperator(c, 'neq', expr.value));
      }
      return candidates.some((c) => matchesOperator(c, expr.op, expr.value));
    }
  }
}

export function buildFilterFromObject(
  filters: Record<string, unknown> | undefined,
  filterSchema?: JsonSchema,
): FilterExpression {
  if (!filters) {
    return Filter.empty();
  }
  const expressions: FilterExpression[] = [];
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === '') {
      continue;
    }
    const propMeta = filterSchema?.properties?.[key]?.['x-portloom']?.filter;
    const field = propMeta?.field ?? key;
    const op: FilterOperator = propMeta?.op ?? (Array.isArray(value) ? 'in' : 'eq');
    expressions.push(Filter.comparison(field, op, value));
  }
  return Filter.and(expressions);
}

export function sortRecords<T>(records: readonly T[], sort: SortCriteria[] | undefined): T[] {
  if (!sort || sort.length === 0) {
    return [...records];
  }
  return [...records].sort((a, b) => {
    for (const criterion of sort) {
      const cmp = compareValues(
        getPathValue(a, criterion.field),
        getPathValue(b, criterion.field),
      );
      if (cmp !== 0) {
        return criterion.direction === 'DESC' ? -cmp : cmp;
      }
    }
    return 0;
  });
}

export function executeSearch<T>(
  records: readonly T[],
  request: SearchRequest,
  filterSchema?: JsonSchema,
): SearchResponse<T> {
  const combinedFilter = Filter.and([
    request.filter ?? Filter.empty(),
    buildFilterFromObject(request.filters, filterSchema),
  ]);
  const filtered = records.filter((rec) => evaluateFilter(rec, combinedFilter));
  const sorted = sortRecords(filtered, request.sort);
  const page = Math.max(0, request.pagination?.page ?? 0);
  const size = Math.max(1, request.pagination?.size ?? 20);
  const start = page * size;
  const items = sorted.slice(start, start + size);
  const totalElements = sorted.length;
  const totalPages = totalElements === 0 ? 0 : Math.ceil(totalElements / size);
  const hasNext = (page + 1) * size < totalElements;
  return { items, page, size, totalElements, totalPages, hasNext };
}
