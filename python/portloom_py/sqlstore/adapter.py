"""Spec-driven relational PersistenceAdapter supporting flattened VOs, 1:N children, and optimistic locking."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .. import core, errors, spec, validator
from .ddl import resolve_schema
from .dialect import SqlDatabase, parse_bool
from .filter import compile_filters, require_safe_identifier, resolve_column_name, to_snake_case


@dataclass(slots=True)
class _FieldColMapping:
    field_name: str
    sub_name: str = ""
    col_name: str = ""
    schema: spec.PortableSchema | None = None
    scale: int = 2
    is_vo: bool = False
    vo_subs: list[_FieldColMapping] = field(default_factory=list)


@dataclass(slots=True)
class _ChildColMapping:
    field_name: str
    schema: spec.PortableSchema | None
    col_name: str


@dataclass(slots=True)
class _ChildMeta:
    spec_def: spec.RelationalChildTable
    columns: list[_ChildColMapping]


class SqlPersistenceAdapter:
    """Implements runtime.PersistencePort directly from the slice's relational binding AST."""

    def __init__(self, db: SqlDatabase, doc: spec.Document, sl: spec.Slice) -> None:
        if sl.relational is None:
            raise ValueError(f"slice '{sl.name}' has no relational binding")
        self._db = db
        self._dialect = db.dialect
        self._slice_name = sl.name
        self._rel = sl.relational
        self._pk_col = resolve_column_name(self._rel.columns, self._rel.primary_key)
        self._root_fields: list[_FieldColMapping] = []
        self._children: list[_ChildMeta] = []
        self._sort_whitelist: dict[str, str] = {}

        fields, order = validator.resolve_projection_fields(doc, sl.model)
        for name in order:
            fs = resolve_schema(doc, fields.get(name))
            child_spec = self._rel.children.get(name)
            if child_spec is not None:
                cols: list[_ChildColMapping] = []
                if fs is not None and fs.items is not None:
                    item_schema = resolve_schema(doc, fs.items)
                    if item_schema is not None:
                        for prop_name in item_schema.property_order or list(item_schema.properties.keys()):
                            c_name = require_safe_identifier(to_snake_case(prop_name), "childColumn")
                            cols.append(
                                _ChildColMapping(
                                    field_name=prop_name,
                                    schema=resolve_schema(doc, item_schema.properties[prop_name]),
                                    col_name=c_name,
                                )
                            )
                self._children.append(_ChildMeta(spec_def=child_spec, columns=cols))
                continue

            if fs is not None and fs.effective_type() == "object" and fs.properties:
                subs: list[_FieldColMapping] = []
                for sub_name in fs.property_order or list(fs.properties.keys()):
                    path = f"{name}.{sub_name}"
                    col_name = resolve_column_name(self._rel.columns, path)
                    rule = self._rel.columns.get(path)
                    scale = rule.scale if (rule is not None and rule.scale is not None) else 2
                    subs.append(
                        _FieldColMapping(
                            field_name=name,
                            sub_name=sub_name,
                            col_name=col_name,
                            schema=resolve_schema(doc, fs.properties[sub_name]),
                            scale=scale,
                        )
                    )
                    self._sort_whitelist[path] = col_name
                    self._sort_whitelist[col_name] = col_name
                    self._sort_whitelist[sub_name] = col_name
                self._root_fields.append(_FieldColMapping(field_name=name, schema=fs, is_vo=True, vo_subs=subs))
                continue

            col_name = resolve_column_name(self._rel.columns, name)
            rule = self._rel.columns.get(name)
            scale = rule.scale if (rule is not None and rule.scale is not None) else 2
            self._root_fields.append(
                _FieldColMapping(field_name=name, col_name=col_name, schema=fs, scale=scale)
            )
            self._sort_whitelist[name] = col_name
            self._sort_whitelist[col_name] = col_name

        if self._rel.optimistic_lock_enabled:
            lock_col = require_safe_identifier(self._rel.optimistic_lock_column, "optimisticLock")
            self._sort_whitelist[lock_col] = lock_col

    def insert(self, entity: dict[str, Any]) -> core.Versioned:
        col_names, args = self._flatten_root(entity)
        if self._rel.optimistic_lock_enabled:
            col_names.append(self._rel.optimistic_lock_column)
            args.append(0)
        phs = ", ".join(self._dialect.placeholder(i + 1) for i in range(len(col_names)))
        query = f"INSERT INTO {self._rel.table} ({', '.join(col_names)}) VALUES ({phs})"
        self._db.execute(query, args)
        entity_id = str(entity[self._rel.primary_key])
        self._insert_children(entity_id, entity)
        return core.Versioned(value=entity, version=0)

    def read_versioned(self, entity_id: str) -> core.Versioned | None:
        select_cols = self._root_select_columns()
        query = (
            f"SELECT {', '.join(select_cols)} FROM {self._rel.table} "
            f"WHERE {self._pk_col} = {self._dialect.placeholder(1)}"
        )
        row = self._db.query_one(query, [entity_id])
        if row is None:
            return None
        versioned = self._decode_root_row(row)
        self._populate_children(str(versioned.value[self._rel.primary_key]), versioned.value)
        return versioned

    def update_versioned(self, entity: dict[str, Any], expected_version: int) -> core.Versioned:
        entity_id = str(entity[self._rel.primary_key])
        col_names, col_args = self._flatten_root(entity)
        assignments: list[str] = []
        args: list[Any] = []
        for col, val in zip(col_names, col_args):
            if col == self._pk_col:
                continue
            args.append(val)
            assignments.append(f"{col} = {self._dialect.placeholder(len(args))}")

        if self._rel.optimistic_lock_enabled:
            lock_col = self._rel.optimistic_lock_column
            assignments.append(f"{lock_col} = {lock_col} + 1")
            args.append(entity_id)
            pk_ph = self._dialect.placeholder(len(args))
            args.append(expected_version)
            ver_ph = self._dialect.placeholder(len(args))
            query = (
                f"UPDATE {self._rel.table} SET {', '.join(assignments)} "
                f"WHERE {self._pk_col} = {pk_ph} AND {lock_col} = {ver_ph}"
            )
        else:
            args.append(entity_id)
            query = (
                f"UPDATE {self._rel.table} SET {', '.join(assignments)} "
                f"WHERE {self._pk_col} = {self._dialect.placeholder(len(args))}"
            )

        affected = self._db.execute(query, args)
        if affected == 0:
            existing = self.read_versioned(entity_id)
            actual = existing.version if existing is not None else -1
            raise errors.optimistic_lock_error(self._slice_name, entity_id, expected_version, actual)
        self._delete_children(entity_id)
        self._insert_children(entity_id, entity)
        return core.Versioned(value=entity, version=expected_version + 1)

    def upsert(self, entity: dict[str, Any]) -> core.Versioned:
        entity_id = str(entity[self._rel.primary_key])
        existing = self.read_versioned(entity_id)
        if existing is not None:
            return self.update_versioned(entity, existing.version)
        return self.insert(entity)

    def delete(self, entity_id: str) -> None:
        self._delete_children(entity_id)
        query = f"DELETE FROM {self._rel.table} WHERE {self._pk_col} = {self._dialect.placeholder(1)}"
        self._db.execute(query, [entity_id])

    def search(self, req: core.SearchRequest) -> core.SearchResponse:
        where_clause, args = compile_filters(self._rel, "r", req.filters, self._dialect)
        count_sql = f"SELECT COUNT(*) FROM {self._rel.table} r{where_clause}"
        count_row = self._db.query_one(count_sql, args)
        total = int(count_row[0]) if count_row else 0

        aliased = ", ".join(f"r.{c}" for c in self._root_select_columns())
        sql = f"SELECT {aliased} FROM {self._rel.table} r{where_clause}"

        if req.sort:
            order_parts: list[str] = []
            for sc in req.sort:
                safe_col = self._sort_whitelist.get(sc.field)
                if safe_col is None:
                    raise errors.field_validation_error(
                        self._slice_name,
                        "sortField",
                        f"is not an allowed sort field: {sc.field}",
                    )
                direction = "DESC" if sc.direction.upper() == "DESC" else "ASC"
                order_parts.append(f"r.{safe_col} {direction}")
            sql += " ORDER BY " + ", ".join(order_parts)

        query_args = list(args)
        query_args.append(req.size)
        limit_ph = self._dialect.placeholder(len(query_args))
        query_args.append(req.page * req.size)
        offset_ph = self._dialect.placeholder(len(query_args))
        sql += f" LIMIT {limit_ph} OFFSET {offset_ph}"

        rows = self._db.query_all(sql, query_args)
        items = [self._decode_root_row(row) for row in rows]
        for entry in items:
            self._populate_children(str(entry.value[self._rel.primary_key]), entry.value)
        return core.SearchResponse(items=items, page=req.page, size=req.size, total_elements=total)

    def _root_select_columns(self) -> list[str]:
        cols: list[str] = []
        for f in self._root_fields:
            if f.is_vo:
                cols.extend(sub.col_name for sub in f.vo_subs)
            else:
                cols.append(f.col_name)
        if self._rel.optimistic_lock_enabled:
            cols.append(self._rel.optimistic_lock_column)
        return cols

    def _flatten_root(self, entity: dict[str, Any]) -> tuple[list[str], list[Any]]:
        cols: list[str] = []
        args: list[Any] = []
        for f in self._root_fields:
            if f.is_vo:
                vo = entity.get(f.field_name) if isinstance(entity.get(f.field_name), dict) else {}
                for sub in f.vo_subs:
                    cols.append(sub.col_name)
                    args.append(self._to_sql_value(vo.get(sub.sub_name), sub.schema))
            else:
                cols.append(f.col_name)
                args.append(self._to_sql_value(entity.get(f.field_name), f.schema))
        return cols, args

    def _to_sql_value(self, val: Any, schema: spec.PortableSchema | None) -> Any:
        if val is None:
            return None
        if schema is not None and schema.effective_type() == "boolean" and isinstance(val, bool):
            return self._dialect.bool_param(val)
        return val

    def _insert_children(self, parent_id: str, entity: dict[str, Any]) -> None:
        for cm in self._children:
            items = entity.get(cm.spec_def.field_name)
            if not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, dict):
                    continue
                cols = [cm.spec_def.foreign_key]
                args: list[Any] = [parent_id]
                for c in cm.columns:
                    cols.append(c.col_name)
                    args.append(self._to_sql_value(item.get(c.field_name), c.schema))
                phs = ", ".join(self._dialect.placeholder(i + 1) for i in range(len(cols)))
                query = f"INSERT INTO {cm.spec_def.table} ({', '.join(cols)}) VALUES ({phs})"
                self._db.execute(query, args)

    def _delete_children(self, parent_id: str) -> None:
        for cm in self._children:
            query = (
                f"DELETE FROM {cm.spec_def.table} "
                f"WHERE {cm.spec_def.foreign_key} = {self._dialect.placeholder(1)}"
            )
            self._db.execute(query, [parent_id])

    def _decode_root_row(self, row: tuple[Any, ...]) -> core.Versioned:
        entity: dict[str, Any] = {}
        idx = 0
        for f in self._root_fields:
            if f.is_vo:
                vo: dict[str, Any] = {}
                for sub in f.vo_subs:
                    vo[sub.sub_name] = _decode_sql_value(row[idx], sub.schema, sub.scale)
                    idx += 1
                entity[f.field_name] = vo
            else:
                entity[f.field_name] = _decode_sql_value(row[idx], f.schema, f.scale)
                idx += 1
        version = int(row[idx]) if self._rel.optimistic_lock_enabled else 0
        return core.Versioned(value=entity, version=version)

    def _populate_children(self, parent_id: str, entity: dict[str, Any]) -> None:
        for cm in self._children:
            col_names = ", ".join(c.col_name for c in cm.columns)
            query = (
                f"SELECT {col_names} FROM {cm.spec_def.table} "
                f"WHERE {cm.spec_def.foreign_key} = {self._dialect.placeholder(1)}"
            )
            if cm.spec_def.order_by:
                ord_col = require_safe_identifier(to_snake_case(cm.spec_def.order_by), "orderBy")
                query += f" ORDER BY {ord_col} ASC"
            rows = self._db.query_all(query, [parent_id])
            items: list[dict[str, Any]] = []
            for row in rows:
                items.append(
                    {
                        col.field_name: _decode_sql_value(row[i], col.schema, 2)
                        for i, col in enumerate(cm.columns)
                    }
                )
            entity[cm.spec_def.field_name] = items


def _decode_sql_value(raw: Any, schema: spec.PortableSchema | None, scale: int) -> Any:
    if raw is None:
        return None
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", errors="replace")
    if schema is None:
        return raw
    eff = schema.effective_type()
    if eff == "integer":
        return int(raw)
    if eff == "boolean":
        return parse_bool(raw)
    if eff == "string":
        if schema.format == "decimal":
            try:
                return core.format_decimal(raw, scale)
            except ValueError:
                return str(raw)
        return str(raw)
    return raw
