"""Automatic DDL generator for infrastructure tables and relational slices."""

from __future__ import annotations

from .. import spec, validator
from .dialect import Dialect, SqlDatabase
from .filter import require_safe_identifier, resolve_column_name, to_snake_case


def infrastructure_ddl(dialect: Dialect) -> list[str]:
    ts_type = "TEXT" if dialect == Dialect.SQLITE else "TIMESTAMP"
    bool_type = "INTEGER" if dialect == Dialect.SQLITE else "BOOLEAN"
    return [
        f"""CREATE TABLE IF NOT EXISTS portloom_outbox (
            event_id VARCHAR(128) PRIMARY KEY,
            channel VARCHAR(128) NOT NULL,
            event_type VARCHAR(255) NOT NULL,
            ordering_key VARCHAR(255),
            correlation_id VARCHAR(255),
            traceparent VARCHAR(255),
            occurred_at {ts_type} NOT NULL,
            payload_type VARCHAR(512),
            payload_json TEXT NOT NULL,
            published {bool_type} NOT NULL DEFAULT FALSE,
            attempts INTEGER NOT NULL DEFAULT 0,
            dead_letter {bool_type} NOT NULL DEFAULT FALSE,
            dead_letter_reason VARCHAR(1024)
        )""",
        f"""CREATE TABLE IF NOT EXISTS portloom_inbox (
            subscription_id VARCHAR(128) NOT NULL,
            idempotency_key VARCHAR(255) NOT NULL,
            processed_at {ts_type} NOT NULL,
            PRIMARY KEY (subscription_id, idempotency_key)
        )""",
        f"""CREATE TABLE IF NOT EXISTS portloom_timers (
            timer_id VARCHAR(128) PRIMARY KEY,
            slice_name VARCHAR(128) NOT NULL,
            aggregate_id VARCHAR(255) NOT NULL,
            aggregate_id_type VARCHAR(512),
            timer_name VARCHAR(128) NOT NULL,
            flow_name VARCHAR(128) NOT NULL,
            in_states VARCHAR(1024) NOT NULL,
            due_at {ts_type} NOT NULL,
            repeat_every VARCHAR(64),
            max_occurrences INTEGER,
            occurrences_fired INTEGER NOT NULL DEFAULT 0,
            cancelled {bool_type} NOT NULL DEFAULT FALSE,
            completed {bool_type} NOT NULL DEFAULT FALSE
        )""",
    ]


def slice_ddl(doc: spec.Document, sl: spec.Slice, dialect: Dialect) -> list[str]:
    if sl.relational is None:
        return []
    rel = sl.relational
    fields, order = validator.resolve_projection_fields(doc, sl.model)
    pk_col = resolve_column_name(rel.columns, rel.primary_key)

    root_cols: list[str] = []
    for field_name in order:
        if field_name in rel.children:
            continue
        resolved = resolve_schema(doc, fields.get(field_name))
        if resolved is not None and resolved.effective_type() == "object" and resolved.properties:
            for sub_name in resolved.property_order or list(resolved.properties.keys()):
                path = f"{field_name}.{sub_name}"
                col_name = resolve_column_name(rel.columns, path)
                rule = rel.columns.get(path)
                sub_type = sql_column_type(resolve_schema(doc, resolved.properties[sub_name]), rule, dialect)
                root_cols.append(f"{col_name} {sub_type}")
            continue
        col_name = resolve_column_name(rel.columns, field_name)
        rule = rel.columns.get(field_name)
        col_def = f"{col_name} {sql_column_type(resolved, rule, dialect)}"
        if col_name == pk_col:
            col_def += " PRIMARY KEY"
        root_cols.append(col_def)

    if rel.optimistic_lock_enabled:
        lock_col = require_safe_identifier(rel.optimistic_lock_column, "optimisticLock")
        root_cols.append(f"{lock_col} BIGINT NOT NULL DEFAULT 0")

    table_name = require_safe_identifier(rel.table, "table")
    stmts = [f"CREATE TABLE IF NOT EXISTS {table_name} ({', '.join(root_cols)})"]

    pk_type = sql_column_type(resolve_schema(doc, fields.get(rel.primary_key)), None, dialect)
    for child_field in rel.child_order:
        child = rel.children[child_field]
        arr_schema = resolve_schema(doc, fields.get(child_field))
        if arr_schema is None or arr_schema.items is None:
            continue
        item_schema = resolve_schema(doc, arr_schema.items)
        if item_schema is None or not item_schema.properties:
            continue
        fk_col = require_safe_identifier(child.foreign_key, "foreignKey")
        child_table = require_safe_identifier(child.table, "childTable")
        child_cols = [f"{fk_col} {pk_type} NOT NULL"]
        for prop_name in item_schema.property_order or list(item_schema.properties.keys()):
            c_name = require_safe_identifier(to_snake_case(prop_name), "childColumn")
            c_type = sql_column_type(resolve_schema(doc, item_schema.properties[prop_name]), None, dialect)
            child_cols.append(f"{c_name} {c_type}")
        stmts.append(f"CREATE TABLE IF NOT EXISTS {child_table} ({', '.join(child_cols)})")
    return stmts


def ensure_schema(db: SqlDatabase, doc: spec.Document) -> None:
    for ddl in infrastructure_ddl(db.dialect):
        db.execute(ddl)
    for sl_name in doc.extension.slice_order:
        sl = doc.extension.slices[sl_name]
        if sl.relational is None:
            continue
        for ddl in slice_ddl(doc, sl, db.dialect):
            db.execute(ddl)


def sql_column_type(
    schema: spec.PortableSchema | None,
    rule: spec.RelationalColumnRule | None,
    dialect: Dialect,
) -> str:
    if schema is None:
        return "VARCHAR(255)"
    eff = schema.effective_type()
    if dialect == Dialect.SQLITE:
        if eff in {"integer", "boolean"}:
            return "INTEGER"
        if eff == "number":
            return "REAL"
        return "TEXT"
    if eff == "integer":
        return "INTEGER"
    if eff == "boolean":
        return "BOOLEAN"
    if eff == "number":
        return "DOUBLE PRECISION"
    if eff == "string":
        if schema.format == "uuid":
            return "UUID"
        if schema.format == "decimal":
            prec = rule.precision if (rule is not None and rule.precision is not None) else 19
            scale = rule.scale if (rule is not None and rule.scale is not None) else 2
            return f"DECIMAL({prec}, {scale})"
        if schema.format == "date-time":
            return "TIMESTAMP"
        if schema.format == "duration":
            return "VARCHAR(64)"
        length = 255
        if rule is not None and rule.length is not None:
            length = rule.length
        elif schema.max_length is not None:
            length = schema.max_length
        return f"VARCHAR({length})"
    return "VARCHAR(255)"


def resolve_schema(doc: spec.Document, schema: spec.PortableSchema | None) -> spec.PortableSchema | None:
    if schema is None:
        return None
    if schema.ref:
        return doc.resolve_schema_ref(schema.ref)
    return schema
