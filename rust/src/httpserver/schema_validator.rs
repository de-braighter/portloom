use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use chrono::DateTime;
use regex::Regex;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::core::is_valid_decimal;
use crate::errors::ProblemError;
use crate::spec::{parse_iso_duration, AdditionalProperties, Document, PathOperation, PortableSchema};

static EMAIL_SIMPLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^@\s]+@[^@\s]+\.[^@\s]+$").expect("valid email regex"));

/// Validates OpenAPI path parameters (`uuid`, `integer`).
pub fn validate_path_params(
    op: &PathOperation,
    params: &HashMap<String, String>,
) -> Result<(), ProblemError> {
    for (name, schema) in &op.path_param_schemas {
        let Some(val) = params.get(name) else {
            continue;
        };
        if val.is_empty() {
            continue;
        }
        if schema.format == "uuid" {
            if Uuid::parse_str(val).is_err() {
                return Err(ProblemError::field_validation(
                    &op.operation_id,
                    name,
                    "must be a valid UUID",
                ));
            }
        } else if schema.effective_type() == "integer" && val.parse::<i64>().is_err() {
            return Err(ProblemError::field_validation(
                &op.operation_id,
                name,
                "must be an integer",
            ));
        }
    }
    Ok(())
}

/// Validates a decoded JSON request body against the operation's OpenAPI 3.1 schema.
pub fn validate_request_body(
    doc: &Document,
    op: &PathOperation,
    is_search: bool,
    body: Option<&Value>,
) -> Result<(), ProblemError> {
    if op.request_schema_ref.is_empty() {
        return Ok(());
    }
    let Some(body_val) = body else {
        if op.request_required {
            return Err(ProblemError::field_validation(
                &op.operation_id,
                "body",
                "request body is required",
            ));
        }
        return Ok(());
    };
    let target = if is_search {
        body_val
            .as_object()
            .and_then(|m| m.get("filters"))
            .filter(|v| v.is_object())
            .unwrap_or(body_val)
    } else {
        body_val
    };
    let Some(schema) = doc.resolve_schema_ref(&op.request_schema_ref) else {
        return Ok(());
    };
    validate_value(doc, &op.operation_id, "$", target, schema)
}

fn validate_value(
    doc: &Document,
    scope: &str,
    path: &str,
    value: &Value,
    raw_schema: &PortableSchema,
) -> Result<(), ProblemError> {
    let schema = if !raw_schema.reference.is_empty() {
        let Some(resolved) = doc.resolve_schema_ref(&raw_schema.reference) else {
            return Ok(());
        };
        resolved
    } else {
        raw_schema
    };

    if value.is_null() {
        if schema.nullable {
            return Ok(());
        }
        return Err(ProblemError::field_validation(scope, path, "must not be null"));
    }

    match schema.effective_type() {
        "object" => {
            let Some(obj) = value.as_object() else {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be a JSON object",
                ));
            };
            validate_object(doc, scope, path, obj, schema)
        }
        "array" => {
            let Some(arr) = value.as_array() else {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be a JSON array",
                ));
            };
            validate_array(doc, scope, path, arr, schema)
        }
        "string" => {
            let Some(text) = value.as_str() else {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be a string",
                ));
            };
            validate_string(scope, path, text, schema)
        }
        "integer" => {
            let num = extract_integer(value).ok_or_else(|| {
                ProblemError::field_validation(scope, path, "must be an integer")
            })?;
            validate_number_bounds(scope, path, num as f64, schema)
        }
        "number" => {
            let num = value.as_f64().filter(|f| f.is_finite()).ok_or_else(|| {
                ProblemError::field_validation(scope, path, "must be a number")
            })?;
            validate_number_bounds(scope, path, num, schema)
        }
        "boolean" => {
            if !value.is_boolean() {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be a boolean",
                ));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn validate_object(
    doc: &Document,
    scope: &str,
    path: &str,
    obj: &Map<String, Value>,
    schema: &PortableSchema,
) -> Result<(), ProblemError> {
    for req in &schema.required {
        let entry = obj.get(req);
        if entry.is_none() || entry.is_some_and(Value::is_null) {
            let prop_nullable = schema
                .properties
                .get(req)
                .and_then(|p| {
                    if !p.reference.is_empty() {
                        doc.resolve_schema_ref(&p.reference)
                    } else {
                        Some(p)
                    }
                })
                .is_some_and(|p| p.nullable);
            if entry.is_none() || !prop_nullable {
                return Err(ProblemError::field_validation(
                    scope,
                    qualify(path, req),
                    "is required",
                ));
            }
        }
    }

    let disallow_additional = matches!(schema.additional_properties, AdditionalProperties::Bool(false));
    let additional_schema = match &schema.additional_properties {
        AdditionalProperties::Schema(s) => Some(s.as_ref()),
        _ => None,
    };

    for (field, val) in obj {
        if let Some(prop_schema) = schema.properties.get(field) {
            validate_value(doc, scope, &qualify(path, field), val, prop_schema)?;
        } else if disallow_additional {
            return Err(ProblemError::field_validation(
                scope,
                qualify(path, field),
                "unknown property is not allowed",
            ));
        } else if let Some(add_schema) = additional_schema {
            validate_value(doc, scope, &qualify(path, field), val, add_schema)?;
        }
    }
    Ok(())
}

