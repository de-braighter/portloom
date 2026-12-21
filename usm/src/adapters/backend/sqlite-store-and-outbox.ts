import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setPathValue } from "../../kernel/delta-projector.js";
import { getPathValue } from "../../kernel/json-logic.js";
import {
  OptimisticLockConflictError,
  type AuditHistoryEntry,
  type AuditWriteContext,
  type EffectMetadata,
  type EffectOutPort,
  type SearchCriteria,
  type SearchPage,
  type StateStorePort,
  type StoredRecord,
  type UnitOfWorkPort
} from "../../kernel/ports.js";
import type {
  ApplicationSkeleton,
  CompiledModelPlan,
  JsonObj,
  StorageChildTablePlan,
  StorageColumnPlan,
  StorageHierarchyPlan,
  StorageTablePlan
} from "../../kernel/skeleton-types.js";
import { generateUuidV7 } from "./runtime-context.js";

function quoteIdent(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier '${ident}'`);
  }
  return `"${ident}"`;
}

export function generateSchemaDdl(skeleton: ApplicationSkeleton): string[] {
  const statements: string[] = [];
  const persistence = skeleton.adapterPlans.persistence ?? {};

  for (const plan of Object.values(persistence)) {
    const colDefs: string[] = [];
    for (const col of plan.columns) {
      const sqlType =
        col.sqlKind === "INTEGER" ? "INTEGER" : col.sqlKind === "REAL" ? "REAL" : "TEXT";
      const pk = col.columnName === plan.idColumn ? " PRIMARY KEY" : "";
      colDefs.push(`${quoteIdent(col.columnName)} ${sqlType}${pk}`);
    }
    colDefs.push(`${quoteIdent(plan.optimisticLockColumn)} INTEGER NOT NULL DEFAULT 1`);
    if (plan.auditColumns) {
      colDefs.push(`"created_at" TEXT NOT NULL`);
      colDefs.push(`"updated_at" TEXT NOT NULL`);
    }
    statements.push(`CREATE TABLE IF NOT EXISTS ${quoteIdent(plan.table)} (${colDefs.join(", ")})`);

    for (const idxCol of plan.indexes ?? []) {
      const idxName = `idx_${plan.table}_${idxCol}`;
      statements.push(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(idxName)} ON ${quoteIdent(plan.table)} (${quoteIdent(idxCol)})`
      );
    }

    for (const ct of plan.childTables) {
      const ctDefs: string[] = [
        `${quoteIdent(ct.foreignKey)} TEXT NOT NULL`,
        `"_row_idx" INTEGER NOT NULL`
      ];
      for (const cCol of ct.columns) {
        const cSqlType =
          cCol.sqlKind === "INTEGER" ? "INTEGER" : cCol.sqlKind === "REAL" ? "REAL" : "TEXT";
        ctDefs.push(`${quoteIdent(cCol.columnName)} ${cSqlType}`);
      }
      ctDefs.push(`PRIMARY KEY (${quoteIdent(ct.foreignKey)}, "_row_idx")`);
      statements.push(`CREATE TABLE IF NOT EXISTS ${quoteIdent(ct.table)} (${ctDefs.join(", ")})`);
    }
  }

  statements.push(
    `CREATE TABLE IF NOT EXISTS "usm_outbox" (
      "id" TEXT PRIMARY KEY,
      "event_name" TEXT NOT NULL,
      "module_id" TEXT NOT NULL,
      "aggregate_model" TEXT NOT NULL,
      "aggregate_id" TEXT NOT NULL,
      "aggregate_version" INTEGER NOT NULL,
      "principal_subject" TEXT NOT NULL,
      "payload_json" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "published_at" TEXT,
      "attempt_count" INTEGER NOT NULL DEFAULT 0,
      "last_error" TEXT,
      "quarantined_at" TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS "usm_audit_log" (
      "id" TEXT PRIMARY KEY,
      "model_id" TEXT NOT NULL,
      "aggregate_id" TEXT NOT NULL,
      "version" INTEGER NOT NULL,
      "intent" TEXT NOT NULL,
      "state" TEXT NOT NULL,
      "principal_subject" TEXT NOT NULL,
      "timestamp" TEXT NOT NULL,
      "diff_json" TEXT NOT NULL,
      "decision_trace_json" TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS "usm_timers" (
      "id" TEXT PRIMARY KEY,
      "module_id" TEXT NOT NULL,
      "model_id" TEXT NOT NULL,
      "aggregate_id" TEXT NOT NULL,
      "state" TEXT NOT NULL,
      "timer_id" TEXT NOT NULL,
      "binding_id" TEXT NOT NULL,
      "due_at" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "cancelled_at" TEXT,
      "fired_at" TEXT,
      "attempt_count" INTEGER NOT NULL DEFAULT 0,
      "last_error" TEXT,
      "quarantined_at" TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS "usm_processed_events" (
      "dedup_key" TEXT PRIMARY KEY,
      "outbox_id" TEXT NOT NULL,
      "target_module" TEXT NOT NULL,
      "binding_id" TEXT NOT NULL,
      "processed_at" TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS "usm_dead_letters" (
      "id" TEXT PRIMARY KEY,
      "source_kind" TEXT NOT NULL,
      "source_id" TEXT NOT NULL,
      "module_id" TEXT NOT NULL,
      "binding_id" TEXT NOT NULL,
      "target_id" TEXT,
      "payload_json" TEXT NOT NULL,
      "error_code" TEXT NOT NULL,
      "error_message" TEXT NOT NULL,
      "attempts" INTEGER NOT NULL,
      "quarantined_at" TEXT NOT NULL,
      "replayed_at" TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS "usm_idempotency_keys" (
      "idempotency_key" TEXT PRIMARY KEY,
      "request_fingerprint" TEXT NOT NULL,
      "status_code" INTEGER NOT NULL,
      "etag_version" INTEGER,
      "response_json" TEXT NOT NULL,
      "created_at" TEXT NOT NULL
    )`
  );

  return statements;
}

