import { formatDecimal } from "../core/decimal.js";
import type { JsonRecord, SearchRequest, SearchResponse, Versioned } from "../core/types.js";
import { createFieldValidationError, createOptimisticLockError } from "../errors/problem.js";
import { isRecord } from "../runtime/mapper.js";
import type { PersistencePort } from "../runtime/ports.js";
import {
  effectiveSchemaType,
  resolveSchemaRef,
  type PortableSchema,
  type RelationalBinding,
  type RelationalChildTable,
  type Slice,
  type SpecDocument,
} from "../spec/model.js";
import { resolveProjectionFields } from "../validator/validator.js";
import { parseSqlBool, parseSqlInt, type SqlDatabase, type SqlRow } from "./dialect.js";
import { compileFilters, requireSafeIdentifier, resolveColumnName, toSnakeCase } from "./filter.js";

interface FieldColMapping {
  fieldName: string;
  subName: string;
  colName: string;
  schema: PortableSchema | null;
  scale: number;
  isValueObject: boolean;
  subSpecs: FieldColMapping[];
}

interface ChildColMapping {
  fieldName: string;
  schema: PortableSchema | null;
  colName: string;
}

interface ChildMeta {
  spec: RelationalChildTable;
  columns: ChildColMapping[];
}

export class SqlPersistenceAdapter implements PersistencePort {
  private readonly db: SqlDatabase;
  private readonly sliceName: string;
  private readonly rel: RelationalBinding;
  private readonly pkColumn: string;
  private readonly rootFields: FieldColMapping[];
  private readonly children: ChildMeta[];
  private readonly sortColumnWhitelist: Map<string, string>;

  public constructor(db: SqlDatabase, doc: SpecDocument, slice: Slice) {
    if (!slice.relational) {
      throw new Error(`slice '${slice.name}' has no relational binding`);
    }
    const rel = slice.relational;
    this.db = db;
    this.sliceName = slice.name;
    this.rel = rel;
    this.pkColumn = resolveColumnName(rel.columns, rel.primaryKey);
    this.rootFields = [];
    this.children = [];
    this.sortColumnWhitelist = new Map();

    const { fields, order } = resolveProjectionFields(doc, slice.model);
    for (const name of order) {
      const schema = derefSchema(doc, fields.get(name));
      const childSpec = rel.children.get(name);
      if (childSpec) {
        const columns: ChildColMapping[] = [];
        const itemSchema = derefSchema(doc, schema?.items ?? undefined);
        if (itemSchema) {
          for (const propName of itemSchema.propertyOrder) {
            columns.push({
              fieldName: propName,
              schema: derefSchema(doc, itemSchema.properties.get(propName)),
              colName: requireSafeIdentifier(toSnakeCase(propName), "childColumn"),
            });
          }
        }
        this.children.push({ spec: childSpec, columns });
        continue;
      }

      if (schema && effectiveSchemaType(schema) === "object" && schema.properties.size > 0) {
        const subSpecs: FieldColMapping[] = [];
        for (const subName of schema.propertyOrder) {
          const path = `${name}.${subName}`;
          const colName = resolveColumnName(rel.columns, path);
          const rule = rel.columns.get(path);
          subSpecs.push({
            fieldName: name,
            subName,
            colName,
            schema: derefSchema(doc, schema.properties.get(subName)),
            scale: rule?.scale ?? 2,
            isValueObject: false,
            subSpecs: [],
          });
          this.sortColumnWhitelist.set(path, colName);
          this.sortColumnWhitelist.set(colName, colName);
          this.sortColumnWhitelist.set(subName, colName);
        }
        this.rootFields.push({
          fieldName: name,
          subName: "",
          colName: "",
          schema,
          scale: 2,
          isValueObject: true,
          subSpecs,
        });
        continue;
      }

      const colName = resolveColumnName(rel.columns, name);
      const rule = rel.columns.get(name);
      this.rootFields.push({
        fieldName: name,
        subName: "",
        colName,
        schema,
        scale: rule?.scale ?? 2,
        isValueObject: false,
        subSpecs: [],
      });
      this.sortColumnWhitelist.set(name, colName);
      this.sortColumnWhitelist.set(colName, colName);
    }

    if (rel.optimisticLockEnabled) {
      const lockCol = requireSafeIdentifier(rel.optimisticLockColumn, "optimisticLock");
      this.sortColumnWhitelist.set(lockCol, lockCol);
    }
  }

  public async insert(entity: JsonRecord): Promise<Versioned> {
    const { cols, args } = this.flattenRoot(entity);
    if (this.rel.optimisticLockEnabled) {
      cols.push(this.rel.optimisticLockColumn);
      args.push(0);
    }
    const phs = cols.map((_, idx) => this.db.placeholder(idx + 1));
    await this.db.exec(
      `INSERT INTO ${this.rel.table} (${cols.join(", ")}) VALUES (${phs.join(", ")})`,
      args,
    );
    await this.insertChildren(String(entity[this.rel.primaryKey]), entity);
    return { value: entity, version: 0 };
  }

