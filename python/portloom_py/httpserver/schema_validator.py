"""OpenAPI 3.1 / JSON Schema Draft 2020-12 request and path parameter validator."""

from __future__ import annotations

import json
import math
import re
import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from .. import core, errors, spec

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def validate_path_params(op: spec.PathOperation, path_values: dict[str, str]) -> None:
    for name, schema in op.path_param_schemas.items():
        val = path_values.get(name, "")
        if not val:
            continue
        if schema.format == "uuid":
            try:
                uuid.UUID(val)
            except ValueError as exc:
                raise errors.field_validation_error(op.operation_id, name, "must be a valid UUID") from exc
        elif schema.effective_type() == "integer":
            try:
                int(val)
            except ValueError as exc:
                raise errors.field_validation_error(op.operation_id, name, "must be an integer") from exc


def validate_request_body(
    doc: spec.Document,
    op: spec.PathOperation,
    is_search: bool,
    body: Any,
) -> None:
    if not op.request_schema_ref:
        return
    if body is None:
        if op.request_required:
            raise errors.field_validation_error(op.operation_id, "body", "request body is required")
        return
    target = body
    if is_search and isinstance(body, dict) and isinstance(body.get("filters"), dict):
        target = body["filters"]
    schema = doc.resolve_schema_ref(op.request_schema_ref)
    if schema is None:
        return
    _validate_value(doc, op.operation_id, "$", target, schema)


def _validate_value(
    doc: spec.Document,
    scope: str,
    path: str,
    value: Any,
    raw_schema: spec.PortableSchema | None,
) -> None:
    schema = doc.resolve_schema_ref(raw_schema.ref) if (raw_schema and raw_schema.ref) else raw_schema
    if schema is None:
        return
    if value is None:
        if schema.nullable:
            return
        raise errors.field_validation_error(scope, path, "must not be null")

    eff = schema.effective_type()
    if eff == "object":
        if not isinstance(value, dict):
            raise errors.field_validation_error(scope, path, "must be a JSON object")
        _validate_object(doc, scope, path, value, schema)
    elif eff == "array":
        if not isinstance(value, list):
            raise errors.field_validation_error(scope, path, "must be a JSON array")
        _validate_array(doc, scope, path, value, schema)
    elif eff == "string":
        if not isinstance(value, str):
            raise errors.field_validation_error(scope, path, "must be a string")
        _validate_string(scope, path, value, schema)
    elif eff == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            if isinstance(value, float) and math.isfinite(value) and value.is_integer():
                num = Decimal(int(value))
            else:
                raise errors.field_validation_error(scope, path, "must be an integer")
        else:
            num = Decimal(value)
        _validate_number_bounds(scope, path, num, schema)
    elif eff == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
            raise errors.field_validation_error(scope, path, "must be a number")
        if isinstance(value, float) and not math.isfinite(value):
            raise errors.field_validation_error(scope, path, "must be a finite number")
        _validate_number_bounds(scope, path, Decimal(str(value)), schema)
    elif eff == "boolean":
        if not isinstance(value, bool):
            raise errors.field_validation_error(scope, path, "must be a boolean")


def _validate_object(
    doc: spec.Document,
    scope: str,
    path: str,
    obj: dict[str, Any],
    schema: spec.PortableSchema,
) -> None:
    for req in schema.required:
        if req not in obj or obj[req] is None:
            prop_schema = schema.properties.get(req)
            if prop_schema is not None and prop_schema.ref:
                prop_schema = doc.resolve_schema_ref(prop_schema.ref)
            if req not in obj or prop_schema is None or not prop_schema.nullable:
                raise errors.field_validation_error(scope, _qualify(path, req), "is required")

    disallow_extra = schema.additional_properties is False
    extra_schema = schema.additional_properties if isinstance(schema.additional_properties, spec.PortableSchema) else None

    for field_name, val in obj.items():
        if field_name in schema.properties:
            _validate_value(doc, scope, _qualify(path, field_name), val, schema.properties[field_name])
        elif disallow_extra:
            raise errors.field_validation_error(scope, _qualify(path, field_name), "unknown property is not allowed")
        elif extra_schema is not None:
            _validate_value(doc, scope, _qualify(path, field_name), val, extra_schema)


def _validate_array(
    doc: spec.Document,
    scope: str,
    path: str,
    arr: list[Any],
    schema: spec.PortableSchema,
) -> None:
    if schema.min_items is not None and len(arr) < schema.min_items:
        raise errors.field_validation_error(scope, path, f"must contain at least {schema.min_items} item(s)")
    if schema.max_items is not None and len(arr) > schema.max_items:
        raise errors.field_validation_error(scope, path, f"must contain at most {schema.max_items} item(s)")
    if schema.unique_items:
        seen: set[str] = set()
        for item in arr:
            key = json.dumps(item, sort_keys=True)
            if key in seen:
                raise errors.field_validation_error(scope, path, "must contain unique items")
            seen.add(key)
    if schema.items is not None:
        for idx, item in enumerate(arr):
            _validate_value(doc, scope, f"{path}[{idx}]", item, schema.items)


def _validate_string(scope: str, path: str, text: str, schema: spec.PortableSchema) -> None:
    if schema.min_length is not None and len(text) < schema.min_length:
        raise errors.field_validation_error(scope, path, f"length must be >= {schema.min_length}")
    if schema.max_length is not None and len(text) > schema.max_length:
        raise errors.field_validation_error(scope, path, f"length must be <= {schema.max_length}")
    if schema.pattern:
        try:
            if re.search(schema.pattern, text) is None:
                raise errors.field_validation_error(scope, path, f"does not match pattern {schema.pattern}")
        except re.error:
            pass
    if schema.enum and text not in schema.enum:
        raise errors.field_validation_error(scope, path, "is not a valid enum value")

    fmt = schema.format
    if fmt == "uuid":
        try:
            uuid.UUID(text)
        except ValueError as exc:
            raise errors.field_validation_error(scope, path, "must be a valid UUID") from exc
    elif fmt == "decimal":
        try:
            core.parse_decimal(text)
        except ValueError as exc:
            raise errors.field_validation_error(scope, path, "must be a valid decimal string") from exc
    elif fmt == "date-time":
        candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
        try:
            datetime.fromisoformat(candidate)
        except ValueError as exc:
            raise errors.field_validation_error(scope, path, "must be an ISO-8601 date-time") from exc
    elif fmt == "duration":
        try:
            spec.parse_iso_duration(text)
        except ValueError as exc:
            raise errors.field_validation_error(scope, path, "must be an ISO-8601 duration") from exc
    elif fmt == "email":
        if not _EMAIL_RE.match(text):
            raise errors.field_validation_error(scope, path, "must be a valid email address")


def _validate_number_bounds(scope: str, path: str, num: Decimal, schema: spec.PortableSchema) -> None:
    if schema.minimum is not None and num < Decimal(str(schema.minimum)):
        raise errors.field_validation_error(scope, path, f"must be >= {schema.minimum}")
    if schema.maximum is not None and num > Decimal(str(schema.maximum)):
        raise errors.field_validation_error(scope, path, f"must be <= {schema.maximum}")


def _qualify(base: str, field_name: str) -> str:
    return field_name if base == "$" else f"{base}.{field_name}"