export class SqliteUnitOfWorkAdapter implements UnitOfWorkPort {
  private readonly activeTxAls = new AsyncLocalStorage<symbol>();
  private mutexTail: Promise<void> = Promise.resolve();
  private readonly afterCommitHooks: Array<() => Promise<void> | void> = [];
  private runningAfterCommit = false;

  constructor(private readonly db: DatabaseSync) {}

  addAfterCommitHook(hook: () => Promise<void> | void): void {
    this.afterCommitHooks.push(hook);
  }

  isInTransaction(): boolean {
    return this.activeTxAls.getStore() !== undefined;
  }

  async executeAtomically<T>(work: () => Promise<T>): Promise<T> {
    // Reentrant nested call within the exact same async causal execution chain
    if (this.activeTxAls.getStore() !== undefined) {
      return work();
    }

    // Separate concurrent callers serialize strictly FIFO before touching BEGIN IMMEDIATE
    const previous = this.mutexTail;
    let releaseMutex!: () => void;
    this.mutexTail = new Promise<void>((resolve) => {
      releaseMutex = resolve;
    });

    await previous;

    const txToken = Symbol("usm-sqlite-tx");
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    let result!: T;
    try {
      result = await this.activeTxAls.run(txToken, work);
      this.db.exec("COMMIT");
      committed = true;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error if already rolled back
      }
      throw err;
    } finally {
      releaseMutex();
    }
    if (committed && !this.runningAfterCommit && this.afterCommitHooks.length > 0) {
      this.runningAfterCommit = true;
      try {
        for (const hook of this.afterCommitHooks) {
          await hook();
        }
      } finally {
        this.runningAfterCommit = false;
      }
    }
    return result;
  }
}

export class GenericSqliteJsonStoreAdapter implements StateStorePort {
  public readonly executedSqlLog: string[] = [];
  private readonly plans: Readonly<Record<string, StorageTablePlan>>;
  private readonly models: Readonly<Record<string, CompiledModelPlan>>;

  constructor(
    private readonly db: DatabaseSync,
    skeleton: ApplicationSkeleton
  ) {
    this.plans = skeleton.adapterPlans.persistence ?? {};
    this.models = skeleton.models;
    this.verifyDatabaseSchema();
  }

  private verifyDatabaseSchema(): void {
    for (const plan of Object.values(this.plans)) {
      const infoRows = this.db
        .prepare(`PRAGMA table_info(${quoteIdent(plan.table)})`)
        .all() as { name: string }[];
      if (infoRows.length === 0) {
        throw new Error(`Boot DB check failed: table '${plan.table}' does not exist`);
      }
      const existingCols = new Set(infoRows.map((r) => r.name));
      for (const col of plan.columns) {
        if (!existingCols.has(col.columnName)) {
          throw new Error(
            `Boot DB check failed: missing column '${plan.table}.${col.columnName}' for domain field '${plan.modelId}.${col.domainField}'`
          );
        }
      }
      if (!existingCols.has(plan.optimisticLockColumn)) {
        throw new Error(
          `Boot DB check failed: missing optimistic lock column '${plan.table}.${plan.optimisticLockColumn}'`
        );
      }
      for (const ct of plan.childTables) {
        const ctRows = this.db
          .prepare(`PRAGMA table_info(${quoteIdent(ct.table)})`)
          .all() as { name: string }[];
        if (ctRows.length === 0) {
          throw new Error(`Boot DB check failed: child table '${ct.table}' does not exist`);
        }
        const ctCols = new Set(ctRows.map((r) => r.name));
        for (const reqCol of [ct.foreignKey, "_row_idx", ...ct.columns.map((c) => c.columnName)]) {
          if (!ctCols.has(reqCol)) {
            throw new Error(`Boot DB check failed: missing column '${ct.table}.${reqCol}'`);
          }
        }
      }
    }
  }