  public async readVersioned(id: string): Promise<Versioned | null> {
    const cols = this.rootSelectColumns();
    const rows = await this.db.query(
      `SELECT ${cols.join(", ")} FROM ${this.rel.table} WHERE ${this.pkColumn} = ${this.db.placeholder(1)}`,
      [id],
    );
    const first = rows[0];
    if (!first) return null;
    const versioned = this.decodeRootRow(first);
    await this.populateChildren(String(versioned.value[this.rel.primaryKey]), versioned.value);
    return versioned;
  }

  public async updateVersioned(entity: JsonRecord, expectedVersion: number): Promise<Versioned> {
    const id = String(entity[this.rel.primaryKey]);
    const { cols, args: colArgs } = this.flattenRoot(entity);
    const assignments: string[] = [];
    const args: unknown[] = [];

    for (let i = 0; i < cols.length; i++) {
      const col = cols[i] ?? "";
      if (col === this.pkColumn) continue;
      args.push(colArgs[i]);
      assignments.push(`${col} = ${this.db.placeholder(args.length)}`);
    }

    let sql: string;
    if (this.rel.optimisticLockEnabled) {
      assignments.push(`${this.rel.optimisticLockColumn} = ${this.rel.optimisticLockColumn} + 1`);
      args.push(id);
      const pkPh = this.db.placeholder(args.length);
      args.push(expectedVersion);
      const verPh = this.db.placeholder(args.length);
      sql = `UPDATE ${this.rel.table} SET ${assignments.join(", ")} WHERE ${this.pkColumn} = ${pkPh} AND ${this.rel.optimisticLockColumn} = ${verPh}`;
    } else {
      args.push(id);
      sql = `UPDATE ${this.rel.table} SET ${assignments.join(", ")} WHERE ${this.pkColumn} = ${this.db.placeholder(args.length)}`;
    }

    const res = await this.db.exec(sql, args);
    if (res.rowCount === 0) {
      const existing = await this.readVersioned(id).catch(() => null);
      throw createOptimisticLockError(
        this.sliceName,
        id,
        expectedVersion,
        existing ? existing.version : -1,
      );
    }

    await this.deleteChildren(id);
    await this.insertChildren(id, entity);
    return { value: entity, version: expectedVersion + 1 };
  }

  public async upsert(entity: JsonRecord): Promise<Versioned> {
    const existing = await this.readVersioned(String(entity[this.rel.primaryKey]));
    if (existing) {
      return this.updateVersioned(entity, existing.version);
    }
    return this.insert(entity);
  }

  public async delete(id: string): Promise<void> {
    await this.deleteChildren(id);
    await this.db.exec(
      `DELETE FROM ${this.rel.table} WHERE ${this.pkColumn} = ${this.db.placeholder(1)}`,
      [id],
    );
  }

  public async search(req: SearchRequest): Promise<SearchResponse> {
    const { whereClause, args } = compileFilters(this.rel, "r", req.filters, this.db);
    const countRows = await this.db.query(
      `SELECT COUNT(*) AS total FROM ${this.rel.table} r${whereClause}`,
      args,
    );
    const total = parseSqlInt(countRows[0]?.total ?? 0);

    const aliasedCols = this.rootSelectColumns().map((c) => `r.${c}`);
    let sql = `SELECT ${aliasedCols.join(", ")} FROM ${this.rel.table} r${whereClause}`;
    if (req.sort.length > 0) {
      const orderParts = req.sort.map((sc) => {
        const safeCol = this.sortColumnWhitelist.get(sc.field);
        if (!safeCol) {
          throw createFieldValidationError(
            this.sliceName,
            "sortField",
            `is not an allowed sort field: ${sc.field}`,
          );
        }
        const dir = sc.direction.toUpperCase() === "DESC" ? "DESC" : "ASC";
        return `r.${safeCol} ${dir}`;
      });
      sql += ` ORDER BY ${orderParts.join(", ")}`;
    }

    const queryArgs = [...args, req.size];
    const limitPh = this.db.placeholder(queryArgs.length);
    queryArgs.push(req.page * req.size);
    const offsetPh = this.db.placeholder(queryArgs.length);
    sql += ` LIMIT ${limitPh} OFFSET ${offsetPh}`;

    const rows = await this.db.query(sql, queryArgs);
    const items = rows.map((row) => this.decodeRootRow(row));
    for (const item of items) {
      await this.populateChildren(String(item.value[this.rel.primaryKey]), item.value);
    }
    return { items, page: req.page, size: req.size, totalElements: total };
  }

