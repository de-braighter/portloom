import { getPathValue } from "../../kernel/json-logic.js";
import {
  OptimisticLockConflictError,
  type AuditHistoryEntry,
  type AuditWriteContext,
  type EffectMetadata,
  type EffectOutPort,
  type ExtensionPort,
  type PrincipalContext,
  type RuntimeContextPort,
  type SearchCriteria,
  type SearchFilterPredicate,
  type SearchPage,
  type StateStorePort,
  type StoredRecord,
  type UnitOfWorkPort
} from "../../kernel/ports.js";
import type { JsonObj } from "../../kernel/skeleton-types.js";

export class InMemoryStateStoreAdapter implements StateStorePort {
  private readonly tables = new Map<string, Map<string, StoredRecord>>();
  private readonly histories = new Map<string, AuditHistoryEntry[]>();

  async load(model: string, id: string): Promise<StoredRecord | null> {
    const rec = this.tables.get(model)?.get(id);
    return rec ? structuredClone(rec) : null;
  }

  async search(model: string, criteria: SearchCriteria): Promise<SearchPage<StoredRecord>> {
    const table = this.tables.get(model);
    let rows = table ? [...table.values()].map((r) => structuredClone(r)) : [];

    for (const f of criteria.filters ?? []) {
      rows = rows.filter((r) => matchesPredicate(r.data, f));
    }

    if (criteria.sortBy) {
      const dir = criteria.sortDirection === "DESC" ? -1 : 1;
      const field = criteria.sortBy;
      rows.sort((a, b) => {
        const va = getPathValue(a.data, field);
        const vb = getPathValue(b.data, field);
        if (va === vb) return 0;
        return (va ?? "") < (vb ?? "") ? -1 * dir : 1 * dir;
      });
    }

    const totalCount = rows.length;
    const pageNumber = criteria.pageNumber ?? 0;
    const pageSize = criteria.pageSize ?? 20;
    const start = pageNumber * pageSize;
    return {
      pageNumber,
      pageSize,
      totalCount,
      data: rows.slice(start, start + pageSize)
    };
  }

  async save(
    model: string,
    id: string,
    expectedVersion: number | null,
    nextData: JsonObj,
    diff: JsonObj,
    audit?: AuditWriteContext
  ): Promise<number> {
    let table = this.tables.get(model);
    if (!table) {
      table = new Map();
      this.tables.set(model, table);
    }
    const existing = table.get(id);
    if (expectedVersion !== null) {
      const currentVer = existing?.version ?? 0;
      if (currentVer !== expectedVersion) {
        throw new OptimisticLockConflictError(model, id, expectedVersion);
      }
    }
    const nextVersion = (existing?.version ?? 0) + 1;
    table.set(id, {
      id,
      data: structuredClone(nextData),
      version: nextVersion
    });
    if (audit) {
      const hKey = `${model}::${id}`;
      const list = this.histories.get(hKey) ?? [];
      list.push({
        version: nextVersion,
        intent: audit.intent,
        state: audit.state,
        principalSubject: audit.principalSubject,
        timestamp: audit.timestamp,
        diff: structuredClone(audit.redactedDiff ?? diff),
        ...(audit.decisionTrace ? { decisionTrace: structuredClone(audit.decisionTrace) } : {})
      });
      this.histories.set(hKey, list);
    }
    return nextVersion;
  }

  async loadHistory(model: string, id: string): Promise<readonly AuditHistoryEntry[]> {
    return structuredClone(this.histories.get(`${model}::${id}`) ?? []);
  }

  async delete(model: string, id: string, expectedVersion: number | null): Promise<boolean> {
    const table = this.tables.get(model);
    const existing = table?.get(id);
    if (!existing) return false;
    if (expectedVersion !== null && existing.version !== expectedVersion) {
      throw new OptimisticLockConflictError(model, id, expectedVersion);
    }
    return table!.delete(id);
  }
}

