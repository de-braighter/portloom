use std::cmp::Ordering;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::{Map, Value};

/// ExecutionContext carries caller identity, correlation, traceparent, and optional If-Match version.
#[derive(Debug, Clone, Default)]
pub struct ExecutionContext {
    pub actor: Option<Map<String, Value>>,
    pub correlation_id: String,
    pub traceparent: String,
    pub if_match: Option<i64>,
    pub is_system: bool,
    pub timer_id: String,
    pub security_enabled: bool,
}

impl ExecutionContext {
    pub fn system() -> Self {
        Self {
            is_system: true,
            ..Default::default()
        }
    }

    pub fn timer(timer_id: impl Into<String>) -> Self {
        Self {
            is_system: true,
            timer_id: timer_id.into(),
            ..Default::default()
        }
    }
}

/// Versioned wraps a domain aggregate map alongside its optimistic lock version.
#[derive(Debug, Clone)]
pub struct Versioned {
    pub value: Map<String, Value>,
    pub version: i64,
}

/// EventEnvelope carries a CloudEvents-compatible domain event persisted in the transactional outbox.
#[derive(Debug, Clone)]
pub struct EventEnvelope {
    pub event_id: String,
    pub event_type: String,
    pub channel: String,
    pub ordering_key: String,
    pub correlation_id: String,
    pub traceparent: String,
    pub occurred_at: DateTime<Utc>,
    pub payload: Map<String, Value>,
}

/// OutboxMessage wraps an EventEnvelope with relay state.
#[derive(Debug, Clone)]
pub struct OutboxMessage {
    pub envelope: EventEnvelope,
    pub published: bool,
    pub attempts: i32,
}

/// ScheduledTimer mirrors a persistent FSM timer row in portloom_timers.
#[derive(Debug, Clone)]
pub struct ScheduledTimer {
    pub timer_id: String,
    pub slice_name: String,
    pub aggregate_id: String,
    pub timer_name: String,
    pub flow_name: String,
    pub in_states: Vec<String>,
    pub due_at: DateTime<Utc>,
    pub repeat_every: Duration,
    pub has_repeat: bool,
    pub max_occurrences: Option<i32>,
    pub occurrences_fired: i32,
    pub cancelled: bool,
    pub completed: bool,
}

impl ScheduledTimer {
    pub fn is_active(&self) -> bool {
        !self.cancelled && !self.completed
    }

    pub fn cancel(&self) -> Self {
        let mut copy = self.clone();
        copy.cancelled = true;
        copy
    }

    pub fn after_firing(&self) -> Self {
        let mut next = self.clone();
        let next_count = self.occurrences_fired + 1;
        let can_repeat = self.has_repeat
            && !self.repeat_every.is_zero()
            && self.max_occurrences.is_none_or(|max| next_count < max);
        next.occurrences_fired = next_count;
        if can_repeat {
            let delta = chrono::Duration::from_std(self.repeat_every)
                .unwrap_or_else(|_| chrono::Duration::zero());
            next.due_at = self.due_at + delta;
            next.cancelled = false;
            next.completed = false;
        } else {
            next.cancelled = false;
            next.completed = true;
        }
        next
    }
}

/// Supported closed-world filter comparison operators.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterOp {
    Eq,
    Neq,
    In,
    Gt,
    Gte,
    Lt,
    Lte,
    Contains,
    ContainsIgnoreCase,
    StartsWith,
    IsNull,
    Unknown(String),
}

impl FilterOp {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "eq" => Self::Eq,
            "neq" => Self::Neq,
            "in" => Self::In,
            "gt" => Self::Gt,
            "gte" => Self::Gte,
            "lt" => Self::Lt,
            "lte" => Self::Lte,
            "contains" => Self::Contains,
            "containsIgnoreCase" => Self::ContainsIgnoreCase,
            "startsWith" => Self::StartsWith,
            "isNull" => Self::IsNull,
            other => Self::Unknown(other.to_string()),
        }
    }
}

/// FilterComparison represents a single predicate on a field or 1:N child path.
#[derive(Debug, Clone)]
pub struct FilterComparison {
    pub field: String,
    pub op: FilterOp,
    pub value: Value,
}

/// SortCriteria describes one ORDER BY entry.
#[derive(Debug, Clone)]
pub struct SortCriteria {
    pub field: String,
    pub direction: String,
}

/// SearchRequest captures closed-world search predicates, pagination, and sort rules.
#[derive(Debug, Clone)]
pub struct SearchRequest {
    pub filters: Vec<FilterComparison>,
    pub page: usize,
    pub size: usize,
    pub sort: Vec<SortCriteria>,
}

impl Default for SearchRequest {
    fn default() -> Self {
        Self {
            filters: Vec::new(),
            page: 0,
            size: 20,
            sort: Vec::new(),
        }
    }
}

/// SearchResponse represents a paginated search response.
#[derive(Debug, Clone)]
pub struct SearchResponse {
    pub items: Vec<Versioned>,
    pub page: usize,
    pub size: usize,
    pub total_elements: i64,
}

