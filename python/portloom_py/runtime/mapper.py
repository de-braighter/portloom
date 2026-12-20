"""Projection mappers converting between wire DTOs, domain aggregates, events, and RPC payloads."""

from __future__ import annotations

import copy
from typing import Any

from .. import spec
from .hooks import HookRegistry


def _is_mapped_from_wire(sl: spec.Slice, field_name: str) -> bool:
    rule = sl.model.map.get(field_name)
    if rule is None or rule.ignore:
        return False
    return bool(rule.converter_hook or rule.from_path or rule.fields)


def server_owned_fields(sl: spec.Slice) -> set[str]:
    """Return all server-owned fields for a slice that wire input must never set or overwrite."""
    owned: set[str] = set()
    if sl.key:
        owned.add(sl.key)
    if sl.state is not None and sl.state.field:
        owned.add(sl.state.field)
    for k in sl.model.add_fields:
        if not _is_mapped_from_wire(sl, k):
            owned.add(k)
    if sl.relational is not None:
        if sl.relational.optimistic_lock_column:
            owned.add(sl.relational.optimistic_lock_column)
        if sl.relational.optimistic_lock_enabled:
            owned.add("version")
    if sl.document is not None and sl.document.optimistic_lock:
        owned.add("version")
    return owned


def map_wire_to_domain(
    sl: spec.Slice,
    hooks: HookRegistry,
    input_data: dict[str, Any] | None,
    defaults: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Project incoming wire DTO fields onto a slice's domain aggregate map."""
    out: dict[str, Any] = {}
    src = input_data or {}
    excluded = set(sl.model.exclude)
    owned = server_owned_fields(sl)
    for k, v in src.items():
        if k not in excluded and k not in owned and k not in sl.model.add_fields:
            out[k] = copy.deepcopy(v)

    for target, rule in sl.model.map.items():
        if rule.ignore or target in owned:
            continue
        if rule.converter_hook:
            conv = hooks.converter(rule.converter_hook)
            if conv is None:
                raise ValueError(f"missing converter hook '{rule.converter_hook}' for target field '{target}'")
            fields_map: dict[str, Any] = {}
            if rule.fields:
                for f_name in rule.fields:
                    fields_map[f_name] = read_path(src, f_name)
            elif rule.from_path:
                fields_map[rule.from_path] = read_path(src, rule.from_path)
            else:
                fields_map[target] = read_path(src, target)
            out[target] = conv.to_right(fields_map)
        elif rule.from_path:
            val = read_path(src, rule.from_path)
            if val is not None:
                out[target] = copy.deepcopy(val)
            elif rule.default_value is not None:
                out[target] = copy.deepcopy(rule.default_value)
        elif rule.default_value is not None and target not in out:
            out[target] = copy.deepcopy(rule.default_value)

    if defaults:
        for k, v in defaults.items():
            out[k] = copy.deepcopy(v)
    return out


def map_domain_to_wire(
    doc: spec.Document,
    sl: spec.Slice,
    hooks: HookRegistry,
    domain: dict[str, Any] | None,
    response_schema_ref: str = "",
) -> dict[str, Any] | None:
    """Project a domain aggregate back to its public wire DTO schema."""
    if domain is None:
        return None
    schema_ref = response_schema_ref or sl.model.from_schema
    wire_schema = doc.resolve_schema_ref(schema_ref)

    reverse_values: dict[str, Any] = {}
    for target, rule in sl.model.map.items():
        if rule.ignore or not rule.converter_hook:
            continue
        conv = hooks.converter(rule.converter_hook)
        if conv is None:
            raise ValueError(f"missing reverse converter hook '{rule.converter_hook}' for field '{target}'")
        val = domain.get(target)
        if isinstance(val, dict):
            reverse_values.update(conv.to_left(val))

    out: dict[str, Any] = {}
    if wire_schema is not None and wire_schema.properties:
        for prop_name in wire_schema.property_order or list(wire_schema.properties.keys()):
            if prop_name in reverse_values:
                out[prop_name] = copy.deepcopy(reverse_values[prop_name])
            elif prop_name in domain:
                out[prop_name] = copy.deepcopy(domain[prop_name])
        return out

    internal_fields = set(sl.model.add_fields.keys())
    for k, v in domain.items():
        if k not in internal_fields:
            out[k] = copy.deepcopy(v)
    for k, v in reverse_values.items():
        out[k] = copy.deepcopy(v)
    return out


def map_projection_by_schema(
    doc: spec.Document,
    schema_ref: str,
    source: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """Project a domain map into a target DTO schema honoring x-portloom.from annotations."""
    if source is None:
        return None
    if not schema_ref:
        return copy.deepcopy(source)
    schema = doc.resolve_schema_ref(schema_ref)
    if schema is None or not schema.properties:
        return copy.deepcopy(source)
    out: dict[str, Any] = {}
    for prop_name, prop_schema in schema.properties.items():
        src_path = prop_schema.from_path or prop_name
        val = read_path(source, src_path)
        if val is not None:
            out[prop_name] = copy.deepcopy(val)
    return out


def read_path(root: dict[str, Any] | None, path: str) -> Any:
    if not root or not path:
        return None
    curr: Any = root
    for seg in path.split("."):
        if not isinstance(curr, dict):
            return None
        curr = curr.get(seg)
    return curr
