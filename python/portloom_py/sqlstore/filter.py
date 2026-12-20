"""Safe SQL identifier whitelisting and closed-world filter compiler with 1:N EXISTS subqueries."""

from __future__ import annotations

import re
from typing import Any

from .. import core, errors, spec
from .dialect import Dialect

_SAFE_SQL_IDENTIFIER_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")


def require_safe_identifier(identifier: str, kind: str) -> str:
    if not _SAFE_SQL_IDENTIFIER_RE.match(identifier):
        raise errors.field_validation_error("query", kind, f"contains illegal SQL identifier: {identifier}")
    return identifier


def to_snake_case(raw: str) -> str:
    out: list[str] = []
    for idx, ch in enumerate(raw):
        if ch.isupper():
            if idx > 0 and raw[idx - 1] != "_":
                out.append("_")
            out.append(ch.lower())
        else:
            out.append(ch.lower())
    return "".join(out)


def escape_like_pattern(raw: str) -> str:
    return raw.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def resolve_column_name(rules: dict[str, spec.RelationalColumnRule], field_path: str) -> str:
    rule = rules.get(field_path)
    if rule is not None and rule.column.strip():
        return require_safe_identifier(rule.column.strip(), "column")
    return require_safe_identifier(to_snake_case(field_path.replace(".", "_")), "column")


def compile_filters(
    rel: spec.RelationalBinding,
    root_alias: str,
    filters: list[core.FilterComparison],
    dialect: Dialect,
) -> tuple[str, list[Any]]:
    """Compile FilterComparisons into parameterized WHERE SQL including 1:N EXISTS subqueries."""
    if not filters:
        return "", []
    clauses: list[str] = []
    args: list[Any] = []

    def next_ph(val: Any) -> str:
        args.append(val)
        return dialect.placeholder(len(args))

    def build_op(col_ref: str, op: core.FilterOp, val: Any) -> str:
        if op == core.FilterOp.IS_NULL:
            expect_null = val is None or str(val).lower() == "true"
            return f"{col_ref} IS NULL" if expect_null else f"{col_ref} IS NOT NULL"
        if op == core.FilterOp.IN:
            items = list(val) if isinstance(val, (list, tuple)) else []
            if not items:
                return "1 = 0"
            phs = ", ".join(next_ph(it) for it in items)
            return f"{col_ref} IN ({phs})"
        if op == core.FilterOp.EQ:
            return f"{col_ref} = {next_ph(val)}"
        if op == core.FilterOp.NEQ:
            return f"{col_ref} <> {next_ph(val)}"
        if op == core.FilterOp.GT:
            return f"{col_ref} > {next_ph(val)}"
        if op == core.FilterOp.GTE:
            return f"{col_ref} >= {next_ph(val)}"
        if op == core.FilterOp.LT:
            return f"{col_ref} < {next_ph(val)}"
        if op == core.FilterOp.LTE:
            return f"{col_ref} <= {next_ph(val)}"
        if op == core.FilterOp.CONTAINS:
            escaped = escape_like_pattern(str(val))
            return f"{col_ref} LIKE {next_ph(f'%{escaped}%')} ESCAPE '\\'"
        if op == core.FilterOp.CONTAINS_IGNORE_CASE:
            escaped = escape_like_pattern(str(val).lower())
            return f"LOWER({col_ref}) LIKE {next_ph(f'%{escaped}%')} ESCAPE '\\'"
        if op == core.FilterOp.STARTS_WITH:
            escaped = escape_like_pattern(str(val))
            return f"{col_ref} LIKE {next_ph(f'{escaped}%')} ESCAPE '\\'"
        raise errors.field_validation_error("query", "op", f"unsupported filter operator: {op}")

    for filt in filters:
        if "." in filt.field:
            prefix, child_field = filt.field.split(".", 1)
            child = rel.children.get(prefix)
            if child is not None:
                child_col = require_safe_identifier(to_snake_case(child_field), "filterField")
                child_table = require_safe_identifier(child.table, "childTable")
                fk_col = require_safe_identifier(child.foreign_key, "foreignKey")
                pk_col = resolve_column_name(rel.columns, rel.primary_key)
                inner = build_op(f"c.{child_col}", filt.op, filt.value)
                clauses.append(
                    f"EXISTS (SELECT 1 FROM {child_table} c WHERE c.{fk_col} = {root_alias}.{pk_col} AND {inner})"
                )
                continue
        col = resolve_column_name(rel.columns, filt.field)
        clauses.append(build_op(f"{root_alias}.{col}", filt.op, filt.value))

    return " WHERE " + " AND ".join(clauses), args