impl SearchResponse {
    pub fn total_pages(&self) -> usize {
        if self.size == 0 {
            return 0;
        }
        let total = self.total_elements.max(0) as usize;
        total.div_ceil(self.size)
    }

    pub fn has_next(&self) -> bool {
        self.page + 1 < self.total_pages()
    }
}

/// Parsed exact decimal representation (arbitrary precision sign + integer + fraction digits).
#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedDecimal {
    negative: bool,
    int_digits: String,
    frac_digits: String,
}

fn parse_decimal(raw: &str) -> Result<ParsedDecimal, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty decimal string".to_string());
    }
    let (negative, rest) = if let Some(s) = trimmed.strip_prefix('-') {
        (true, s)
    } else if let Some(s) = trimmed.strip_prefix('+') {
        (false, s)
    } else {
        (false, trimmed)
    };
    if rest.is_empty() {
        return Err(format!("invalid decimal '{raw}'"));
    }
    let mut parts = rest.split('.');
    let int_part = parts.next().unwrap_or("");
    let frac_part = parts.next();
    if parts.next().is_some() {
        return Err(format!("invalid decimal '{raw}'"));
    }
    if int_part.is_empty() && frac_part.unwrap_or("").is_empty() {
        return Err(format!("invalid decimal '{raw}'"));
    }
    if !int_part.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("invalid decimal '{raw}'"));
    }
    let frac = frac_part.unwrap_or("");
    if !frac.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("invalid decimal '{raw}'"));
    }
    let int_norm = int_part.trim_start_matches('0');
    let int_digits = if int_norm.is_empty() {
        "0".to_string()
    } else {
        int_norm.to_string()
    };
    let frac_digits = frac.trim_end_matches('0').to_string();
    let is_zero = int_digits == "0" && frac_digits.is_empty();
    Ok(ParsedDecimal {
        negative: negative && !is_zero,
        int_digits,
        frac_digits,
    })
}

/// Validates that `raw` is a valid decimal string.
pub fn is_valid_decimal(raw: &str) -> bool {
    parse_decimal(raw).is_ok()
}

/// Exact comparison of two decimal strings without floating-point rounding.
pub fn compare_decimals(a: &str, b: &str) -> Result<Ordering, String> {
    let da = parse_decimal(a)?;
    let db = parse_decimal(b)?;
    match (da.negative, db.negative) {
        (true, false) => return Ok(Ordering::Less),
        (false, true) => return Ok(Ordering::Greater),
        _ => {}
    }
    let mag_ord = compare_magnitude(&da, &db);
    Ok(if da.negative { mag_ord.reverse() } else { mag_ord })
}

fn compare_magnitude(a: &ParsedDecimal, b: &ParsedDecimal) -> Ordering {
    match a.int_digits.len().cmp(&b.int_digits.len()) {
        Ordering::Equal => {}
        ord => return ord,
    }
    match a.int_digits.cmp(&b.int_digits) {
        Ordering::Equal => {}
        ord => return ord,
    }
    let max_len = a.frac_digits.len().max(b.frac_digits.len());
    let ab = a.frac_digits.as_bytes();
    let bb = b.frac_digits.as_bytes();
    for i in 0..max_len {
        let ca = ab.get(i).copied().unwrap_or(b'0');
        let cb = bb.get(i).copied().unwrap_or(b'0');
        match ca.cmp(&cb) {
            Ordering::Equal => {}
            ord => return ord,
        }
    }
    Ordering::Equal
}

/// Formats a decimal string to the given fractional scale (e.g. `"1490"` -> `"1490.00"`).
pub fn format_decimal(raw: &str, scale: usize) -> Result<String, String> {
    let d = parse_decimal(raw)?;
    let sign = if d.negative { "-" } else { "" };
    if scale == 0 {
        return Ok(format!("{sign}{}", d.int_digits));
    }
    let mut frac = d.frac_digits;
    if frac.len() > scale {
        frac.truncate(scale);
    } else {
        while frac.len() < scale {
            frac.push('0');
        }
    }
    Ok(format!("{sign}{}.{}", d.int_digits, frac))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_decimal_comparison_and_formatting() {
        assert_eq!(compare_decimals("1490.00", "500.00").unwrap(), Ordering::Greater);
        assert_eq!(compare_decimals("120.00", "500.00").unwrap(), Ordering::Less);
        assert_eq!(compare_decimals("500", "500.00").unwrap(), Ordering::Equal);
        assert_eq!(format_decimal("1490", 2).unwrap(), "1490.00");
        assert_eq!(format_decimal("820.5", 2).unwrap(), "820.50");
        assert_eq!(format_decimal("1490.0000", 2).unwrap(), "1490.00");
        assert_eq!(format_decimal("-10.5", 2).unwrap(), "-10.50");
        assert!(compare_decimals("abc", "1.0").is_err());
    }
}