  async load(
    model: string,
    id: string,
    options?: { readonly asOf?: string }
  ): Promise<StoredRecord | null> {
    const plan = this.requirePlan(model);
    const hasRelations = (plan.relations?.length ?? 0) > 0;
    let sql: string;
    let params: SQLInputValue[];
    if (hasRelations) {
      const built = this.buildRelationSelectAndFromSql(plan, options?.asOf);
      sql = `${built.sql} WHERE ${quoteIdent(plan.table)}.${quoteIdent(plan.idColumn)} = ?`;
      params = [...built.joinParams, id];
    } else {
      sql = `SELECT * FROM ${quoteIdent(plan.table)} WHERE ${quoteIdent(plan.idColumn)} = ?`;
      params = [id];
    }
    this.executedSqlLog.push(sql);
    const row = this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.hydrateRow(plan, row);
  }

  async search(model: string, criteria: SearchCriteria): Promise<SearchPage<StoredRecord>> {
    const plan = this.requirePlan(model);
    const hasRelations = (plan.relations?.length ?? 0) > 0;
    const whereClauses: string[] = [];
    const whereParams: SQLInputValue[] = [];

    for (const filter of criteria.filters ?? []) {
      const clause = this.buildSingleFilterSql(plan, filter, hasRelations, whereParams);
      if (clause) {
        whereClauses.push(clause);
      }
    }

    if (criteria.anyOfFilters !== undefined) {
      if (criteria.anyOfFilters.length === 0) {
        whereClauses.push("1 = 0");
      } else {
        const branchSqls: string[] = [];
        for (const branch of criteria.anyOfFilters) {
          if (branch.length === 0) {
            branchSqls.push("1 = 1");
            continue;
          }
          const bParts: string[] = [];
          for (const pred of branch) {
            const pSql = this.buildSingleFilterSql(plan, pred, hasRelations, whereParams);
            // Fail-closed if an RLS predicate column cannot be resolved
            bParts.push(pSql ?? "1 = 0");
          }
          branchSqls.push(bParts.length === 1 ? bParts[0]! : `(${bParts.join(" AND ")})`);
        }
        whereClauses.push(
          branchSqls.length === 1 ? branchSqls[0]! : `(${branchSqls.join(" OR ")})`
        );
      }
    }

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";
    const joinBuilt = hasRelations
      ? this.buildLeftJoinClauses(plan, criteria.asOf)
      : { sql: "", joinParams: [] as SQLInputValue[] };
    const fromWithJoins = hasRelations
      ? `${quoteIdent(plan.table)}${joinBuilt.sql}`
      : quoteIdent(plan.table);
    const countSql = `SELECT COUNT(*) AS cnt FROM ${fromWithJoins}${whereSql}`;
    this.executedSqlLog.push(countSql);
    const countRow = this.db
      .prepare(countSql)
      .get(...joinBuilt.joinParams, ...whereParams) as { cnt: number };
    const totalCount = Number(countRow.cnt ?? 0);

    const sortDir = criteria.sortDirection === "DESC" ? "DESC" : "ASC";
    const resolvedSort = criteria.sortBy
      ? this.resolveQueryColumn(plan, criteria.sortBy, hasRelations)
      : undefined;
    const defaultSortCol = plan.auditColumns ? "created_at" : plan.idColumn;
    const orderBySql = hasRelations
      ? `${resolvedSort ? resolvedSort.colSql : `${quoteIdent(plan.table)}.${quoteIdent(defaultSortCol)}`} ${sortDir}, ${quoteIdent(plan.table)}.${quoteIdent(plan.idColumn)} ASC`
      : `${resolvedSort ? resolvedSort.colSql : quoteIdent(defaultSortCol)} ${sortDir}`;

    const pageNumber = criteria.pageNumber ?? 0;
    const pageSize = criteria.pageSize ?? 20;
    const offset = pageNumber * pageSize;

    const selectBuilt = hasRelations
      ? this.buildRelationSelectAndFromSql(plan, criteria.asOf)
      : { sql: `SELECT * FROM ${quoteIdent(plan.table)}`, joinParams: [] as SQLInputValue[] };
    const dataSql = `${selectBuilt.sql}${whereSql} ORDER BY ${orderBySql} LIMIT ? OFFSET ?`;
    this.executedSqlLog.push(dataSql);
    const rawRows = this.db
      .prepare(dataSql)
      .all(...selectBuilt.joinParams, ...whereParams, pageSize, offset) as Record<
      string,
      unknown
    >[];

    return {
      pageNumber,
      pageSize,
      totalCount,
      data: rawRows.map((r) => this.hydrateRow(plan, r))
    };
  }

