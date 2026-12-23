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
import type { ApplicationSkeleton, JsonObj } from "../../kernel/skeleton-types.js";

export class InMemoryStateStoreAdapter implements StateStorePort {
  private readonly tables = new Map<string, Map<string, StoredRecord>>();
  private readonly histories = new Map<string, AuditHistoryEntry[]>();
  private readonly persistencePlans = new Map<string, NonNullable<ApplicationSkeleton["adapterPlans"]["persistence"]>[string]>();

  constructor(skeleton?: ApplicationSkeleton) {
    if (skeleton) this.registerSkeleton(skeleton);
  }

  registerSkeleton(skeleton: ApplicationSkeleton): void {
    for (const [mId, plan] of Object.entries(skeleton.adapterPlans.persistence ?? {})) {
      this.persistencePlans.set(mId, plan);
    }
  }

  async load(
    model: string,
    id: string,
    options?: { readonly asOf?: string }
  ): Promise<StoredRecord | null> {
    const rec = this.tables.get(model)?.get(id);
    if (!rec) return null;
    const cloned = structuredClone(rec);
    this.hydrateInMemoryRelations(model, cloned.data, options?.asOf);
    return cloned;
  }

  async search(model: string, criteria: SearchCriteria): Promise<SearchPage<StoredRecord>> {
    const table = this.tables.get(model);
    const joinContextByRowId = new Map<string, Map<string, JsonObj>>();
    let rows = table
      ? [...table.values()].map((r) => {
          const c = structuredClone(r);
          const ctxMap = this.hydrateInMemoryRelations(model, c.data, criteria.asOf);
          joinContextByRowId.set(c.id, ctxMap);
          return c;
        })
      : [];

    for (const f of criteria.filters ?? []) {
      rows = rows.filter((r) =>
        this.matchesInMemoryFilter(model, r.data, joinContextByRowId.get(r.id), f)
      );
    }

    if (criteria.anyOfFilters !== undefined) {
      if (criteria.anyOfFilters.length === 0) {
        rows = [];
      } else {
        rows = rows.filter((r) =>
          criteria.anyOfFilters!.some((branch) =>
            branch.every((pred) =>
              this.matchesInMemoryFilter(model, r.data, joinContextByRowId.get(r.id), pred)
            )
          )
        );
      }
    }

    if (criteria.sortBy) {
      const dir = criteria.sortDirection === "DESC" ? -1 : 1;
      const field = criteria.sortBy;
      rows.sort((a, b) => {
        const va = this.resolveFilterValue(model, a.data, field, joinContextByRowId.get(a.id));
        const vb = this.resolveFilterValue(model, b.data, field, joinContextByRowId.get(b.id));
        if (va === vb) return a.id.localeCompare(b.id);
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

  private hydrateInMemoryRelations(
    model: string,
    data: JsonObj,
    asOf?: string
  ): Map<string, JsonObj> {
    const byAlias = new Map<string, JsonObj>();
    const byPath = new Map<string, JsonObj>();
    const plan = this.persistencePlans.get(model);
    if (!plan?.relations) return byPath;

    const defaultAsOf = asOf ?? new Date().toISOString();

    for (const rel of plan.relations) {
      const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
      const sourceObj = rel.sourceAlias ? byAlias.get(rel.sourceAlias) : data;
      if (!sourceObj) continue;

      const fkVal = sourceObj[rel.localField];
      if (fkVal === undefined || fkVal === null || fkVal === "") continue;

      const targetPlan = this.persistencePlans.get(rel.targetModelId);
      const targetTable = this.tables.get(rel.targetModelId);
      if (!targetTable) continue;

      let matchedRec: StoredRecord | undefined;
      if (targetPlan?.temporal) {
        const keyField = rel.targetField ?? targetPlan.temporal.keyField;
        const vfField = targetPlan.temporal.validFromField;
        const vtField = targetPlan.temporal.validToField;
        const effOwner = rel.effectiveAtSourceAlias
          ? byAlias.get(rel.effectiveAtSourceAlias)
          : data;
        const effDate =
          rel.effectiveAtField && effOwner?.[rel.effectiveAtField]
            ? String(effOwner[rel.effectiveAtField])
            : defaultAsOf;

        for (const candidate of targetTable.values()) {
          if (String(candidate.data[keyField] ?? "") !== String(fkVal)) continue;
          const vf = String(candidate.data[vfField] ?? "");
          const vtRaw = candidate.data[vtField];
          const vt = vtRaw === null || vtRaw === undefined ? "" : String(vtRaw);
          if (vf <= effDate && (vt === "" || vt > effDate)) {
            matchedRec = candidate;
            break;
          }
        }
      } else if (rel.targetField && rel.targetField !== "id") {
        for (const candidate of targetTable.values()) {
          if (String(candidate.data[rel.targetField] ?? "") === String(fkVal)) {
            matchedRec = candidate;
            break;
          }
        }
      } else {
        matchedRec = targetTable.get(String(fkVal));
      }

      if (!matchedRec) continue;
      if (
        plan.tenantField &&
        data[plan.tenantField] !== undefined &&
        matchedRec.data[plan.tenantField] !== undefined &&
        data[plan.tenantField] !== matchedRec.data[plan.tenantField]
      ) {
        continue;
      }

      byAlias.set(aliasName, matchedRec.data);
      byPath.set(rel.relationName, matchedRec.data);

      for (const [srcField, localAlias] of Object.entries(rel.hydrateFields)) {
        if (matchedRec.data[srcField] !== undefined) {
          data[localAlias] = structuredClone(matchedRec.data[srcField]);
        }
      }
    }

    return byPath;
  }

  private resolveFilterValue(
    model: string,
    data: JsonObj,
    fieldExpr: string,
    joinedByPath?: ReadonlyMap<string, JsonObj>
  ): unknown {
    const direct = getPathValue(data, fieldExpr);
    if (direct !== undefined) return direct;
    const plan = this.persistencePlans.get(model);
    if (!plan?.relations) return undefined;
    if (fieldExpr.includes(".")) {
      const sortedRels = [...plan.relations].sort(
        (a, b) => b.relationName.length - a.relationName.length
      );
      for (const rel of sortedRels) {
        const prefix = `${rel.relationName}.`;
        if (!fieldExpr.startsWith(prefix)) continue;
        const leafPath = fieldExpr.slice(prefix.length);
        const joinedObj = joinedByPath?.get(rel.relationName);
        return joinedObj ? getPathValue(joinedObj, leafPath) : undefined;
      }
    }
    return undefined;
  }

  private findInMemoryHierarchyModelId(model: string, fieldExpr: string): string | undefined {
    const plan = this.persistencePlans.get(model);
    if (!plan) return undefined;

    const checkOwnerField = (ownerModelId: string, domainField: string): string | undefined => {
      const ownerP = this.persistencePlans.get(ownerModelId);
      if (!ownerP) return undefined;
      if (
        ownerP.hierarchy &&
        (domainField === "id" || domainField === ownerP.hierarchy.parentField)
      ) {
        return ownerModelId;
      }
      for (const r of ownerP.relations ?? []) {
        if (!r.sourceAlias && r.localField === domainField) {
          const tgtP = this.persistencePlans.get(r.targetModelId);
          if (tgtP?.hierarchy) return r.targetModelId;
        }
      }
      return undefined;
    };

    if (plan.columnByDomainField[fieldExpr]) {
      return checkOwnerField(model, fieldExpr);
    }
    const rels = plan.relations ?? [];
    if (fieldExpr.includes(".")) {
      const sortedRels = [...rels].sort((a, b) => b.relationName.length - a.relationName.length);
      for (const rel of sortedRels) {
        const prefix = `${rel.relationName}.`;
        if (fieldExpr.startsWith(prefix)) {
          return checkOwnerField(rel.targetModelId, fieldExpr.slice(prefix.length));
        }
      }
    }
    for (const rel of rels) {
      for (const [srcField, alias] of Object.entries(rel.hydrateFields)) {
        if (alias === fieldExpr) {
          return checkOwnerField(rel.targetModelId, srcField);
        }
      }
    }
    return undefined;
  }

  private collectSubtreeIds(hierarchyModelId: string, rootId: string): ReadonlySet<string> {
    const hPlan = this.persistencePlans.get(hierarchyModelId);
    const hTable = this.tables.get(hierarchyModelId);
    const result = new Set<string>();
    if (!hPlan?.hierarchy || !hTable || !rootId) return result;
    const parentField = hPlan.hierarchy.parentField;

    let frontier: string[] = hTable.has(rootId) ? [rootId] : [];
    for (const id of frontier) result.add(id);

    for (let depth = 0; depth < 32 && frontier.length > 0; depth++) {
      const nextFrontier: string[] = [];
      const frontierSet = new Set(frontier);
      for (const rec of hTable.values()) {
        const pid = rec.data[parentField];
        if (typeof pid === "string" && frontierSet.has(pid) && !result.has(rec.id)) {
          result.add(rec.id);
          nextFrontier.push(rec.id);
        }
      }
      frontier = nextFrontier;
    }
    return result;
  }

  private matchesInMemoryFilter(
    model: string,
    data: JsonObj,
    joinedByPath: ReadonlyMap<string, JsonObj> | undefined,
    pred: SearchFilterPredicate
  ): boolean {
    const actual = this.resolveFilterValue(model, data, pred.field, joinedByPath);
    if (pred.op === "subtreeOf") {
      if (actual === undefined || actual === null) return false;
      const hModel = this.findInMemoryHierarchyModelId(model, pred.field);
      if (!hModel) return String(actual) === String(pred.value ?? "");
      const subtree = this.collectSubtreeIds(hModel, String(pred.value ?? ""));
      return subtree.has(String(actual));
    }
    return matchesPredicate(actual, pred);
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

  async upsert(model: string, id: string, nextData: JsonObj): Promise<number> {
    let table = this.tables.get(model);
    if (!table) {
      table = new Map();
      this.tables.set(model, table);
    }
    const existing = table.get(id);
    const plan = this.persistencePlans.get(model);
    if (existing && plan?.monotonicVersionField) {
      const existingVer = existing.data[plan.monotonicVersionField];
      const incomingVer = nextData[plan.monotonicVersionField];
      if (existingVer !== undefined && existingVer !== null) {
        if (incomingVer === undefined || incomingVer === null) {
          return 0;
        }
        const isStale =
          typeof incomingVer === "number" && typeof existingVer === "number"
            ? incomingVer < existingVer
            : String(incomingVer) < String(existingVer);
        if (isStale) {
          return 0;
        }
      }
    }
    const nextVersion = (existing?.version ?? 0) + 1;
    table.set(id, {
      id,
      data: structuredClone(nextData),
      version: nextVersion
    });
    return nextVersion;
  }
}

function matchesPredicate(actual: unknown, pred: Exclude<SearchFilterPredicate, { op: "subtreeOf" }> | SearchFilterPredicate): boolean {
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
      return typeof actual === "string" && typeof pred.value === "string" && Number.isNaN(Number(pred.value))
        ? actual > pred.value
        : Number(actual) > Number(pred.value);
    case "gte":
      return typeof actual === "string" && typeof pred.value === "string" && Number.isNaN(Number(pred.value))
        ? actual >= pred.value
        : Number(actual) >= Number(pred.value);
    case "lt":
      return typeof actual === "string" && typeof pred.value === "string" && Number.isNaN(Number(pred.value))
        ? actual < pred.value
        : Number(actual) < Number(pred.value);
    case "lte":
      return typeof actual === "string" && typeof pred.value === "string" && Number.isNaN(Number(pred.value))
        ? actual <= pred.value
        : Number(actual) <= Number(pred.value);
    case "subtreeOf":
      return String(actual ?? "") === String(pred.value ?? "");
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