fn validate_array(
    doc: &Document,
    scope: &str,
    path: &str,
    arr: &[Value],
    schema: &PortableSchema,
) -> Result<(), ProblemError> {
    if let Some(min_items) = schema.min_items {
        if arr.len() < min_items {
            return Err(ProblemError::field_validation(
                scope,
                path,
                format!("must contain at least {min_items} item(s)"),
            ));
        }
    }
    if let Some(max_items) = schema.max_items {
        if arr.len() > max_items {
            return Err(ProblemError::field_validation(
                scope,
                path,
                format!("must contain at most {max_items} item(s)"),
            ));
        }
    }
    if schema.unique_items {
        let mut seen = HashSet::with_capacity(arr.len());
        for item in arr {
            let key = serde_json::to_string(item).unwrap_or_default();
            if !seen.insert(key) {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must contain unique items",
                ));
            }
        }
    }
    if let Some(items_schema) = schema.items.as_deref() {
        for (i, item) in arr.iter().enumerate() {
            validate_value(doc, scope, &format!("{path}[{i}]"), item, items_schema)?;
        }
    }
    Ok(())
}

fn validate_string(
    scope: &str,
    path: &str,
    text: &str,
    schema: &PortableSchema,
) -> Result<(), ProblemError> {
    let char_len = text.chars().count();
    if let Some(min_len) = schema.min_length {
        if char_len < min_len {
            return Err(ProblemError::field_validation(
                scope,
                path,
                format!("length must be >= {min_len}"),
            ));
        }
    }
    if let Some(max_len) = schema.max_length {
        if char_len > max_len {
            return Err(ProblemError::field_validation(
                scope,
                path,
                format!("length must be <= {max_len}"),
            ));
        }
    }
    if !schema.pattern.is_empty() {
        if let Ok(re) = Regex::new(&schema.pattern) {
            if !re.is_match(text) {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    format!("does not match pattern {}", schema.pattern),
                ));
            }
        }
    }
    if !schema.enum_values.is_empty() && !schema.enum_values.iter().any(|e| e == text) {
        return Err(ProblemError::field_validation(
            scope,
            path,
            "is not a valid enum value",
        ));
    }
    match schema.format.as_str() {
        "uuid" => {
            if Uuid::parse_str(text).is_err() {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be a valid UUID",
                ));
            }
        }
        "decimal" => {
            if !is_valid_decimal(text) {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be a valid decimal string",
                ));
            }
        }
        "date-time" => {
            if DateTime::parse_from_rfc3339(text).is_err() {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be an ISO-8601 date-time",
                ));
            }
        }
        "duration" => {
            if parse_iso_duration(text).is_err() {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be an ISO-8601 duration",
                ));
            }
        }
        "email" => {
            if !EMAIL_SIMPLE_RE.is_match(text) {
                return Err(ProblemError::field_validation(
                    scope,
                    path,
                    "must be a valid email address",
                ));
            }
        }
        _ => {}
    }
    Ok(())
}

fn validate_number_bounds(
    scope: &str,
    path: &str,
    num: f64,
    schema: &PortableSchema,
) -> Result<(), ProblemError> {
    if let Some(min) = schema.minimum {
        if num < min {
            return Err(ProblemError::field_validation(
                scope,
                path,
                format!("must be >= {min}"),
            ));
        }
    }
    if let Some(max) = schema.maximum {
        if num > max {
            return Err(ProblemError::field_validation(
                scope,
                path,
                format!("must be <= {max}"),
            ));
        }
    }
    Ok(())
}

fn extract_integer(val: &Value) -> Option<i64> {
    if let Some(i) = val.as_i64() {
        return Some(i);
    }
    if let Some(u) = val.as_u64() {
        return i64::try_from(u).ok();
    }
    None
}

fn qualify(base: &str, field: &str) -> String {
    if base == "$" {
        field.to_string()
    } else {
        format!("{base}.{field}")
    }
}
