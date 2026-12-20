use std::collections::HashSet;

use serde_json::{Map, Value};

use crate::errors::ProblemError;
use crate::runtime::hooks::HookRegistry;
use crate::spec::{Document, Slice};

fn is_mapped_from_wire(sl: &Slice, field_name: &str) -> bool {
    sl.model.map.get(field_name).is_some_and(|rule| {
        !rule.ignore
            && (!rule.converter_hook.is_empty()
                || !rule.from.is_empty()
                || !rule.fields.is_empty())
    })
}

/// Computes all server-owned domain fields for a slice that wire `input` must never set or overwrite.
pub fn server_owned_fields(sl: &Slice) -> HashSet<String> {
    let mut owned = HashSet::new();
    if !sl.key.is_empty() {
        owned.insert(sl.key.clone());
    }
    if let Some(st) = &sl.state {
        if !st.field.is_empty() {
            owned.insert(st.field.clone());
        }
    }
    for k in sl.model.add_fields.keys() {
        if !is_mapped_from_wire(sl, k) {
            owned.insert(k.clone());
        }
    }
    if let Some(rel) = &sl.relational {
        if !rel.optimistic_lock_column.is_empty() {
            owned.insert(rel.optimistic_lock_column.clone());
        }
        if rel.optimistic_lock_enabled {
            owned.insert("version".to_string());
        }
    }
    if let Some(doc_b) = &sl.document {
        if doc_b.optimistic_lock {
            owned.insert("version".to_string());
        }
    }
    owned
}

/// Projects an incoming wire DTO map onto a slice's domain aggregate map, stripping server-owned
/// fields from wire `input`, running `projection.map` converters, and applying `defaults` AFTER `input`.
pub fn map_wire_to_domain(
    sl: &Slice,
    hooks: &HookRegistry,
    input: &Map<String, Value>,
    defaults: Option<&Map<String, Value>>,
) -> Result<Map<String, Value>, ProblemError> {
    let mut out = Map::new();
    let exclude: HashSet<&str> = sl.model.exclude.iter().map(String::as_str).collect();
    let server_owned = server_owned_fields(sl);
    for (k, v) in input {
        if !exclude.contains(k.as_str())
            && !server_owned.contains(k.as_str())
            && !sl.model.add_fields.contains_key(k.as_str())
        {
            out.insert(k.clone(), v.clone());
        }
    }

    for (target, rule) in &sl.model.map {
        if rule.ignore || server_owned.contains(target.as_str()) {
            continue;
        }
        if !rule.converter_hook.is_empty() {
            let conv = hooks.converter(&rule.converter_hook).ok_or_else(|| {
                ProblemError::internal(format!(
                    "missing converter hook '{}' for target field '{target}'",
                    rule.converter_hook
                ))
            })?;
            let mut fields_map = Map::new();
            if !rule.fields.is_empty() {
                for f in &rule.fields {
                    let val = read_path(input, f).cloned().unwrap_or(Value::Null);
                    fields_map.insert(f.clone(), val);
                }
            } else if !rule.from.is_empty() {
                let val = read_path(input, &rule.from).cloned().unwrap_or(Value::Null);
                fields_map.insert(rule.from.clone(), val);
            } else {
                let val = read_path(input, target).cloned().unwrap_or(Value::Null);
                fields_map.insert(target.clone(), val);
            }
            let converted = (conv.to_right)(&fields_map)?;
            out.insert(target.clone(), Value::Object(converted));
        } else if !rule.from.is_empty() {
            if let Some(val) = read_path(input, &rule.from) {
                out.insert(target.clone(), val.clone());
            } else if let Some(def) = &rule.default_value {
                out.insert(target.clone(), def.clone());
            }
        } else if let Some(def) = &rule.default_value {
            if !out.contains_key(target) {
                out.insert(target.clone(), def.clone());
            }
        }
    }

    if let Some(defs) = defaults {
        for (k, v) in defs {
            out.insert(k.clone(), v.clone());
        }
    }
    Ok(out)
}

/// Projects a domain aggregate map back to its public wire DTO schema,
/// flattening value objects via `to_left` converter hooks and hiding internal `addFields`.
pub fn map_domain_to_wire(
    doc: &Document,
    sl: &Slice,
    hooks: &HookRegistry,
    domain: &Map<String, Value>,
    response_schema_ref: &str,
) -> Result<Map<String, Value>, ProblemError> {
    let schema_ref = if response_schema_ref.is_empty() {
        &sl.model.from_schema
    } else {
        response_schema_ref
    };
    let wire_schema = doc.resolve_schema_ref(schema_ref);
    let mut out = Map::new();

    let mut reverse_values = Map::new();
    for (target, rule) in &sl.model.map {
        if rule.ignore || rule.converter_hook.is_empty() {
            continue;
        }
        let conv = hooks.converter(&rule.converter_hook).ok_or_else(|| {
            ProblemError::internal(format!(
                "missing reverse converter hook '{}' for field '{target}'",
                rule.converter_hook
            ))
        })?;
        if let Some(Value::Object(vo)) = domain.get(target) {
            let left = (conv.to_left)(vo)?;
            for (lk, lv) in left {
                reverse_values.insert(lk, lv);
            }
        }
    }

    if let Some(schema) = wire_schema {
        if !schema.properties.is_empty() {
            for prop_name in schema.properties.keys() {
                if let Some(lv) = reverse_values.get(prop_name) {
                    out.insert(prop_name.clone(), lv.clone());
                } else if let Some(dv) = domain.get(prop_name) {
                    out.insert(prop_name.clone(), dv.clone());
                }
            }
            return Ok(out);
        }
    }

    let internal_fields: HashSet<&str> = sl.model.add_fields.keys().map(String::as_str).collect();
    for (k, v) in domain {
        if !internal_fields.contains(k.as_str()) {
            out.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in reverse_values {
        out.insert(k, v);
    }
    Ok(out)
}

/// Projects a domain map into a target DTO schema using `x-portloom.from` annotations
/// (used for event emission payloads like `OrderEventDto` and RPC requests like `CreditCheckReqDto`).
pub fn map_projection_by_schema(
    doc: &Document,
    schema_ref: &str,
    source: &Map<String, Value>,
) -> Map<String, Value> {
    if schema_ref.is_empty() {
        return source.clone();
    }
    let Some(schema) = doc.resolve_schema_ref(schema_ref) else {
        return source.clone();
    };
    if schema.properties.is_empty() {
        return source.clone();
    }
    let mut out = Map::new();
    for (prop_name, prop_schema) in &schema.properties {
        let src_path = if prop_schema.from_path.is_empty() {
            prop_name.as_str()
        } else {
            prop_schema.from_path.as_str()
        };
        if let Some(val) = read_path(source, src_path) {
            if !val.is_null() {
                out.insert(prop_name.clone(), val.clone());
            }
        }
    }
    out
}

pub fn read_path<'a>(root: &'a Map<String, Value>, path: &str) -> Option<&'a Value> {
    if path.is_empty() {
        return None;
    }
    let mut parts = path.split('.');
    let first = parts.next()?;
    let mut curr = root.get(first)?;
    for seg in parts {
        curr = curr.as_object()?.get(seg)?;
    }
    Some(curr)
}

pub fn value_to_display_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}
