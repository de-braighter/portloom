import {
  effectiveSchemaType,
  resolveSchemaRef,
  type PortableSchema,
  type RelationalColumnRule,
  type Slice,
  type SpecDocument,
} from "../spec/model.js";
import { resolveProjectionFields } from "../validator/validator.js";
import type { SqlDatabase, SqlDialectKind } from "./dialect.js";
import { requireSafeIdentifier, resolveColumnName, toSnakeCase } from "./filter.js";

export function infrastructureDdl(dialect: SqlDialectKind): string[] {
  const tsType = dialect === "sqlite" ? "TEXT" : "TIMESTAMP";
  const boolType = dialect === "sqlite" ? "INTEGER" : "BOOLEAN";
  return [
    `CREATE TABLE IF NOT EXISTS portloom_outbox (
      event_id VARCHAR(128) PRIMARY KEY,
      channel VARCHAR(128) NOT NULL,
      event_type VARCHAR(255) NOT NULL,
      ordering_key VARCHAR(255),
      correlation_id VARCHAR(255),
      traceparent VARCHAR(255),
      occurred_at ${tsType} NOT NULL,
      payload_type VARCHAR(512),
      payload_json TEXT NOT NULL,
      published ${boolType} NOT NULL DEFAULT FALSE,
      attempts INTEGER NOT NULL DEFAULT 0,
      dead_letter ${boolType} NOT NULL DEFAULT FALSE,
      dead_letter_reason VARCHAR(1024)
    )`,
    `CREATE TABLE IF NOT EXISTS portloom_inbox (
      subscription_id VARCHAR(128) NOT NULL,
      idempotency_key VARCHAR(255) NOT NULL,
      processed_at ${tsType} NOT NULL,
      PRIMARY KEY (subscription_id, idempotency_key)
    )`,
    `CREATE TABLE IF NOT EXISTS portloom_timers (
      timer_id VARCHAR(128) PRIMARY KEY,
      slice_name VARCHAR(128) NOT NULL,
      aggregate_id VARCHAR(255) NOT NULL,
      aggregate_id_type VARCHAR(512),
      timer_name VARCHAR(128) NOT NULL,
      flow_name VARCHAR(128) NOT NULL,
      in_states VARCHAR(1024) NOT NULL,
      due_at ${tsType} NOT NULL,
      repeat_every VARCHAR(64),
      max_occurrences INTEGER,
      occurrences_fired INTEGER NOT NULL DEFAULT 0,
      cancelled ${boolType} NOT NULL DEFAULT FALSE,
      completed ${boolType} NOT NULL DEFAULT FALSE
    )`,
  ];
}

export function sliceDdl(doc: SpecDocument, slice: Slice, dialect: SqlDialectKind): string[] {
  const rel = slice.relational;
  if (!rel) return [];
  const { fields, order } = resolveProjectionFields(doc, slice.model);
  const pkCol = resolveColumnName(rel.columns, rel.primaryKey);
  const rootCols: string[] = [];

  for (const fieldName of order) {
    if (rel.children.has(fieldName)) continue;
    const resolved = derefSchema(doc, fields.get(fieldName));
    if (resolved && effectiveSchemaType(resolved) === "object" && resolved.properties.size > 0) {
      for (const subName of resolved.propertyOrder) {
        const path = `${fieldName}.${subName}`;
        const colName = resolveColumnName(rel.columns, path);
        const rule = rel.columns.get(path);
        rootCols.push(`${colName} ${sqlColumnType(derefSchema(doc, resolved.properties.get(subName)), rule, dialect)}`);
      }
      continue;
    }
    const colName = resolveColumnName(rel.columns, fieldName);
    const rule = rel.columns.get(fieldName);
    let def = `${colName} ${sqlColumnType(resolved, rule, dialect)}`;
    if (colName === pkCol) {
      def += " PRIMARY KEY";
    }
    rootCols.push(def);
  }

  if (rel.optimisticLockEnabled) {
    const lockCol = requireSafeIdentifier(rel.optimisticLockColumn, "optimisticLock");
    rootCols.push(`${lockCol} BIGINT NOT NULL DEFAULT 0`);
  }

  const tableName = requireSafeIdentifier(rel.table, "table");
  const stmts: string[] = [`CREATE TABLE IF NOT EXISTS ${tableName} (${rootCols.join(", ")})`];
  const pkType = sqlColumnType(derefSchema(doc, fields.get(rel.primaryKey)), undefined, dialect);

  for (const childField of rel.childOrder) {
    const child = rel.children.get(childField);
    if (!child) continue;
    const arrSchema = derefSchema(doc, fields.get(childField));
    const itemSchema = derefSchema(doc, arrSchema?.items ?? undefined);
    if (!itemSchema || itemSchema.properties.size === 0) continue;
    const fkCol = requireSafeIdentifier(child.foreignKey, "foreignKey");
    const childTable = requireSafeIdentifier(child.table, "childTable");
    const childCols = [`${fkCol} ${pkType} NOT NULL`];
    for (const propName of itemSchema.propertyOrder) {
      const colName = requireSafeIdentifier(toSnakeCase(propName), "childColumn");
      childCols.push(`${colName} ${sqlColumnType(derefSchema(doc, itemSchema.properties.get(propName)), undefined, dialect)}`);
    }
    stmts.push(`CREATE TABLE IF NOT EXISTS ${childTable} (${childCols.join(", ")})`);
  }

  return stmts;
}

