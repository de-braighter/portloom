use std::sync::LazyLock;

use regex::Regex;

use crate::errors::ProblemError;
use crate::spec::{Document, PortableSchema, RelationalColumnRule, Slice};
use crate::validator::resolve_projection_fields;

static SAFE_SQL_IDENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z_][a-zA-Z0-9_]*$").expect("valid sql ident regex"));

/// Enforces a strict alphanumeric + underscore identifier whitelist.
pub fn require_safe_identifier(id: &str, kind: &str) -> Result<String, ProblemError> {
    if !SAFE_SQL_IDENT_RE.is_match(id) {
        return Err(ProblemError::field_validation(
            "query",
            kind,
            format!("contains illegal SQL identifier: {id}"),
        ));
    }
    Ok(id.to_string())
}

/// Converts `camelCase`/`PascalCase` identifiers to `snake_case`.
pub fn to_snake_case(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    let chars: Vec<char> = s.chars().collect();
    for (i, ch) in chars.iter().enumerate() {
        if ch.is_uppercase() {
            if i > 0 && chars[i - 1] != '_' {
                out.push('_');
            }
            for low in ch.to_lowercase() {
                out.push(low);
            }
        } else {
            for low in ch.to_lowercase() {
                out.push(low);
            }
        }
    }
    out
}

/// Resolves a dotted field path to its mapped SQL column name.
pub fn resolve_column_name(
    rules: &indexmap::IndexMap<String, RelationalColumnRule>,
    field_path: &str,
) -> Result<String, ProblemError> {
    if let Some(rule) = rules.get(field_path) {
        let trimmed = rule.column.trim();
        if !trimmed.is_empty() {
            return require_safe_identifier(trimmed, "column");
        }
    }
    require_safe_identifier(&to_snake_case(&field_path.replace('.', "_")), "column")
}

/// Generates `CREATE TABLE IF NOT EXISTS` statements for `portloom_outbox`, `portloom_inbox`, and `portloom_timers`.
pub fn infrastructure_ddl() -> Vec<String> {
    vec![
        r#"CREATE TABLE IF NOT EXISTS portloom_outbox (
            event_id VARCHAR(128) PRIMARY KEY,
            channel VARCHAR(128) NOT NULL,
            event_type VARCHAR(255) NOT NULL,
            ordering_key VARCHAR(255),
            correlation_id VARCHAR(255),
            traceparent VARCHAR(255),
            occurred_at TIMESTAMP NOT NULL,
            payload_type VARCHAR(512),
            payload_json TEXT NOT NULL,
            published BOOLEAN NOT NULL DEFAULT FALSE,
            attempts INTEGER NOT NULL DEFAULT 0,
            dead_letter BOOLEAN NOT NULL DEFAULT FALSE,
            dead_letter_reason VARCHAR(1024)
        )"#
        .to_string(),
        r#"CREATE TABLE IF NOT EXISTS portloom_inbox (
            subscription_id VARCHAR(128) NOT NULL,
            idempotency_key VARCHAR(255) NOT NULL,
            processed_at TIMESTAMP NOT NULL,
            PRIMARY KEY (subscription_id, idempotency_key)
        )"#
        .to_string(),
        r#"CREATE TABLE IF NOT EXISTS portloom_timers (
            timer_id VARCHAR(128) PRIMARY KEY,
            slice_name VARCHAR(128) NOT NULL,
            aggregate_id VARCHAR(255) NOT NULL,
            aggregate_id_type VARCHAR(512),
            timer_name VARCHAR(128) NOT NULL,
            flow_name VARCHAR(128) NOT NULL,
            in_states VARCHAR(1024) NOT NULL,
            due_at TIMESTAMP NOT NULL,
            repeat_every VARCHAR(64),
            max_occurrences INTEGER,
            occurrences_fired INTEGER NOT NULL DEFAULT 0,
            cancelled BOOLEAN NOT NULL DEFAULT FALSE,
            completed BOOLEAN NOT NULL DEFAULT FALSE
        )"#
        .to_string(),
    ]
}

