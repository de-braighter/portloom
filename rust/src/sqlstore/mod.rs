pub mod ddl;
pub mod filter;
pub mod memory;
pub mod postgres;

use chrono::{DateTime, NaiveDateTime, Utc};
use serde_json::Value;

use crate::errors::ProblemError;

/// Formats a UTC timestamp as `"YYYY-MM-DD HH:MM:SS.ffffff"` compatible with both PostgreSQL and H2 `PgServer`.
pub fn format_sql_timestamp(dt: DateTime<Utc>) -> String {
    dt.format("%Y-%m-%d %H:%M:%S.%6f").to_string()
}

/// Parses timestamps returned by PostgreSQL, H2 `PgServer`, or ISO-8601 strings.
pub fn parse_sql_timestamp(raw: &str) -> DateTime<Utc> {
    let trimmed = raw.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return dt.with_timezone(&Utc);
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S%.f",
    ] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc);
        }
    }
    DateTime::<Utc>::UNIX_EPOCH
}

/// Parses boolean strings returned by PostgreSQL wire text mode (`"t"`, `"f"`, `"true"`, `"false"`, `"1"`, `"0"`).
pub fn parse_sql_bool(raw: Option<&str>) -> bool {
    raw.map(|s| {
        let lower = s.trim().to_ascii_lowercase();
        matches!(lower.as_str(), "true" | "t" | "1")
    })
    .unwrap_or(false)
}

/// Escapes a SQL string literal safely (rejecting NUL bytes, doubling single quotes).
pub fn quote_sql_text(s: &str) -> Result<String, ProblemError> {
    if s.contains('\0') {
        return Err(ProblemError::field_validation(
            "query",
            "value",
            "contains illegal NUL byte",
        ));
    }
    Ok(format!("'{}'", s.replace('\'', "''")))
}

/// Escapes an optional SQL string literal (`""` -> `NULL`).
pub fn quote_sql_opt_text(s: &str) -> Result<String, ProblemError> {
    if s.is_empty() {
        Ok("NULL".to_string())
    } else {
        quote_sql_text(s)
    }
}

/// Formats a JSON scalar into a safe SQL literal for simple-query execution.
pub fn sql_literal_from_json(val: &Value) -> Result<String, ProblemError> {
    match val {
        Value::Null => Ok("NULL".to_string()),
        Value::Bool(b) => Ok(if *b {
            "TRUE".to_string()
        } else {
            "FALSE".to_string()
        }),
        Value::Number(n) => {
            let s = n.to_string();
            if s.chars()
                .all(|c| c.is_ascii_digit() || matches!(c, '-' | '+' | '.' | 'e' | 'E'))
            {
                Ok(s)
            } else {
                Err(ProblemError::field_validation(
                    "query",
                    "value",
                    "invalid SQL numeric literal",
                ))
            }
        }
        Value::String(s) => quote_sql_text(s),
        other => quote_sql_text(&other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_sql_literals_and_parses_timestamps() {
        assert_eq!(quote_sql_text("O'Brien").unwrap(), "'O''Brien'");
        assert!(quote_sql_text("bad\0text").is_err());
        assert!(parse_sql_bool(Some("t")));
        assert!(parse_sql_bool(Some("TRUE")));
        assert!(!parse_sql_bool(Some("f")));
        let dt = parse_sql_timestamp("2026-12-20 11:00:00.123456");
        assert_eq!(format_sql_timestamp(dt), "2026-12-20 11:00:00.123456");
    }
}