export async function ensureSchema(db: SqlDatabase, doc: SpecDocument): Promise<void> {
  for (const ddl of infrastructureDdl(db.dialect)) {
    await db.exec(ddl);
  }
  for (const slName of doc.extension.sliceOrder) {
    const sl = doc.extension.slices.get(slName);
    if (!sl?.relational) continue;
    for (const ddl of sliceDdl(doc, sl, db.dialect)) {
      await db.exec(ddl);
    }
  }
}

export async function resetTables(db: SqlDatabase, doc: SpecDocument): Promise<void> {
  for (const slName of doc.extension.sliceOrder) {
    const sl = doc.extension.slices.get(slName);
    if (!sl?.relational) continue;
    for (const childField of sl.relational.childOrder) {
      const child = sl.relational.children.get(childField);
      if (child) {
        const safeChild = requireSafeIdentifier(child.table, "childTable");
        await db.exec(`DELETE FROM ${safeChild}`);
      }
    }
    const safeTable = requireSafeIdentifier(sl.relational.table, "table");
    await db.exec(`DELETE FROM ${safeTable}`);
  }
  for (const tbl of ["portloom_timers", "portloom_inbox", "portloom_outbox"]) {
    await db.exec(`DELETE FROM ${tbl}`);
  }
}

function sqlColumnType(
  schema: PortableSchema | null,
  rule: RelationalColumnRule | undefined,
  dialect: SqlDialectKind,
): string {
  if (!schema) return "VARCHAR(255)";
  const kind = effectiveSchemaType(schema);
  if (dialect === "sqlite") {
    if (kind === "integer" || kind === "boolean") return "INTEGER";
    if (kind === "number") return "REAL";
    return "TEXT";
  }
  switch (kind) {
    case "integer":
      return "INTEGER";
    case "boolean":
      return "BOOLEAN";
    case "number":
      return "DOUBLE PRECISION";
    case "string":
      switch (schema.format) {
        case "uuid":
          return "UUID";
        case "decimal": {
          const precision = rule?.precision ?? 19;
          const scale = rule?.scale ?? 2;
          return `DECIMAL(${precision}, ${scale})`;
        }
        case "date-time":
          return "TIMESTAMP";
        case "duration":
          return "VARCHAR(64)";
        default: {
          const length = rule?.length ?? schema.maxLength ?? 255;
          return `VARCHAR(${length})`;
        }
      }
    default:
      return "VARCHAR(255)";
  }
}

function derefSchema(doc: SpecDocument, schema: PortableSchema | undefined): PortableSchema | null {
  if (!schema) return null;
  return schema.ref ? resolveSchemaRef(doc, schema.ref) : schema;
}