  private buildSingleFilterSql(
    plan: StorageTablePlan,
    filter: NonNullable<SearchCriteria["filters"]>[number],
    hasRelations: boolean,
    params: SQLInputValue[]
  ): string | undefined {
    const resolved = this.resolveQueryColumn(plan, filter.field, hasRelations);
    if (!resolved) return undefined;
    const { colSql, colPlan, ownerModelId, hierarchyTarget } = resolved;

    switch (filter.op) {
      case "eq":
        params.push(this.serializeSqlValue(colPlan, filter.value, ownerModelId));
        return `${colSql} = ?`;
      case "neq":
        params.push(this.serializeSqlValue(colPlan, filter.value, ownerModelId));
        return `${colSql} != ?`;
      case "like":
        params.push(`%${String(filter.value ?? "").toLowerCase()}%`);
        return `LOWER(${colSql}) LIKE ?`;
      case "gt":
        params.push(
          typeof filter.value === "string" && Number.isNaN(Number(filter.value))
            ? filter.value
            : typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
              ? filter.value
              : Number(filter.value)
        );
        return `${colSql} > ?`;
      case "gte":
        params.push(
          typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
            ? filter.value
            : Number(filter.value)
        );
        return `${colSql} >= ?`;
      case "lt":
        params.push(
          typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
            ? filter.value
            : Number(filter.value)
        );
        return `${colSql} < ?`;
      case "lte":
        params.push(
          typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
            ? filter.value
            : Number(filter.value)
        );
        return `${colSql} <= ?`;
      case "in":
        if (!Array.isArray(filter.value)) return "1 = 0";
        if (filter.value.length === 0) return "1 = 0";
        for (const item of filter.value) {
          params.push(this.serializeSqlValue(colPlan, item, ownerModelId));
        }
        return `${colSql} IN (${filter.value.map(() => "?").join(", ")})`;
      case "subtreeOf": {
        if (!hierarchyTarget) {
          params.push(this.serializeSqlValue(colPlan, filter.value, ownerModelId));
          return `${colSql} = ?`;
        }
        const hTable = quoteIdent(hierarchyTarget.table);
        const hId = quoteIdent(hierarchyTarget.idColumn);
        const hParent = quoteIdent(hierarchyTarget.hierarchy.parentColumn);
        params.push(String(filter.value ?? ""));
        return `${colSql} IN (WITH RECURSIVE "_usm_tree"("id", "_depth") AS (SELECT ${hId}, 0 FROM ${hTable} WHERE ${hId} = ? UNION ALL SELECT "_ch".${hId}, "_usm_tree"."_depth" + 1 FROM ${hTable} AS "_ch" JOIN "_usm_tree" ON "_ch".${hParent} = "_usm_tree"."id" WHERE "_usm_tree"."_depth" < 32) SELECT "id" FROM "_usm_tree")`;
      }
    }
  }

  async save(
    model: string,
    id: string,
    expectedVersion: number | null,
    nextData: JsonObj,
    diff: JsonObj,
    audit?: AuditWriteContext
  ): Promise<number> {
    const plan = this.requirePlan(model);
    const nowIso = audit?.timestamp ?? new Date().toISOString();

    if (expectedVersion === null) {
      const colNames: string[] = [];
      const placeholders: string[] = [];
      const values: SQLInputValue[] = [];

      for (const col of plan.columns) {
        colNames.push(quoteIdent(col.columnName));
        placeholders.push("?");
        const rawVal = col.domainField === "id" ? id : getPathValue(nextData, col.sourcePath);
        values.push(this.serializeSqlValue(col, rawVal, model));
      }
      colNames.push(quoteIdent(plan.optimisticLockColumn));
      placeholders.push("?");
      values.push(1);

      if (plan.auditColumns) {
        colNames.push(`"created_at"`, `"updated_at"`);
        placeholders.push("?", "?");
        values.push(nowIso, nowIso);
      }

      const insertSql = `INSERT INTO ${quoteIdent(plan.table)} (${colNames.join(", ")}) VALUES (${placeholders.join(", ")})`;
      this.executedSqlLog.push(insertSql);
      this.db.prepare(insertSql).run(...values);
      for (const ct of plan.childTables) {
        this.replaceChildRows(ct, id, nextData[ct.domainField]);
      }
      if (plan.auditTrail && audit) {
        this.appendAuditEntry(model, id, 1, diff, audit);
      }
      return 1;
    }

    // Diff-based partial SQL UPDATE + optimistic lock check!
    const changedKeys = new Set(Object.keys(diff));
    const assignments: string[] = [];
    const values: SQLInputValue[] = [];

    for (const col of plan.columns) {
      if (col.columnName === plan.idColumn) continue;
      const rootField = col.sourcePath.split(".")[0]!;
      if (!changedKeys.has(col.domainField) && !changedKeys.has(rootField)) continue;
      assignments.push(`${quoteIdent(col.columnName)} = ?`);
      values.push(this.serializeSqlValue(col, getPathValue(nextData, col.sourcePath), model));
    }

    if (plan.auditColumns) {
      assignments.push(`"updated_at" = ?`);
      values.push(nowIso);
    }
    const nextVersion = expectedVersion + 1;
    assignments.push(`${quoteIdent(plan.optimisticLockColumn)} = ?`);
    values.push(nextVersion);

    values.push(id, expectedVersion);

    const updateSql = `UPDATE ${quoteIdent(plan.table)} SET ${assignments.join(", ")} WHERE ${quoteIdent(plan.idColumn)} = ? AND ${quoteIdent(plan.optimisticLockColumn)} = ?`;
    this.executedSqlLog.push(updateSql);
    const res = this.db.prepare(updateSql).run(...values);
    if (Number(res.changes) === 0) {
      throw new OptimisticLockConflictError(model, id, expectedVersion);
    }
    for (const ct of plan.childTables) {
      if (changedKeys.has(ct.domainField)) {
        this.replaceChildRows(ct, id, nextData[ct.domainField]);
      }
    }
    if (plan.auditTrail && audit) {
      this.appendAuditEntry(model, id, nextVersion, diff, audit);
    }
    return nextVersion;
  }