/// Generates `CREATE TABLE IF NOT EXISTS` statements for a relational slice and its 1:N child tables.
pub fn slice_ddl(doc: &Document, sl: &Slice) -> Result<Vec<String>, ProblemError> {
    let Some(rel) = &sl.relational else {
        return Ok(Vec::new());
    };
    let fields = resolve_projection_fields(doc, &sl.model);
    let pk_col = resolve_column_name(&rel.columns, &rel.primary_key)?;

    let mut root_cols = Vec::new();
    for (field_name, fs) in &fields {
        if rel.children.contains_key(field_name) {
            continue;
        }
        let resolved = resolve_schema(doc, fs);
        if let Some(rs) = resolved {
            if rs.effective_type() == "object" && !rs.properties.is_empty() {
                for (sub_name, sub_schema) in &rs.properties {
                    let path = format!("{field_name}.{sub_name}");
                    let col_name = resolve_column_name(&rel.columns, &path)?;
                    let rule = rel.columns.get(&path);
                    let col_type = sql_column_type(resolve_schema(doc, sub_schema), rule);
                    root_cols.push(format!("{col_name} {col_type}"));
                }
                continue;
            }
        }
        let col_name = resolve_column_name(&rel.columns, field_name)?;
        let rule = rel.columns.get(field_name);
        let mut def = format!("{col_name} {}", sql_column_type(resolved, rule));
        if col_name == pk_col {
            def.push_str(" PRIMARY KEY");
        }
        root_cols.push(def);
    }

    if rel.optimistic_lock_enabled {
        let lock_col = require_safe_identifier(&rel.optimistic_lock_column, "optimisticLock")?;
        root_cols.push(format!("{lock_col} BIGINT NOT NULL DEFAULT 0"));
    }

    let table_name = require_safe_identifier(&rel.table, "table")?;
    let mut stmts = vec![format!(
        "CREATE TABLE IF NOT EXISTS {table_name} ({})",
        root_cols.join(", ")
    )];

    let pk_type = sql_column_type(
        fields.get(&rel.primary_key).and_then(|s| resolve_schema(doc, s)),
        None,
    );
    for (child_field, child) in &rel.children {
        let Some(arr_schema) = fields.get(child_field).and_then(|s| resolve_schema(doc, s)) else {
            continue;
        };
        let Some(items_raw) = arr_schema.items.as_deref() else {
            continue;
        };
        let Some(item_schema) = resolve_schema(doc, items_raw) else {
            continue;
        };
        if item_schema.properties.is_empty() {
            continue;
        }
        let fk_col = require_safe_identifier(&child.foreign_key, "foreignKey")?;
        let child_table = require_safe_identifier(&child.table, "childTable")?;
        let mut child_cols = vec![format!("{fk_col} {pk_type} NOT NULL")];
        for (prop_name, prop_schema) in &item_schema.properties {
            let c_name = require_safe_identifier(&to_snake_case(prop_name), "childColumn")?;
            let c_type = sql_column_type(resolve_schema(doc, prop_schema), None);
            child_cols.push(format!("{c_name} {c_type}"));
        }
        stmts.push(format!(
            "CREATE TABLE IF NOT EXISTS {child_table} ({})",
            child_cols.join(", ")
        ));
    }
    Ok(stmts)
}

pub fn resolve_schema<'a>(doc: &'a Document, s: &'a PortableSchema) -> Option<&'a PortableSchema> {
    if !s.reference.is_empty() {
        doc.resolve_schema_ref(&s.reference)
    } else {
        Some(s)
    }
}

fn sql_column_type(s: Option<&PortableSchema>, rule: Option<&RelationalColumnRule>) -> String {
    let Some(s) = s else {
        return "VARCHAR(255)".to_string();
    };
    match s.effective_type() {
        "integer" => "INTEGER".to_string(),
        "boolean" => "BOOLEAN".to_string(),
        "number" => "DOUBLE PRECISION".to_string(),
        "string" => match s.format.as_str() {
            "uuid" => "UUID".to_string(),
            "decimal" => {
                let prec = rule.and_then(|r| r.precision).unwrap_or(19);
                let scale = rule.and_then(|r| r.scale).unwrap_or(2);
                format!("DECIMAL({prec}, {scale})")
            }
            "date-time" => "TIMESTAMP".to_string(),
            "duration" => "VARCHAR(64)".to_string(),
            _ => {
                let len = rule
                    .and_then(|r| r.length)
                    .or_else(|| s.max_length.map(|m| m as i32))
                    .unwrap_or(255);
                format!("VARCHAR({len})")
            }
        },
        _ => "VARCHAR(255)".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_camel_to_snake_and_validates_identifiers() {
        assert_eq!(to_snake_case("customerId"), "customer_id");
        assert_eq!(to_snake_case("productId"), "product_id");
        assert!(require_safe_identifier("total_amount", "column").is_ok());
        assert!(require_safe_identifier("id; DROP TABLE orders", "column").is_err());
    }
}