  private rootSelectColumns(): string[] {
    const cols: string[] = [];
    for (const f of this.rootFields) {
      if (f.isValueObject) {
        for (const sub of f.subSpecs) cols.push(sub.colName);
      } else {
        cols.push(f.colName);
      }
    }
    if (this.rel.optimisticLockEnabled) {
      cols.push(this.rel.optimisticLockColumn);
    }
    return cols;
  }

  private flattenRoot(entity: JsonRecord): { cols: string[]; args: unknown[] } {
    const cols: string[] = [];
    const args: unknown[] = [];
    for (const f of this.rootFields) {
      if (f.isValueObject) {
        const vo = isRecord(entity[f.fieldName]) ? entity[f.fieldName] : null;
        for (const sub of f.subSpecs) {
          cols.push(sub.colName);
          args.push(this.toSqlValue(vo ? (vo as JsonRecord)[sub.subName] : null, sub.schema));
        }
      } else {
        cols.push(f.colName);
        args.push(this.toSqlValue(entity[f.fieldName], f.schema));
      }
    }
    return { cols, args };
  }

  private toSqlValue(value: unknown, schema: PortableSchema | null): unknown {
    if (value === null || value === undefined) return null;
    if (schema && effectiveSchemaType(schema) === "boolean" && typeof value === "boolean") {
      return this.db.boolParam(value);
    }
    return value;
  }

  private decodeRootRow(row: SqlRow): Versioned {
    const entity: JsonRecord = {};
    for (const f of this.rootFields) {
      if (f.isValueObject) {
        const vo: JsonRecord = {};
        for (const sub of f.subSpecs) {
          vo[sub.subName] = decodeSqlValue(row[sub.colName], sub.schema, sub.scale);
        }
        entity[f.fieldName] = vo;
      } else {
        entity[f.fieldName] = decodeSqlValue(row[f.colName], f.schema, f.scale);
      }
    }
    const version = this.rel.optimisticLockEnabled
      ? parseSqlInt(row[this.rel.optimisticLockColumn])
      : 0;
    return { value: entity, version };
  }

  private async insertChildren(parentId: string, entity: JsonRecord): Promise<void> {
    for (const cm of this.children) {
      const items = entity[cm.spec.fieldName];
      if (!Array.isArray(items)) continue;
      for (const rawItem of items) {
        if (!isRecord(rawItem)) continue;
        const cols = [cm.spec.foreignKey];
        const args: unknown[] = [parentId];
        for (const col of cm.columns) {
          cols.push(col.colName);
          args.push(this.toSqlValue(rawItem[col.fieldName], col.schema));
        }
        const phs = cols.map((_, idx) => this.db.placeholder(idx + 1));
        await this.db.exec(
          `INSERT INTO ${cm.spec.table} (${cols.join(", ")}) VALUES (${phs.join(", ")})`,
          args,
        );
      }
    }
  }

  private async deleteChildren(parentId: string): Promise<void> {
    for (const cm of this.children) {
      await this.db.exec(
        `DELETE FROM ${cm.spec.table} WHERE ${cm.spec.foreignKey} = ${this.db.placeholder(1)}`,
        [parentId],
      );
    }
  }

  private async populateChildren(parentId: string, entity: JsonRecord): Promise<void> {
    for (const cm of this.children) {
      const colNames = cm.columns.map((c) => c.colName);
      let sql = `SELECT ${colNames.join(", ")} FROM ${cm.spec.table} WHERE ${cm.spec.foreignKey} = ${this.db.placeholder(1)}`;
      if (cm.spec.orderBy) {
        const orderCol = requireSafeIdentifier(toSnakeCase(cm.spec.orderBy), "orderBy");
        sql += ` ORDER BY ${orderCol} ASC`;
      }
      const rows = await this.db.query(sql, [parentId]);
      entity[cm.spec.fieldName] = rows.map((row) => {
        const item: JsonRecord = {};
        for (const c of cm.columns) {
          item[c.fieldName] = decodeSqlValue(row[c.colName], c.schema, 2);
        }
        return item;
      });
    }
  }
}

function decodeSqlValue(raw: unknown, schema: PortableSchema | null, scale: number): unknown {
  if (raw === null || raw === undefined) return null;
  const value = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : raw;
  if (!schema) return value;
  switch (effectiveSchemaType(schema)) {
    case "integer":
      return parseSqlInt(value);
    case "boolean":
      return parseSqlBool(value);
    case "string":
      if (schema.format === "decimal") {
        try {
          return formatDecimal(value, scale);
        } catch {
          return String(value);
        }
      }
      return String(value);
    default:
      return value;
  }
}

function derefSchema(doc: SpecDocument, schema: PortableSchema | undefined): PortableSchema | null {
  if (!schema) return null;
  return schema.ref ? resolveSchemaRef(doc, schema.ref) : schema;
}