  async loadHistory(model: string, id: string): Promise<readonly AuditHistoryEntry[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM "usm_audit_log" WHERE "model_id" = ? AND "aggregate_id" = ? ORDER BY "version" ASC`
      )
      .all(model, id) as Record<string, unknown>[];
    return rows.map((r) => ({
      version: Number(r["version"]),
      intent: String(r["intent"]),
      state: String(r["state"]),
      principalSubject: String(r["principal_subject"]),
      timestamp: String(r["timestamp"]),
      diff: JSON.parse(String(r["diff_json"])) as JsonObj,
      ...(typeof r["decision_trace_json"] === "string" && r["decision_trace_json"]
        ? { decisionTrace: JSON.parse(r["decision_trace_json"]) }
        : {})
    }));
  }

  async delete(model: string, id: string, expectedVersion: number | null): Promise<boolean> {
    const plan = this.requirePlan(model);
    if (expectedVersion !== null) {
      const existing = await this.load(model, id);
      if (!existing) return false;
      if (existing.version !== expectedVersion) {
        throw new OptimisticLockConflictError(model, id, expectedVersion);
      }
      const sql = `DELETE FROM ${quoteIdent(plan.table)} WHERE ${quoteIdent(plan.idColumn)} = ? AND ${quoteIdent(plan.optimisticLockColumn)} = ?`;
      this.executedSqlLog.push(sql);
      const res = this.db.prepare(sql).run(id, expectedVersion);
      if (Number(res.changes) === 0) {
        throw new OptimisticLockConflictError(model, id, expectedVersion);
      }
      for (const ct of plan.childTables) {
        this.db.prepare(`DELETE FROM ${quoteIdent(ct.table)} WHERE ${quoteIdent(ct.foreignKey)} = ?`).run(id);
      }
      return true;
    }
    const sql = `DELETE FROM ${quoteIdent(plan.table)} WHERE ${quoteIdent(plan.idColumn)} = ?`;
    this.executedSqlLog.push(sql);
    const res = this.db.prepare(sql).run(id);
    if (Number(res.changes) > 0) {
      for (const ct of plan.childTables) {
        this.db.prepare(`DELETE FROM ${quoteIdent(ct.table)} WHERE ${quoteIdent(ct.foreignKey)} = ?`).run(id);
      }
      return true;
    }
    return false;
  }

  async upsert(model: string, id: string, nextData: JsonObj): Promise<number> {
    const plan = this.requirePlan(model);
    const nowIso = new Date().toISOString();
    const colNames: string[] = [];
    const values: SQLInputValue[] = [];
    const updateAssignments: string[] = [];

    for (const col of plan.columns) {
      colNames.push(quoteIdent(col.columnName));
      const rawVal = col.columnName === plan.idColumn ? id : getPathValue(nextData, col.sourcePath);
      values.push(this.serializeSqlValue(col, rawVal, model));
      if (col.columnName !== plan.idColumn) {
        updateAssignments.push(
          `${quoteIdent(col.columnName)} = excluded.${quoteIdent(col.columnName)}`
        );
      }
    }
    colNames.push(quoteIdent(plan.optimisticLockColumn));
    values.push(1);
    updateAssignments.push(
      `${quoteIdent(plan.optimisticLockColumn)} = ${quoteIdent(plan.table)}.${quoteIdent(plan.optimisticLockColumn)} + 1`
    );

    if (plan.auditColumns) {
      colNames.push(`"created_at"`, `"updated_at"`);
      values.push(nowIso, nowIso);
      updateAssignments.push(`"updated_at" = excluded."updated_at"`);
    }

    const placeholders = colNames.map(() => "?").join(", ");
    const monotonicGuardSql = plan.monotonicVersionColumn
      ? ` WHERE ${quoteIdent(plan.table)}.${quoteIdent(plan.monotonicVersionColumn)} IS NULL OR (excluded.${quoteIdent(plan.monotonicVersionColumn)} IS NOT NULL AND excluded.${quoteIdent(plan.monotonicVersionColumn)} >= ${quoteIdent(plan.table)}.${quoteIdent(plan.monotonicVersionColumn)})`
      : "";
    const sql = `INSERT INTO ${quoteIdent(plan.table)} (${colNames.join(", ")}) VALUES (${placeholders}) ON CONFLICT (${quoteIdent(plan.idColumn)}) DO UPDATE SET ${updateAssignments.join(", ")}${monotonicGuardSql} RETURNING ${quoteIdent(plan.optimisticLockColumn)} AS ver`;
    this.executedSqlLog.push(sql);
    const row = this.db.prepare(sql).get(...values) as { readonly ver?: number } | undefined;
    if (!row && plan.monotonicVersionColumn) {
      return 0;
    }
    for (const ct of plan.childTables) {
      this.replaceChildRows(ct, id, nextData[ct.domainField]);
    }
    return Number(row?.ver ?? 1);
  }

  private buildLeftJoinClauses(
    plan: StorageTablePlan,
    asOf?: string
  ): { readonly sql: string; readonly joinParams: SQLInputValue[] } {
    if (!plan.relations || plan.relations.length === 0) {
      return { sql: "", joinParams: [] };
    }
    const parts: string[] = [];
    const joinParams: SQLInputValue[] = [];
    for (const rel of plan.relations) {
      const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
      const alias = quoteIdent(aliasName);
      const leftQual = rel.sourceAlias ? quoteIdent(rel.sourceAlias) : quoteIdent(plan.table);
      const targetPlan = this.plans[rel.targetModelId];
      let onSql = `${leftQual}.${quoteIdent(rel.localColumn)} = ${alias}.${quoteIdent(rel.targetIdColumn)}`;
      if (plan.tenantColumn && targetPlan?.tenantColumn) {
        onSql += ` AND ${quoteIdent(plan.table)}.${quoteIdent(plan.tenantColumn)} = ${alias}.${quoteIdent(targetPlan.tenantColumn)}`;
      }
      if (targetPlan?.temporal) {
        const vf = `${alias}.${quoteIdent(targetPlan.temporal.validFromColumn)}`;
        const vt = `${alias}.${quoteIdent(targetPlan.temporal.validToColumn)}`;
        if (rel.effectiveAtColumn) {
          const effQual = rel.effectiveAtSourceAlias
            ? quoteIdent(rel.effectiveAtSourceAlias)
            : quoteIdent(plan.table);
          const effSql = `${effQual}.${quoteIdent(rel.effectiveAtColumn)}`;
          onSql += ` AND ${vf} <= ${effSql} AND (${vt} IS NULL OR ${vt} = '' OR ${vt} > ${effSql})`;
        } else {
          const effAsOf = asOf ?? new Date().toISOString();
          onSql += ` AND ${vf} <= ? AND (${vt} IS NULL OR ${vt} = '' OR ${vt} > ?)`;
          joinParams.push(effAsOf, effAsOf);
        }
      }
      parts.push(` LEFT JOIN ${quoteIdent(rel.targetTable)} AS ${alias} ON ${onSql}`);
    }
    return { sql: parts.join(""), joinParams };
  }

  private buildRelationSelectAndFromSql(
    plan: StorageTablePlan,
    asOf?: string
  ): { readonly sql: string; readonly joinParams: SQLInputValue[] } {
    const selectCols = [`${quoteIdent(plan.table)}.*`];
    for (const rel of plan.relations ?? []) {
      const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
      const alias = quoteIdent(aliasName);
      const targetPlan = this.plans[rel.targetModelId];
      if (!targetPlan) continue;
      for (const [srcField, localAlias] of Object.entries(rel.hydrateFields)) {
        const targetCol = targetPlan.columnByDomainField[srcField];
        if (!targetCol) continue;
        selectCols.push(
          `${alias}.${quoteIdent(targetCol.columnName)} AS ${quoteIdent(`__hyd__${localAlias}`)}`
        );
      }
    }
    const joins = this.buildLeftJoinClauses(plan, asOf);
    return {
      sql: `SELECT ${selectCols.join(", ")} FROM ${quoteIdent(plan.table)}${joins.sql}`,
      joinParams: joins.joinParams
    };
  }

  private findHierarchyTarget(
    ownerModelId: string,
    domainField: string
  ):
    | {
        readonly table: string;
        readonly idColumn: string;
        readonly hierarchy: StorageHierarchyPlan;
      }
    | undefined {
    const ownerPlan = this.plans[ownerModelId];
    if (!ownerPlan) return undefined;
    if (
      ownerPlan.hierarchy &&
      (domainField === "id" ||
        ownerPlan.columnByDomainField[domainField]?.columnName === ownerPlan.idColumn ||
        domainField === ownerPlan.hierarchy.parentField)
    ) {
      return {
        table: ownerPlan.table,
        idColumn: ownerPlan.idColumn,
        hierarchy: ownerPlan.hierarchy
      };
    }
    for (const rel of ownerPlan.relations ?? []) {
      if (!rel.sourceAlias && rel.localField === domainField) {
        const tgt = this.plans[rel.targetModelId];
        if (tgt?.hierarchy) {
          return { table: tgt.table, idColumn: tgt.idColumn, hierarchy: tgt.hierarchy };
        }
      }
    }
    return undefined;
  }

  private resolveQueryColumn(
    plan: StorageTablePlan,
    fieldExpr: string,
    qualifyBaseTable: boolean
  ):
    | {
        readonly colSql: string;
        readonly colPlan: StorageColumnPlan;
        readonly ownerModelId: string;
        readonly hierarchyTarget?: {
          readonly table: string;
          readonly idColumn: string;
          readonly hierarchy: StorageHierarchyPlan;
        };
      }
    | undefined {
    const direct = plan.columnByDomainField[fieldExpr];
    if (direct) {
      return {
        colSql: qualifyBaseTable
          ? `${quoteIdent(plan.table)}.${quoteIdent(direct.columnName)}`
          : quoteIdent(direct.columnName),
        colPlan: direct,
        ownerModelId: plan.modelId,
        hierarchyTarget: this.findHierarchyTarget(plan.modelId, direct.domainField)
      };
    }

    if (!plan.relations || plan.relations.length === 0) return undefined;

    // 1. Multi-hop or 1-hop relation dotted path: "<relationPath>.<targetField>" (longest prefix match first)
    if (fieldExpr.includes(".")) {
      const sortedRels = [...plan.relations].sort(
        (a, b) => b.relationName.length - a.relationName.length
      );
      for (const rel of sortedRels) {
        const prefix = `${rel.relationName}.`;
        if (!fieldExpr.startsWith(prefix)) continue;
        const targetField = fieldExpr.slice(prefix.length);
        const targetPlan = this.plans[rel.targetModelId];
        const targetCol = targetPlan?.columnByDomainField[targetField];
        if (targetPlan && targetCol) {
          const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
          return {
            colSql: `${quoteIdent(aliasName)}.${quoteIdent(targetCol.columnName)}`,
            colPlan: targetCol,
            ownerModelId: rel.targetModelId,
            hierarchyTarget: this.findHierarchyTarget(rel.targetModelId, targetCol.domainField)
          };
        }
      }
    }

    // 2. Hydrated alias field (e.g. "assigneeTeamId", "assigneeName", "assigneeOrgName")
    for (const rel of plan.relations) {
      const targetPlan = this.plans[rel.targetModelId];
      if (!targetPlan) continue;
      for (const [srcField, localAlias] of Object.entries(rel.hydrateFields)) {
        if (localAlias === fieldExpr) {
          const targetCol = targetPlan.columnByDomainField[srcField];
          if (targetCol) {
            const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
            return {
              colSql: `${quoteIdent(aliasName)}.${quoteIdent(targetCol.columnName)}`,
              colPlan: targetCol,
              ownerModelId: rel.targetModelId,
              hierarchyTarget: this.findHierarchyTarget(rel.targetModelId, targetCol.domainField)
            };
          }
        }
      }
    }

    return undefined;
  }

  private appendAuditEntry(
    model: string,
    id: string,
    version: number,
    diff: JsonObj,
    audit: AuditWriteContext
  ): void {
    this.db
      .prepare(
        `INSERT INTO "usm_audit_log" (
          "id", "model_id", "aggregate_id", "version", "intent",
          "state", "principal_subject", "timestamp", "diff_json", "decision_trace_json"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        generateUuidV7(),
        model,
        id,
        version,
        audit.intent,
        audit.state,
        audit.principalSubject,
        audit.timestamp,
        JSON.stringify(audit.redactedDiff ?? diff),
        audit.decisionTrace ? JSON.stringify(audit.decisionTrace) : null
      );
  }

