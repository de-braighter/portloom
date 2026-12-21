import { AsyncLocalStorage } from "node:async_hooks";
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
import type { OutboxEntry } from "./sqlite-store-and-outbox.js";

// Structural interface 100% compatible with `pg.Pool` and `pg.PoolClient`
export interface PgQueryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount: number | null;
}

export interface PgClientLike {
  query<TRow = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[]
  ): Promise<PgQueryResult<TRow>>;
  release(): void;
}

export interface PgPoolLike {
  query<TRow = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[]
  ): Promise<PgQueryResult<TRow>>;
  connect(): Promise<PgClientLike>;
}

function quotePgIdent(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe PostgreSQL identifier '${ident}'`);
  }
  return `"${ident}"`;
}

export function generatePostgresDdl(skeleton: ApplicationSkeleton, schemaName = "public"): string[] {
  const qSchema = quotePgIdent(schemaName);
  const statements: string[] = [];
  const persistence = skeleton.adapterPlans.persistence ?? {};

  for (const plan of Object.values(persistence)) {
    const model = skeleton.models[plan.modelId];
    const colDefs: string[] = [];
    for (const col of plan.columns) {
      const fieldDesc = model?.fields[col.domainField];
      const pgType =
        col.sqlKind === "JSON"
          ? "JSONB"
          : fieldDesc?.type === "boolean"
            ? "BOOLEAN"
            : col.sqlKind === "INTEGER"
              ? "BIGINT"
              : col.sqlKind === "REAL"
                ? "DOUBLE PRECISION"
                : "TEXT";
      const pk = col.columnName === plan.idColumn ? " PRIMARY KEY" : "";
      colDefs.push(`${quotePgIdent(col.columnName)} ${pgType}${pk}`);
    }
    colDefs.push(`${quotePgIdent(plan.optimisticLockColumn)} INTEGER NOT NULL DEFAULT 1`);
    if (plan.auditColumns) {
      colDefs.push(`"created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
      colDefs.push(`"updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    }
    statements.push(
      `CREATE TABLE IF NOT EXISTS ${qSchema}.${quotePgIdent(plan.table)} (${colDefs.join(", ")})`
    );

    for (const idxCol of plan.indexes ?? []) {
      const idxName = `idx_${plan.table}_${idxCol}`;
      statements.push(
        `CREATE INDEX IF NOT EXISTS ${quotePgIdent(idxName)} ON ${qSchema}.${quotePgIdent(plan.table)} (${quotePgIdent(idxCol)})`
      );
    }

    for (const ct of plan.childTables) {
      const boolSet = new Set(ct.booleanFields);
      const ctDefs: string[] = [
        `${quotePgIdent(ct.foreignKey)} TEXT NOT NULL REFERENCES ${qSchema}.${quotePgIdent(plan.table)}(${quotePgIdent(plan.idColumn)}) ON DELETE CASCADE`,
        `"_row_idx" INTEGER NOT NULL`
      ];
      for (const cCol of ct.columns) {
        const pgType =
          cCol.sqlKind === "JSON"
            ? "JSONB"
            : boolSet.has(cCol.domainField)
              ? "BOOLEAN"
              : cCol.sqlKind === "INTEGER"
                ? "BIGINT"
                : cCol.sqlKind === "REAL"
                  ? "DOUBLE PRECISION"
                  : "TEXT";
        ctDefs.push(`${quotePgIdent(cCol.columnName)} ${pgType}`);
      }
      ctDefs.push(`PRIMARY KEY (${quotePgIdent(ct.foreignKey)}, "_row_idx")`);
      statements.push(
        `CREATE TABLE IF NOT EXISTS ${qSchema}.${quotePgIdent(ct.table)} (${ctDefs.join(", ")})`
      );
    }
  }

  statements.push(
    `CREATE TABLE IF NOT EXISTS ${qSchema}."usm_outbox" (
      "id" TEXT PRIMARY KEY,
      "event_name" TEXT NOT NULL,
      "module_id" TEXT NOT NULL,
      "aggregate_model" TEXT NOT NULL,
      "aggregate_id" TEXT NOT NULL,
      "aggregate_version" INTEGER NOT NULL,
      "principal_subject" TEXT NOT NULL,
      "payload" JSONB NOT NULL,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "published_at" TIMESTAMPTZ,
      "attempt_count" INTEGER NOT NULL DEFAULT 0,
      "last_error" TEXT,
      "quarantined_at" TIMESTAMPTZ
    )`
  );

  statements.push(
    `CREATE INDEX IF NOT EXISTS "idx_usm_outbox_pending" ON ${qSchema}."usm_outbox" ("created_at") WHERE "published_at" IS NULL AND "quarantined_at" IS NULL`
  );

  statements.push(
    `CREATE TABLE IF NOT EXISTS ${qSchema}."usm_audit_log" (
      "id" TEXT PRIMARY KEY,
      "model_id" TEXT NOT NULL,
      "aggregate_id" TEXT NOT NULL,
      "version" INTEGER NOT NULL,
      "intent" TEXT NOT NULL,
      "state" TEXT NOT NULL,
      "principal_subject" TEXT NOT NULL,
      "timestamp" TIMESTAMPTZ NOT NULL,
      "diff" JSONB NOT NULL,
      "decision_trace" JSONB
    )`,
    `CREATE TABLE IF NOT EXISTS ${qSchema}."usm_timers" (
      "id" TEXT PRIMARY KEY,
      "module_id" TEXT NOT NULL,
      "model_id" TEXT NOT NULL,
      "aggregate_id" TEXT NOT NULL,
      "state" TEXT NOT NULL,
      "timer_id" TEXT NOT NULL,
      "binding_id" TEXT NOT NULL,
      "due_at" TIMESTAMPTZ NOT NULL,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "cancelled_at" TIMESTAMPTZ,
      "fired_at" TIMESTAMPTZ,
      "attempt_count" INTEGER NOT NULL DEFAULT 0,
      "last_error" TEXT,
      "quarantined_at" TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS "idx_usm_timers_due" ON ${qSchema}."usm_timers" ("due_at") WHERE "fired_at" IS NULL AND "cancelled_at" IS NULL AND "quarantined_at" IS NULL`,
    `CREATE TABLE IF NOT EXISTS ${qSchema}."usm_processed_events" (
      "dedup_key" TEXT PRIMARY KEY,
      "outbox_id" TEXT NOT NULL,
      "target_module" TEXT NOT NULL,
      "binding_id" TEXT NOT NULL,
      "processed_at" TIMESTAMPTZ NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${qSchema}."usm_dead_letters" (
      "id" TEXT PRIMARY KEY,
      "source_kind" TEXT NOT NULL,
      "source_id" TEXT NOT NULL,
      "module_id" TEXT NOT NULL,
      "binding_id" TEXT NOT NULL,
      "target_id" TEXT,
      "payload" JSONB NOT NULL,
      "error_code" TEXT NOT NULL,
      "error_message" TEXT NOT NULL,
      "attempts" INTEGER NOT NULL,
      "quarantined_at" TIMESTAMPTZ NOT NULL,
      "replayed_at" TIMESTAMPTZ
    )`,
    `CREATE TABLE IF NOT EXISTS ${qSchema}."usm_idempotency_keys" (
      "idempotency_key" TEXT PRIMARY KEY,
      "request_fingerprint" TEXT NOT NULL,
      "status_code" INTEGER NOT NULL,
      "etag_version" INTEGER,
      "response" JSONB NOT NULL,
      "created_at" TIMESTAMPTZ NOT NULL
    )`
  );

  return statements;
}

export class PostgresUnitOfWorkAdapter implements UnitOfWorkPort {
  private readonly txClientAls = new AsyncLocalStorage<PgClientLike>();

  constructor(private readonly pool: PgPoolLike) {}

  isInTransaction(): boolean {
    return this.txClientAls.getStore() !== undefined;
  }

  currentClientOrPool(): Pick<PgClientLike, "query"> {
    return this.txClientAls.getStore() ?? this.pool;
  }

  async executeAtomically<T>(work: () => Promise<T>): Promise<T> {
    if (this.txClientAls.getStore()) {
      return work();
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const out = await this.txClientAls.run(client, work);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback error on broken connection
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export class GenericPostgresJsonbStoreAdapter implements StateStorePort {
  public readonly executedSqlLog: { readonly sql: string; readonly values: readonly unknown[] }[] = [];
  private readonly plans: Readonly<Record<string, StorageTablePlan>>;
  private readonly models: Readonly<Record<string, CompiledModelPlan>>;
  private readonly qSchema: string;

  constructor(
    private readonly uow: PostgresUnitOfWorkAdapter,
    skeleton: ApplicationSkeleton,
    private readonly schemaName = "public"
  ) {
    this.plans = skeleton.adapterPlans.persistence ?? {};
    this.models = skeleton.models;
    this.qSchema = quotePgIdent(schemaName);
  }

  async verifyDatabaseSchema(): Promise<void> {
    const exec = this.uow.currentClientOrPool();
    for (const plan of Object.values(this.plans)) {
      const res = await exec.query<{ column_name: string; data_type: string; udt_name: string }>(
        `SELECT column_name, data_type, udt_name
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2`,
        [this.schemaName, plan.table]
      );
      if (res.rows.length === 0) {
        throw new Error(
          `Postgres boot check failed: table '${this.schemaName}.${plan.table}' does not exist`
        );
      }
      const colMap = new Map(res.rows.map((r) => [r.column_name, r]));
      for (const col of plan.columns) {
        const meta = colMap.get(col.columnName);
        if (!meta) {
          throw new Error(
            `Postgres boot check failed: missing column '${plan.table}.${col.columnName}'`
          );
        }
        if (col.sqlKind === "JSON" && meta.udt_name !== "jsonb" && meta.data_type !== "jsonb") {
          throw new Error(
            `Postgres boot check failed: column '${plan.table}.${col.columnName}' must be JSONB, found '${meta.udt_name}'`
          );
        }
      }
      if (!colMap.has(plan.optimisticLockColumn)) {
        throw new Error(
          `Postgres boot check failed: missing optimistic lock column '${plan.table}.${plan.optimisticLockColumn}'`
        );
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
    const values: unknown[] = [];
    let sql: string;
    if (hasRelations) {
      const head = this.buildPgRelationSelectAndFromSql(plan, options?.asOf, values);
      values.push(id);
      sql = `${head} WHERE ${quotePgIdent(plan.table)}.${quotePgIdent(plan.idColumn)} = $${values.length}`;
    } else {
      values.push(id);
      sql = `SELECT * FROM ${this.qSchema}.${quotePgIdent(plan.table)} WHERE ${quotePgIdent(plan.idColumn)} = $1`;
    }
    const res = await this.runQuery(sql, values);
    const row = res.rows[0];
    if (!row) return null;
    const record = this.hydrateRow(plan, row);
    for (const ct of plan.childTables) {
      record.data[ct.domainField] = await this.loadPgChildRows(ct, record.id);
    }
    return record;
  }

  async search(model: string, criteria: SearchCriteria): Promise<SearchPage<StoredRecord>> {
    const plan = this.requirePlan(model);
    const hasRelations = (plan.relations?.length ?? 0) > 0;
    const values: unknown[] = [];
    const joinSql = hasRelations
      ? this.buildPgLeftJoinClauses(plan, criteria.asOf, values)
      : "";
    const whereClauses: string[] = [];

    for (const filter of criteria.filters ?? []) {
      const clause = this.buildSinglePgFilterSql(model, plan, filter, hasRelations, values);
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
            const pSql = this.buildSinglePgFilterSql(model, plan, pred, hasRelations, values);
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
    const fromWithJoins = hasRelations
      ? `${this.qSchema}.${quotePgIdent(plan.table)}${joinSql}`
      : `${this.qSchema}.${quotePgIdent(plan.table)}`;
    const countSql = `SELECT COUNT(*)::int AS cnt FROM ${fromWithJoins}${whereSql}`;
    const countRes = await this.runQuery<{ cnt: number }>(countSql, values);
    const totalCount = Number(countRes.rows[0]?.cnt ?? 0);

    const sortDir = criteria.sortDirection === "DESC" ? "DESC" : "ASC";
    const resolvedSort = criteria.sortBy
      ? this.resolvePgQueryColumn(plan, criteria.sortBy, hasRelations)
      : undefined;
    const defaultSortCol = plan.auditColumns ? "created_at" : plan.idColumn;
    const orderBySql = hasRelations
      ? `${resolvedSort ? resolvedSort.colSql : `${quotePgIdent(plan.table)}.${quotePgIdent(defaultSortCol)}`} ${sortDir}, ${quotePgIdent(plan.table)}.${quotePgIdent(plan.idColumn)} ASC`
      : `${resolvedSort ? resolvedSort.colSql : quotePgIdent(defaultSortCol)} ${sortDir}`;

    const pageNumber = criteria.pageNumber ?? 0;
    const pageSize = criteria.pageSize ?? 20;
    const offset = pageNumber * pageSize;

    const dataValues = [...values, pageSize, offset];
    const limitParam = `$${values.length + 1}`;
    const offsetParam = `$${values.length + 2}`;
    const selectHead = hasRelations
      ? `SELECT ${this.buildPgRelationSelectColumns(plan)} FROM ${fromWithJoins}`
      : `SELECT * FROM ${this.qSchema}.${quotePgIdent(plan.table)}`;
    const dataSql = `${selectHead}${whereSql} ORDER BY ${orderBySql} LIMIT ${limitParam} OFFSET ${offsetParam}`;
    const rowsRes = await this.runQuery(dataSql, dataValues);

    const hydratedList: StoredRecord[] = [];
    for (const r of rowsRes.rows) {
      const rec = this.hydrateRow(plan, r);
      for (const ct of plan.childTables) {
        rec.data[ct.domainField] = await this.loadPgChildRows(ct, rec.id);
      }
      hydratedList.push(rec);
    }

    return {
      pageNumber,
      pageSize,
      totalCount,
      data: hydratedList
    };
  }

  private buildSinglePgFilterSql(
    model: string,
    plan: StorageTablePlan,
    filter: NonNullable<SearchCriteria["filters"]>[number],
    hasRelations: boolean,
    values: unknown[]
  ): string | undefined {
    const resolvedRelOrCol = this.resolvePgQueryColumn(plan, filter.field, hasRelations);

    // Support dotted JSONB path queries (e.g. "items.sku" -> "items" @> '[{"sku": ...}]'::jsonb or "meta"->>'key' = $n)
    if (!resolvedRelOrCol && filter.field.includes(".") && !plan.columnByDomainField[filter.field]) {
      const [rootField, subKey] = filter.field.split(".") as [string, string];
      const jsonCol = plan.columnByDomainField[rootField];
      if (jsonCol && jsonCol.sqlKind === "JSON") {
        const isArrayField = this.models[model]?.fields[rootField]?.type === "array";
        values.push(
          isArrayField
            ? JSON.stringify([{ [subKey]: filter.value }])
            : String(filter.value ?? "")
        );
        const idx = values.length;
        const baseQual = hasRelations ? `${quotePgIdent(plan.table)}.` : "";
        if (isArrayField) {
          return `${baseQual}${quotePgIdent(jsonCol.columnName)} @> $${idx}::jsonb`;
        }
        return `${baseQual}${quotePgIdent(jsonCol.columnName)}->>'${subKey.replace(/[^a-zA-Z0-9_]/g, "")}' = $${idx}`;
      }
    }

    if (!resolvedRelOrCol) return undefined;
    const { colSql, colPlan, ownerModelId, hierarchyTarget } = resolvedRelOrCol;

    switch (filter.op) {
      case "eq":
        values.push(this.serializePgValue(colPlan, filter.value, ownerModelId));
        return `${colSql} = $${values.length}`;
      case "neq":
        values.push(this.serializePgValue(colPlan, filter.value, ownerModelId));
        return `${colSql} != $${values.length}`;
      case "like":
        values.push(`%${String(filter.value ?? "")}%`);
        return `${colSql} ILIKE $${values.length}`;
      case "gt":
        values.push(
          typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
            ? filter.value
            : Number(filter.value)
        );
        return `${colSql} > $${values.length}`;
      case "gte":
        values.push(
          typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
            ? filter.value
            : Number(filter.value)
        );
        return `${colSql} >= $${values.length}`;
      case "lt":
        values.push(
          typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
            ? filter.value
            : Number(filter.value)
        );
        return `${colSql} < $${values.length}`;
      case "lte":
        values.push(
          typeof filter.value === "string" && colPlan.sqlKind === "TEXT"
            ? filter.value
            : Number(filter.value)
        );
        return `${colSql} <= $${values.length}`;
      case "in":
        if (!Array.isArray(filter.value) || filter.value.length === 0) return "1 = 0";
        values.push(filter.value);
        return `${colSql} = ANY($${values.length})`;
      case "subtreeOf": {
        if (!hierarchyTarget) {
          values.push(this.serializePgValue(colPlan, filter.value, ownerModelId));
          return `${colSql} = $${values.length}`;
        }
        const hTable = `${this.qSchema}.${quotePgIdent(hierarchyTarget.table)}`;
        const hId = quotePgIdent(hierarchyTarget.idColumn);
        const hParent = quotePgIdent(hierarchyTarget.hierarchy.parentColumn);
        values.push(String(filter.value ?? ""));
        return `${colSql} IN (WITH RECURSIVE "_usm_tree"("id", "_depth") AS (SELECT ${hId}, 0 FROM ${hTable} WHERE ${hId} = $${values.length} UNION ALL SELECT "_ch".${hId}, "_usm_tree"."_depth" + 1 FROM ${hTable} AS "_ch" JOIN "_usm_tree" ON "_ch".${hParent} = "_usm_tree"."id" WHERE "_usm_tree"."_depth" < 32) SELECT "id" FROM "_usm_tree")`;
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
      const values: unknown[] = [];

      for (const col of plan.columns) {
        colNames.push(quotePgIdent(col.columnName));
        const rawVal = col.domainField === "id" ? id : getPathValue(nextData, col.sourcePath);
        values.push(this.serializePgValue(col, rawVal, model));
        placeholders.push(col.sqlKind === "JSON" ? `$${values.length}::jsonb` : `$${values.length}`);
      }
      colNames.push(quotePgIdent(plan.optimisticLockColumn));
      values.push(1);
      placeholders.push(`$${values.length}`);

      if (plan.auditColumns) {
        colNames.push(`"created_at"`, `"updated_at"`);
        values.push(nowIso, nowIso);
        placeholders.push(`$${values.length - 1}::timestamptz`, `$${values.length}::timestamptz`);
      }

      const insertSql = `INSERT INTO ${this.qSchema}.${quotePgIdent(plan.table)} (${colNames.join(", ")}) VALUES (${placeholders.join(", ")})`;
      await this.runQuery(insertSql, values);
      for (const ct of plan.childTables) {
        await this.replacePgChildRows(ct, id, nextData[ct.domainField]);
      }
      if (plan.auditTrail && audit) {
        await this.appendPgAuditEntry(model, id, 1, diff, audit);
      }
      return 1;
    }

    // Diff-only partial UPDATE with PostgreSQL $n parameters & ::jsonb casts
    const changedKeys = new Set(Object.keys(diff));
    const assignments: string[] = [];
    const values: unknown[] = [];

    for (const col of plan.columns) {
      if (col.columnName === plan.idColumn) continue;
      const rootField = col.sourcePath.split(".")[0]!;
      if (!changedKeys.has(col.domainField) && !changedKeys.has(rootField)) continue;
      values.push(this.serializePgValue(col, getPathValue(nextData, col.sourcePath), model));
      const cast = col.sqlKind === "JSON" ? "::jsonb" : "";
      assignments.push(`${quotePgIdent(col.columnName)} = $${values.length}${cast}`);
    }

    if (plan.auditColumns) {
      values.push(nowIso);
      assignments.push(`"updated_at" = $${values.length}::timestamptz`);
    }
    const nextVersion = expectedVersion + 1;
    values.push(nextVersion);
    assignments.push(`${quotePgIdent(plan.optimisticLockColumn)} = $${values.length}`);

    values.push(id, expectedVersion);
    const idParam = `$${values.length - 1}`;
    const verParam = `$${values.length}`;

    const updateSql = `UPDATE ${this.qSchema}.${quotePgIdent(plan.table)} SET ${assignments.join(", ")} WHERE ${quotePgIdent(plan.idColumn)} = ${idParam} AND ${quotePgIdent(plan.optimisticLockColumn)} = ${verParam}`;
    const res = await this.runQuery(updateSql, values);
    if ((res.rowCount ?? 0) === 0) {
      throw new OptimisticLockConflictError(model, id, expectedVersion);
    }
    for (const ct of plan.childTables) {
      if (changedKeys.has(ct.domainField)) {
        await this.replacePgChildRows(ct, id, nextData[ct.domainField]);
      }
    }
    if (plan.auditTrail && audit) {
      await this.appendPgAuditEntry(model, id, nextVersion, diff, audit);
    }
    return nextVersion;
  }

  async loadHistory(model: string, id: string): Promise<readonly AuditHistoryEntry[]> {
    const res = await this.runQuery<Record<string, unknown>>(
      `SELECT * FROM ${this.qSchema}."usm_audit_log" WHERE "model_id" = $1 AND "aggregate_id" = $2 ORDER BY "version" ASC`,
      [model, id]
    );
    return res.rows.map((r) => ({
      version: Number(r["version"]),
      intent: String(r["intent"]),
      state: String(r["state"]),
      principalSubject: String(r["principal_subject"]),
      timestamp: String(r["timestamp"]),
      diff:
        typeof r["diff"] === "string"
          ? (JSON.parse(r["diff"]) as JsonObj)
          : ((r["diff"] as JsonObj) ?? {}),
      ...(r["decision_trace"]
        ? {
            decisionTrace:
              typeof r["decision_trace"] === "string"
                ? JSON.parse(r["decision_trace"])
                : r["decision_trace"]
          }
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
      const sql = `DELETE FROM ${this.qSchema}.${quotePgIdent(plan.table)} WHERE ${quotePgIdent(plan.idColumn)} = $1 AND ${quotePgIdent(plan.optimisticLockColumn)} = $2`;
      const res = await this.runQuery(sql, [id, expectedVersion]);
      if ((res.rowCount ?? 0) === 0) {
        throw new OptimisticLockConflictError(model, id, expectedVersion);
      }
      for (const ct of plan.childTables) {
        await this.runQuery(
          `DELETE FROM ${this.qSchema}.${quotePgIdent(ct.table)} WHERE ${quotePgIdent(ct.foreignKey)} = $1`,
          [id]
        );
      }
      return true;
    }
    const sql = `DELETE FROM ${this.qSchema}.${quotePgIdent(plan.table)} WHERE ${quotePgIdent(plan.idColumn)} = $1`;
    const res = await this.runQuery(sql, [id]);
    if ((res.rowCount ?? 0) > 0) {
      for (const ct of plan.childTables) {
        await this.runQuery(
          `DELETE FROM ${this.qSchema}.${quotePgIdent(ct.table)} WHERE ${quotePgIdent(ct.foreignKey)} = $1`,
          [id]
        );
      }
      return true;
    }
    return false;
  }

  private async replacePgChildRows(
    ct: StorageChildTablePlan,
    parentId: string,
    rawItems: unknown
  ): Promise<void> {
    await this.runQuery(
      `DELETE FROM ${this.qSchema}.${quotePgIdent(ct.table)} WHERE ${quotePgIdent(ct.foreignKey)} = $1`,
      [parentId]
    );
    const items = Array.isArray(rawItems) ? (rawItems as readonly JsonObj[]) : [];
    const boolSet = new Set(ct.booleanFields);
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx] ?? {};
      const colNames = [
        quotePgIdent(ct.foreignKey),
        `"_row_idx"`,
        ...ct.columns.map((c) => quotePgIdent(c.columnName))
      ];
      const vals: unknown[] = [parentId, idx];
      const phs: string[] = ["$1", "$2"];
      for (const cCol of ct.columns) {
        const v = getPathValue(item, cCol.sourcePath);
        vals.push(
          v === undefined || v === null
            ? null
            : cCol.sqlKind === "JSON"
              ? JSON.stringify(v)
              : boolSet.has(cCol.domainField)
                ? Boolean(v)
                : v
        );
        phs.push(cCol.sqlKind === "JSON" ? `$${vals.length}::jsonb` : `$${vals.length}`);
      }
      await this.runQuery(
        `INSERT INTO ${this.qSchema}.${quotePgIdent(ct.table)} (${colNames.join(", ")}) VALUES (${phs.join(", ")})`,
        vals
      );
    }
  }

  private async loadPgChildRows(ct: StorageChildTablePlan, parentId: string): Promise<JsonObj[]> {
    const res = await this.runQuery<Record<string, unknown>>(
      `SELECT * FROM ${this.qSchema}.${quotePgIdent(ct.table)} WHERE ${quotePgIdent(ct.foreignKey)} = $1 ORDER BY "_row_idx" ASC`,
      [parentId]
    );
    const boolSet = new Set(ct.booleanFields);
    return res.rows.map((r) => {
      const item: JsonObj = {};
      for (const cCol of ct.columns) {
        const raw = r[cCol.columnName];
        if (raw === null || raw === undefined) continue;
        let val: unknown = raw;
        if (cCol.sqlKind === "JSON" && typeof raw === "string") val = JSON.parse(raw);
        else if (boolSet.has(cCol.domainField)) val = Boolean(raw);
        else if ((cCol.sqlKind === "INTEGER" || cCol.sqlKind === "REAL") && typeof raw === "string") {
          val = Number(raw);
        }
        setPathValue(item, cCol.sourcePath, val);
      }
      return item;
    });
  }

  private async appendPgAuditEntry(
    model: string,
    id: string,
    version: number,
    diff: JsonObj,
    audit: AuditWriteContext
  ): Promise<void> {
    await this.runQuery(
      `INSERT INTO ${this.qSchema}."usm_audit_log" (
        "id", "model_id", "aggregate_id", "version", "intent",
        "state", "principal_subject", "timestamp", "diff", "decision_trace"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::jsonb, $10::jsonb)`,
      [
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
      ]
    );
  }

  private async runQuery<TRow = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[]
  ): Promise<PgQueryResult<TRow>> {
    this.executedSqlLog.push({ sql, values: [...values] });
    return this.uow.currentClientOrPool().query<TRow>(sql, values);
  }

  private requirePlan(model: string): StorageTablePlan {
    const plan = this.plans[model];
    if (!plan) throw new Error(`No StorageTablePlan configured for '${model}'`);
    return plan;
  }

  private serializePgValue(col: StorageColumnPlan, val: unknown, modelId: string): unknown {
    if (val === undefined || val === null) return null;
    if (col.sqlKind === "JSON") return JSON.stringify(val);
    const fieldDesc = this.models[modelId]?.fields[col.domainField];
    if (fieldDesc?.type === "boolean") return Boolean(val);
    return val;
  }

  private hydrateRow(plan: StorageTablePlan, row: Record<string, unknown>): StoredRecord {
    const data: JsonObj = {};
    const modelFields = this.models[plan.modelId]?.fields ?? {};

    for (const col of plan.columns) {
      const raw = row[col.columnName];
      if (raw === null || raw === undefined) continue;
      let val: unknown = raw;
      if (col.sqlKind === "JSON" && typeof raw === "string") {
        val = JSON.parse(raw);
      } else if (modelFields[col.domainField]?.type === "boolean") {
        val = Boolean(raw);
      } else if (
        (modelFields[col.domainField]?.type === "number" ||
          modelFields[col.domainField]?.type === "integer") &&
        typeof raw === "string"
      ) {
        val = Number(raw);
      }
      setPathValue(data, col.sourcePath, val);
    }

    for (const rel of plan.relations ?? []) {
      const targetModelFields = this.models[rel.targetModelId]?.fields ?? {};
      for (const [srcField, localAlias] of Object.entries(rel.hydrateFields)) {
        const rawHyd = row[`__hyd__${localAlias}`];
        if (rawHyd === null || rawHyd === undefined) continue;
        const tType = targetModelFields[srcField]?.type;
        data[localAlias] =
          tType === "boolean"
            ? Boolean(rawHyd)
            : (tType === "number" || tType === "integer") && typeof rawHyd === "string"
              ? Number(rawHyd)
              : rawHyd;
      }
    }

    return {
      id: String(row[plan.idColumn]),
      data,
      version: Number(row[plan.optimisticLockColumn] ?? 1)
    };
  }

  async upsert(model: string, id: string, nextData: JsonObj): Promise<number> {
    const plan = this.requirePlan(model);
    const nowIso = new Date().toISOString();
    const colNames: string[] = [];
    const values: unknown[] = [];
    const placeholders: string[] = [];
    const updateAssignments: string[] = [];

    for (const col of plan.columns) {
      colNames.push(quotePgIdent(col.columnName));
      const rawVal = col.columnName === plan.idColumn ? id : getPathValue(nextData, col.sourcePath);
      values.push(this.serializePgValue(col, rawVal, model));
      placeholders.push(
        col.sqlKind === "JSON" ? `$${values.length}::jsonb` : `$${values.length}`
      );
      if (col.columnName !== plan.idColumn) {
        updateAssignments.push(
          `${quotePgIdent(col.columnName)} = EXCLUDED.${quotePgIdent(col.columnName)}`
        );
      }
    }

    colNames.push(quotePgIdent(plan.optimisticLockColumn));
    values.push(1);
    placeholders.push(`$${values.length}`);
    updateAssignments.push(
      `${quotePgIdent(plan.optimisticLockColumn)} = ${quotePgIdent(plan.table)}.${quotePgIdent(plan.optimisticLockColumn)} + 1`
    );

    if (plan.auditColumns) {
      colNames.push(`"created_at"`, `"updated_at"`);
      values.push(nowIso, nowIso);
      placeholders.push(`$${values.length - 1}::timestamptz`, `$${values.length}::timestamptz`);
      updateAssignments.push(`"updated_at" = EXCLUDED."updated_at"`);
    }

    const monotonicGuardSql = plan.monotonicVersionColumn
      ? ` WHERE ${quotePgIdent(plan.table)}.${quotePgIdent(plan.monotonicVersionColumn)} IS NULL OR (EXCLUDED.${quotePgIdent(plan.monotonicVersionColumn)} IS NOT NULL AND EXCLUDED.${quotePgIdent(plan.monotonicVersionColumn)} >= ${quotePgIdent(plan.table)}.${quotePgIdent(plan.monotonicVersionColumn)})`
      : "";
    const sql = `INSERT INTO ${this.qSchema}.${quotePgIdent(plan.table)} (${colNames.join(", ")}) VALUES (${placeholders.join(", ")}) ON CONFLICT (${quotePgIdent(plan.idColumn)}) DO UPDATE SET ${updateAssignments.join(", ")}${monotonicGuardSql} RETURNING ${quotePgIdent(plan.optimisticLockColumn)} AS ver`;
    const res = await this.runQuery<{ ver?: number }>(sql, values);
    if (res.rows.length === 0 && plan.monotonicVersionColumn) {
      return 0;
    }
    for (const ct of plan.childTables) {
      await this.replacePgChildRows(ct, id, nextData[ct.domainField]);
    }
    return Number(res.rows[0]?.ver ?? 1);
  }

  private buildPgLeftJoinClauses(
    plan: StorageTablePlan,
    asOf: string | undefined,
    values: unknown[]
  ): string {
    if (!plan.relations || plan.relations.length === 0) return "";
    const parts: string[] = [];
    for (const rel of plan.relations) {
      const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
      const alias = quotePgIdent(aliasName);
      const leftQual = rel.sourceAlias ? quotePgIdent(rel.sourceAlias) : quotePgIdent(plan.table);
      const targetPlan = this.plans[rel.targetModelId];
      let onSql = `${leftQual}.${quotePgIdent(rel.localColumn)} = ${alias}.${quotePgIdent(rel.targetIdColumn)}`;
      if (plan.tenantColumn && targetPlan?.tenantColumn) {
        onSql += ` AND ${quotePgIdent(plan.table)}.${quotePgIdent(plan.tenantColumn)} = ${alias}.${quotePgIdent(targetPlan.tenantColumn)}`;
      }
      if (targetPlan?.temporal) {
        const vf = `${alias}.${quotePgIdent(targetPlan.temporal.validFromColumn)}`;
        const vt = `${alias}.${quotePgIdent(targetPlan.temporal.validToColumn)}`;
        if (rel.effectiveAtColumn) {
          const effQual = rel.effectiveAtSourceAlias
            ? quotePgIdent(rel.effectiveAtSourceAlias)
            : quotePgIdent(plan.table);
          const effSql = `${effQual}.${quotePgIdent(rel.effectiveAtColumn)}`;
          onSql += ` AND ${vf} <= ${effSql} AND (${vt} IS NULL OR ${vt} = '' OR ${vt} > ${effSql})`;
        } else {
          const effAsOf = asOf ?? new Date().toISOString();
          values.push(effAsOf);
          const pIdx = values.length;
          onSql += ` AND ${vf} <= $${pIdx} AND (${vt} IS NULL OR ${vt} = '' OR ${vt} > $${pIdx})`;
        }
      }
      parts.push(
        ` LEFT JOIN ${this.qSchema}.${quotePgIdent(rel.targetTable)} AS ${alias} ON ${onSql}`
      );
    }
    return parts.join("");
  }

  private buildPgRelationSelectColumns(plan: StorageTablePlan): string {
    const selectCols = [`${quotePgIdent(plan.table)}.*`];
    for (const rel of plan.relations ?? []) {
      const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
      const alias = quotePgIdent(aliasName);
      const targetPlan = this.plans[rel.targetModelId];
      if (!targetPlan) continue;
      for (const [srcField, localAlias] of Object.entries(rel.hydrateFields)) {
        const targetCol = targetPlan.columnByDomainField[srcField];
        if (!targetCol) continue;
        selectCols.push(
          `${alias}.${quotePgIdent(targetCol.columnName)} AS ${quotePgIdent(`__hyd__${localAlias}`)}`
        );
      }
    }
    return selectCols.join(", ");
  }

  private buildPgRelationSelectAndFromSql(
    plan: StorageTablePlan,
    asOf: string | undefined,
    values: unknown[]
  ): string {
    const joinSql = this.buildPgLeftJoinClauses(plan, asOf, values);
    return `SELECT ${this.buildPgRelationSelectColumns(plan)} FROM ${this.qSchema}.${quotePgIdent(plan.table)}${joinSql}`;
  }

  private findPgHierarchyTarget(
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

  private resolvePgQueryColumn(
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
          ? `${quotePgIdent(plan.table)}.${quotePgIdent(direct.columnName)}`
          : quotePgIdent(direct.columnName),
        colPlan: direct,
        ownerModelId: plan.modelId,
        hierarchyTarget: this.findPgHierarchyTarget(plan.modelId, direct.domainField)
      };
    }

    if (!plan.relations || plan.relations.length === 0) return undefined;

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
            colSql: `${quotePgIdent(aliasName)}.${quotePgIdent(targetCol.columnName)}`,
            colPlan: targetCol,
            ownerModelId: rel.targetModelId,
            hierarchyTarget: this.findPgHierarchyTarget(rel.targetModelId, targetCol.domainField)
          };
        }
      }
    }

    for (const rel of plan.relations) {
      const targetPlan = this.plans[rel.targetModelId];
      if (!targetPlan) continue;
      for (const [srcField, localAlias] of Object.entries(rel.hydrateFields)) {
        if (localAlias === fieldExpr) {
          const targetCol = targetPlan.columnByDomainField[srcField];
          if (targetCol) {
            const aliasName = rel.sqlAlias ?? `_rel_${rel.relationName.replace(/\./g, "__")}`;
            return {
              colSql: `${quotePgIdent(aliasName)}.${quotePgIdent(targetCol.columnName)}`,
              colPlan: targetCol,
              ownerModelId: rel.targetModelId,
              hierarchyTarget: this.findPgHierarchyTarget(rel.targetModelId, targetCol.domainField)
            };
          }
        }
      }
    }

    return undefined;
  }
}

export class PostgresTransactionalOutboxAdapter implements EffectOutPort {
  private readonly qSchema: string;

  constructor(
    private readonly uow: PostgresUnitOfWorkAdapter,
    schemaName = "public"
  ) {
    this.qSchema = quotePgIdent(schemaName);
  }

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (!portId.startsWith("outbox.")) {
      throw new Error(`PostgresTransactionalOutboxAdapter handles 'outbox.*', got '${portId}'`);
    }
    const eventName = portId.slice("outbox.".length);
    const id = generateUuidV7();
    await this.uow.currentClientOrPool().query(
      `INSERT INTO ${this.qSchema}."usm_outbox" (
        "id", "event_name", "module_id", "aggregate_model", "aggregate_id",
        "aggregate_version", "principal_subject", "payload", "created_at"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz)`,
      [
        id,
        eventName,
        metadata.moduleId,
        metadata.modelId,
        metadata.aggregateId,
        metadata.version,
        metadata.principalSubject,
        JSON.stringify(payload),
        metadata.timestamp
      ]
    );
    return { outboxId: id };
  }
}

export type OutboxRelaySink = (entry: OutboxEntry) => Promise<void>;

export class PostgresOutboxRelayWorker {
  private readonly qSchema: string;

  constructor(
    private readonly pool: PgPoolLike,
    private readonly sink: OutboxRelaySink,
    schemaName = "public"
  ) {
    this.qSchema = quotePgIdent(schemaName);
  }

  async drainBatch(batchSize = 50): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const claimed = await client.query<Record<string, unknown>>(
        `SELECT *
           FROM ${this.qSchema}."usm_outbox"
          WHERE "published_at" IS NULL
          ORDER BY "created_at" ASC
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [batchSize]
      );

      if (claimed.rows.length === 0) {
        await client.query("COMMIT");
        return 0;
      }

      const deliveredIds: string[] = [];
      for (const row of claimed.rows) {
        const rawPayload = row["payload"];
        const parsedPayload =
          typeof rawPayload === "string"
            ? (JSON.parse(rawPayload) as JsonObj)
            : ((rawPayload as JsonObj) ?? {});
        const entry: OutboxEntry = {
          id: String(row["id"]),
          eventName: String(row["event_name"]),
          moduleId: String(row["module_id"]),
          aggregateModel: String(row["aggregate_model"]),
          aggregateId: String(row["aggregate_id"]),
          aggregateVersion: Number(row["aggregate_version"]),
          principalSubject: String(row["principal_subject"]),
          payload: parsedPayload,
          createdAt: String(row["created_at"])
        };
        await this.sink(entry);
        deliveredIds.push(entry.id);
      }

      await client.query(
        `UPDATE ${this.qSchema}."usm_outbox"
            SET "published_at" = NOW()
          WHERE "id" = ANY($1)`,
        [deliveredIds]
      );
      await client.query("COMMIT");
      return deliveredIds.length;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
