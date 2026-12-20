use std::collections::HashMap;

use serde_json::Value;

use crate::core::{FilterComparison, FilterOp};
use crate::errors::ProblemError;
use crate::runtime::mapper::value_to_display_string;
use crate::spec::RelationalBinding;
use crate::sqlstore::ddl::{require_safe_identifier, resolve_column_name};
use crate::sqlstore::sql_literal_from_json;

pub fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '%' => out.push_str("\\%"),
            '_' => out.push_str("\\_"),
            other => out.push(other),
        }
    }
    out
}

/// Compiles closed-world `FilterComparison`s into a safe WHERE clause with properly
/// escaped SQL literals (including whitelisted `EXISTS` subqueries for 1:N child paths like `lines.productId`).
pub fn compile_filters(
    rel: &RelationalBinding,
    child_columns: &HashMap<String, HashMap<String, String>>,
    root_alias: &str,
    filters: &[FilterComparison],
) -> Result<String, ProblemError> {
    if filters.is_empty() {
        return Ok(String::new());
    }
    let mut clauses = Vec::new();
    for f in filters {
        if let Some((prefix, child_field)) = f.field.split_once('.') {
            if let Some(child) = rel.children.get(prefix) {
                let child_col = child_columns
                    .get(prefix)
                    .and_then(|allowed| allowed.get(child_field))
                    .ok_or_else(|| {
                        ProblemError::field_validation(
                            "query",
                            "filterField",
                            format!("is not an allowed child filter field: {}.{}", prefix, child_field),
                        )
                    })?;
                let child_col = require_safe_identifier(child_col, "filterField")?;
                let child_table = require_safe_identifier(&child.table, "childTable")?;
                let fk_col = require_safe_identifier(&child.foreign_key, "foreignKey")?;
                let pk_col = resolve_column_name(&rel.columns, &rel.primary_key)?;
                let inner = build_op(&format!("c.{child_col}"), &f.op, &f.value)?;
                clauses.push(format!(
                    "EXISTS (SELECT 1 FROM {child_table} c WHERE c.{fk_col} = {root_alias}.{pk_col} AND {inner})"
                ));
                continue;
            }
        }
        let col = resolve_column_name(&rel.columns, &f.field)?;
        let pred = build_op(&format!("{root_alias}.{col}"), &f.op, &f.value)?;
        clauses.push(pred);
    }
    Ok(format!(" WHERE {}", clauses.join(" AND ")))
}

fn build_op(col_ref: &str, op: &FilterOp, val: &Value) -> Result<String, ProblemError> {
    match op {
        FilterOp::IsNull => {
            let expect_null =
                val.is_null() || value_to_display_string(val).eq_ignore_ascii_case("true");
            Ok(if expect_null {
                format!("{col_ref} IS NULL")
            } else {
                format!("{col_ref} IS NOT NULL")
            })
        }
        FilterOp::In => {
            let Some(items) = val.as_array() else {
                return Ok("1 = 0".to_string());
            };
            if items.is_empty() {
                return Ok("1 = 0".to_string());
            }
            let mut lits = Vec::with_capacity(items.len());
            for item in items {
                lits.push(sql_literal_from_json(item)?);
            }
            Ok(format!("{col_ref} IN ({})", lits.join(", ")))
        }
        FilterOp::Eq => Ok(format!("{col_ref} = {}", sql_literal_from_json(val)?)),
        FilterOp::Neq => Ok(format!("{col_ref} <> {}", sql_literal_from_json(val)?)),
        FilterOp::Gt => Ok(format!("{col_ref} > {}", sql_literal_from_json(val)?)),
        FilterOp::Gte => Ok(format!("{col_ref} >= {}", sql_literal_from_json(val)?)),
        FilterOp::Lt => Ok(format!("{col_ref} < {}", sql_literal_from_json(val)?)),
        FilterOp::Lte => Ok(format!("{col_ref} <= {}", sql_literal_from_json(val)?)),
        FilterOp::Contains => {
            let pat = format!("%{}%", escape_like_pattern(&value_to_display_string(val)));
            Ok(format!(
                "{col_ref} LIKE {} ESCAPE '\\'",
                crate::sqlstore::quote_sql_text(&pat)?
            ))
        }
        FilterOp::ContainsIgnoreCase => {
            let pat = format!(
                "%{}%",
                escape_like_pattern(&value_to_display_string(val).to_lowercase())
            );
            Ok(format!(
                "LOWER({col_ref}) LIKE {} ESCAPE '\\'",
                crate::sqlstore::quote_sql_text(&pat)?
            ))
        }
        FilterOp::StartsWith => {
            let pat = format!("{}%", escape_like_pattern(&value_to_display_string(val)));
            Ok(format!(
                "{col_ref} LIKE {} ESCAPE '\\'",
                crate::sqlstore::quote_sql_text(&pat)?
            ))
        }
        FilterOp::Unknown(other) => Err(ProblemError::field_validation(
            "query",
            "op",
            format!("unsupported filter operator: {other}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use indexmap::IndexMap;
    use serde_json::json;

    use super::*;
    use crate::spec::RelationalChildTable;

    #[test]
    fn escapes_like_wildcards_and_whitelists_child_columns() {
        let mut children = IndexMap::new();
        children.insert(
            "lines".to_string(),
            RelationalChildTable {
                field_name: "lines".to_string(),
                table: "order_lines".to_string(),
                foreign_key: "order_id".to_string(),
                order_by: "position".to_string(),
            },
        );
        let rel = RelationalBinding {
            table: "orders".to_string(),
            primary_key: "id".to_string(),
            optimistic_lock_enabled: true,
            optimistic_lock_column: "version".to_string(),
            columns: IndexMap::new(),
            children,
        };
        let mut line_cols = HashMap::new();
        line_cols.insert("productId".to_string(), "product_id".to_string());
        let mut child_whitelist = HashMap::new();
        child_whitelist.insert("lines".to_string(), line_cols);

        let sql = compile_filters(
            &rel,
            &child_whitelist,
            "r",
            &[
                FilterComparison {
                    field: "status".to_string(),
                    op: FilterOp::ContainsIgnoreCase,
                    value: json!("50%_off\\now"),
                },
                FilterComparison {
                    field: "lines.productId".to_string(),
                    op: FilterOp::Eq,
                    value: json!("prod-1"),
                },
            ],
        )
        .unwrap();
        assert!(sql.contains("LIKE '%50\\%\\_off\\\\now%' ESCAPE '\\'"));
        assert!(sql.contains("c.product_id = 'prod-1'"));

        let bad = compile_filters(
            &rel,
            &child_whitelist,
            "r",
            &[FilterComparison {
                field: "lines.secretCol".to_string(),
                op: FilterOp::Eq,
                value: json!("x"),
            }],
        );
        assert!(bad.is_err());
    }
}