  private requirePlan(model: string): StorageTablePlan {
    const plan = this.plans[model];
    if (!plan) {
      throw new Error(`No persistence StorageTablePlan configured for model '${model}'`);
    }
    return plan;
  }

  private serializeSqlValue(
    col: StorageColumnPlan,
    val: unknown,
    modelId: string
  ): SQLInputValue {
    if (val === undefined || val === null) return null;
    if (col.sqlKind === "JSON") return JSON.stringify(val);
    const fieldDesc = this.models[modelId]?.fields[col.domainField];
    if (fieldDesc?.type === "boolean" || typeof val === "boolean") {
      return val ? 1 : 0;
    }
    if (typeof val === "number" || typeof val === "string") return val;
    return JSON.stringify(val);
  }

  private hydrateRow(plan: StorageTablePlan, row: Record<string, unknown>): StoredRecord {
    const data: JsonObj = {};
    const modelFields = this.models[plan.modelId]?.fields ?? {};

    for (const col of plan.columns) {
      const raw = row[col.columnName];
      if (raw === null || raw === undefined) continue;
      let parsed: unknown = raw;
      if (col.sqlKind === "JSON" && typeof raw === "string") {
        parsed = JSON.parse(raw);
      } else if (modelFields[col.domainField]?.type === "boolean") {
        parsed = Number(raw) !== 0;
      }
      setPathValue(data, col.sourcePath, parsed);
    }

    const id = String(row[plan.idColumn]);
    const version = Number(row[plan.optimisticLockColumn] ?? 1);
    for (const ct of plan.childTables) {
      data[ct.domainField] = this.loadChildRows(ct, id);
    }
    for (const rel of plan.relations ?? []) {
      const targetModelFields = this.models[rel.targetModelId]?.fields ?? {};
      for (const [srcField, localAlias] of Object.entries(rel.hydrateFields)) {
        const rawHyd = row[`__hyd__${localAlias}`];
        if (rawHyd === null || rawHyd === undefined) continue;
        data[localAlias] =
          targetModelFields[srcField]?.type === "boolean" ? Number(rawHyd) !== 0 : rawHyd;
      }
    }
    return { id, data, version };
  }