function matchesPredicate(data: JsonObj, pred: SearchFilterPredicate): boolean {
  const actual = getPathValue(data, pred.field);
  switch (pred.op) {
    case "eq":
      return actual === pred.value;
    case "neq":
      return actual !== pred.value;
    case "in":
      return Array.isArray(pred.value) && pred.value.includes(actual);
    case "like":
      return (
        typeof actual === "string" &&
        actual.toLowerCase().includes(String(pred.value ?? "").toLowerCase())
      );
    case "gt":
      return Number(actual) > Number(pred.value);
    case "gte":
      return Number(actual) >= Number(pred.value);
    case "lt":
      return Number(actual) < Number(pred.value);
    case "lte":
      return Number(actual) <= Number(pred.value);
  }
}

export class ImmediateUnitOfWorkAdapter implements UnitOfWorkPort {
  async executeAtomically<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }
}

export interface RecordedEffect {
  readonly portId: string;
  readonly payload: JsonObj;
  readonly metadata: EffectMetadata;
}

export class RecordingEffectAdapter implements EffectOutPort {
  public readonly recorded: RecordedEffect[] = [];
  private readonly handlers = new Map<
    string,
    (payload: JsonObj, metadata: EffectMetadata) => Promise<unknown> | unknown
  >();

  onPort(
    portId: string,
    handler: (payload: JsonObj, metadata: EffectMetadata) => Promise<unknown> | unknown
  ): void {
    this.handlers.set(portId, handler);
  }

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    this.recorded.push({
      portId,
      payload: structuredClone(payload),
      metadata: structuredClone(metadata)
    });
    const handler = this.handlers.get(portId);
    return handler ? await handler(payload, metadata) : undefined;
  }
}

export class DeterministicContextAdapter implements RuntimeContextPort {
  private counter = 0;
  private currentClock: string;
  private currentPrincipal: PrincipalContext;

  constructor(options?: { readonly now?: string; readonly principal?: PrincipalContext }) {
    this.currentClock = options?.now ?? "2026-12-21T08:00:00.000Z";
    this.currentPrincipal = options?.principal ?? {
      subject: "test-user",
      roles: ["ORDER_CREATOR", "ORDER_APPROVER"],
      claims: {}
    };
  }

  setPrincipal(principal: PrincipalContext): void {
    this.currentPrincipal = principal;
  }

  setNow(isoTimestamp: string): void {
    this.currentClock = isoTimestamp;
  }

  now(): string {
    return this.currentClock;
  }

  newId(strategy: "uuidv7" | "uuidv4" | "assigned", providedId?: string): string {
    if (strategy === "assigned" && providedId) return providedId;
    this.counter += 1;
    const hex = this.counter.toString(16).padStart(12, "0");
    return `0193e800-0000-7000-8000-${hex}`;
  }

  principal(): PrincipalContext {
    return this.currentPrincipal;
  }
}

export class MapExtensionAdapter implements ExtensionPort {
  private readonly fns = new Map<string, (args: readonly unknown[]) => unknown>();
  private readonly mappers = new Map<string, (input: JsonObj) => JsonObj>();
  private readonly handlers = new Map<string, (scope: JsonObj) => Promise<JsonObj> | JsonObj>();

  registerFunction(name: string, fn: (args: readonly unknown[]) => unknown): this {
    this.fns.set(name, fn);
    return this;
  }

  registerMapper(name: string, mapper: (input: JsonObj) => JsonObj): this {
    this.mappers.set(name, mapper);
    return this;
  }

  registerHandler(name: string, handler: (scope: JsonObj) => Promise<JsonObj> | JsonObj): this {
    this.handlers.set(name, handler);
    return this;
  }

  has(name: string): boolean {
    return this.fns.has(name) || this.mappers.has(name) || this.handlers.has(name);
  }

  callFunction(name: string, args: readonly unknown[]): unknown {
    const fn = this.fns.get(name);
    if (!fn) throw new Error(`Extension function '${name}' not found`);
    return fn(args);
  }

  callMapper(name: string, input: JsonObj): JsonObj {
    const mapper = this.mappers.get(name);
    if (!mapper) throw new Error(`Extension mapper '${name}' not found`);
    return mapper(input);
  }

  async callHandler(name: string, scope: JsonObj): Promise<JsonObj> {
    const handler = this.handlers.get(name);
    if (!handler) throw new Error(`Extension handler '${name}' not found`);
    return await handler(scope);
  }
}
