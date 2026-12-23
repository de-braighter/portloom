import type {
  FilterComparison,
  JsonRecord,
  SearchRequest,
  SearchResponse,
  Versioned,
} from "../core/types.js";
import { createOptimisticLockError } from "../errors/problem.js";
import { cloneRecord, readPath } from "./mapper.js";
import type { PersistencePort } from "./ports.js";

/**
 * In-memory persistence adapter implementing PersistencePort for embedded Node.js
 * applications, document slices, and deterministic unit/integration testing.
 */
export class InMemoryPersistenceAdapter implements PersistencePort {
  private readonly sliceName: string;
  private readonly primaryKeyField: string;
  private readonly store = new Map<string, Versioned>();

  public constructor(sliceName: string, primaryKeyField = "id") {
    this.sliceName = sliceName;
    this.primaryKeyField = primaryKeyField;
  }

  public async insert(entity: JsonRecord): Promise<Versioned> {
    const id = String(entity[this.primaryKeyField] ?? "");
    const record: Versioned = { value: cloneRecord(entity), version: 1 };
    this.store.set(id, record);
    return { value: cloneRecord(record.value), version: record.version };
  }

  public async readVersioned(id: string): Promise<Versioned | null> {
    const found = this.store.get(id);
    if (!found) {
      return null;
    }
    return { value: cloneRecord(found.value), version: found.version };
  }

  public async updateVersioned(entity: JsonRecord, expectedVersion: number): Promise<Versioned> {
    const id = String(entity[this.primaryKeyField] ?? "");
    const existing = this.store.get(id);
    const currentVersion = existing?.version ?? 0;
    if (existing && expectedVersion > 0 && expectedVersion !== currentVersion) {
      throw createOptimisticLockError(this.sliceName, id, expectedVersion, currentVersion);
    }
    const next: Versioned = {
      value: cloneRecord(entity),
      version: currentVersion + 1,
    };
    this.store.set(id, next);
    return { value: cloneRecord(next.value), version: next.version };
  }

  public async upsert(entity: JsonRecord): Promise<Versioned> {
    const id = String(entity[this.primaryKeyField] ?? "");
    const existing = this.store.get(id);
    const next: Versioned = {
      value: cloneRecord(entity),
      version: (existing?.version ?? 0) + 1,
    };
    this.store.set(id, next);
    return { value: cloneRecord(next.value), version: next.version };
  }

  public async delete(id: string): Promise<void> {
    this.store.delete(id);
  }

  public async search(req: SearchRequest): Promise<SearchResponse> {
    const matched: Versioned[] = [];
    for (const entry of this.store.values()) {
      if (matchesAllFilters(entry.value, req.filters)) {
        matched.push({ value: cloneRecord(entry.value), version: entry.version });
      }
    }

    if (req.sort.length > 0) {
      matched.sort((left, right) => {
        for (const criterion of req.sort) {
          const leftVal = readPath(left.value, criterion.field);
          const rightVal = readPath(right.value, criterion.field);
          const cmp = compareValues(leftVal, rightVal);
          if (cmp !== 0) {
            return criterion.direction === "DESC" ? -cmp : cmp;
          }
        }
        return 0;
      });
    }

    const size = req.size > 0 ? req.size : 20;
    const page = req.page >= 0 ? req.page : 0;
    const start = Math.min(page * size, matched.length);
    const end = Math.min(start + size, matched.length);
    return {
      items: matched.slice(start, end),
      page,
      size,
      totalElements: matched.length,
    };
  }
}

function matchesAllFilters(entity: JsonRecord, filters: FilterComparison[]): boolean {
  for (const filter of filters) {
    const actual = readPath(entity, filter.field);
    if (!matchesSingleFilter(actual, filter)) {
      return false;
    }
  }
  return true;
}

function matchesSingleFilter(actual: unknown, filter: FilterComparison): boolean {
  const target = filter.value;
  switch (filter.op) {
    case "neq":
      return String(actual ?? "") !== String(target ?? "");
    case "in":
      return Array.isArray(target) && target.map(String).includes(String(actual ?? ""));
    case "contains": {
      const needle = String(target ?? "").toLowerCase();
      if (Array.isArray(actual)) {
        return actual.some((item) => String(item).toLowerCase().includes(needle));
      }
      return String(actual ?? "").toLowerCase().includes(needle);
    }
    case "gt":
      return compareValues(actual, target) > 0;
    case "gte":
      return compareValues(actual, target) >= 0;
    case "lt":
      return compareValues(actual, target) < 0;
    case "lte":
      return compareValues(actual, target) <= 0;
    case "eq":
    default:
      if (Array.isArray(actual)) {
        return actual.map(String).includes(String(target ?? ""));
      }
      if (typeof actual === "boolean") {
        return actual === (target === true || String(target).toLowerCase() === "true");
      }
      return String(actual ?? "") === String(target ?? "");
  }
}

function compareValues(left: unknown, right: unknown): number {
  if (typeof left === "number" && typeof right === "number") {
    return left - right;
  }
  return String(left ?? "").localeCompare(String(right ?? ""));
}