  private replaceChildRows(ct: StorageChildTablePlan, parentId: string, rawItems: unknown): void {
    const delSql = `DELETE FROM ${quoteIdent(ct.table)} WHERE ${quoteIdent(ct.foreignKey)} = ?`;
    this.executedSqlLog.push(delSql);
    this.db.prepare(delSql).run(parentId);

    const items = Array.isArray(rawItems) ? (rawItems as readonly JsonObj[]) : [];
    if (items.length === 0) return;

    const colNames = [
      quoteIdent(ct.foreignKey),
      `"_row_idx"`,
      ...ct.columns.map((c) => quoteIdent(c.columnName))
    ];
    const placeholders = colNames.map(() => "?").join(", ");
    const insSql = `INSERT INTO ${quoteIdent(ct.table)} (${colNames.join(", ")}) VALUES (${placeholders})`;
    const stmt = this.db.prepare(insSql);
    const boolSet = new Set(ct.booleanFields);

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx] ?? {};
      const rowVals: SQLInputValue[] = [parentId, idx];
      for (const cCol of ct.columns) {
        const v = getPathValue(item, cCol.sourcePath);
        if (v === undefined || v === null) rowVals.push(null);
        else if (cCol.sqlKind === "JSON") rowVals.push(JSON.stringify(v));
        else if (boolSet.has(cCol.domainField) || typeof v === "boolean") rowVals.push(v ? 1 : 0);
        else if (typeof v === "number" || typeof v === "string") rowVals.push(v);
        else rowVals.push(JSON.stringify(v));
      }
      this.executedSqlLog.push(insSql);
      stmt.run(...rowVals);
    }
  }

  private loadChildRows(ct: StorageChildTablePlan, parentId: string): JsonObj[] {
    const selSql = `SELECT * FROM ${quoteIdent(ct.table)} WHERE ${quoteIdent(ct.foreignKey)} = ? ORDER BY "_row_idx" ASC`;
    this.executedSqlLog.push(selSql);
    const rows = this.db.prepare(selSql).all(parentId) as Record<string, unknown>[];
    const boolSet = new Set(ct.booleanFields);

    return rows.map((r) => {
      const item: JsonObj = {};
      for (const cCol of ct.columns) {
        const raw = r[cCol.columnName];
        if (raw === null || raw === undefined) continue;
        let parsed: unknown = raw;
        if (cCol.sqlKind === "JSON" && typeof raw === "string") parsed = JSON.parse(raw);
        else if (boolSet.has(cCol.domainField)) parsed = Number(raw) !== 0;
        setPathValue(item, cCol.sourcePath, parsed);
      }
      return item;
    });
  }
}

export interface OutboxEntry {
  readonly id: string;
  readonly eventName: string;
  readonly moduleId: string;
  readonly aggregateModel: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly principalSubject: string;
  readonly payload: JsonObj;
  readonly createdAt: string;
}

export class TransactionalOutboxEffectAdapter implements EffectOutPort {
  constructor(private readonly db: DatabaseSync) {}

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (!portId.startsWith("outbox.")) {
      throw new Error(`TransactionalOutboxEffectAdapter only handles 'outbox.*' ports, got '${portId}'`);
    }
    const eventName = portId.slice("outbox.".length);
    const id = generateUuidV7();
    this.db
      .prepare(
        `INSERT INTO "usm_outbox" (
          "id", "event_name", "module_id", "aggregate_model", "aggregate_id",
          "aggregate_version", "principal_subject", "payload_json", "created_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        eventName,
        metadata.moduleId,
        metadata.modelId,
        metadata.aggregateId,
        metadata.version,
        metadata.principalSubject,
        JSON.stringify(payload),
        metadata.timestamp
      );
    return { outboxId: id };
  }

  readPendingOutbox(): OutboxEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM "usm_outbox" WHERE "published_at" IS NULL AND "quarantined_at" IS NULL ORDER BY "created_at" ASC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r["id"]),
      eventName: String(r["event_name"]),
      moduleId: String(r["module_id"]),
      aggregateModel: String(r["aggregate_model"]),
      aggregateId: String(r["aggregate_id"]),
      aggregateVersion: Number(r["aggregate_version"]),
      principalSubject: String(r["principal_subject"]),
      payload: JSON.parse(String(r["payload_json"])) as JsonObj,
      createdAt: String(r["created_at"])
    }));
  }
}
