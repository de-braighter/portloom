use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;

static ISO_DURATION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$",
    )
    .expect("valid ISO-8601 duration regex")
});

/// Parses an ISO-8601 duration such as `"PT1.2S"`, `"PT24H"`, `"PT48H"`, or `"P2D"`.
pub fn parse_iso_duration(raw: &str) -> Result<Duration, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "P" || trimmed == "PT" {
        return Err(format!("invalid ISO-8601 duration '{raw}'"));
    }
    let caps = ISO_DURATION_RE
        .captures(trimmed)
        .ok_or_else(|| format!("invalid ISO-8601 duration '{raw}'"))?;
    let mut total = Duration::ZERO;

    let add_int = |idx: usize, unit_secs: u64, acc: &mut Duration| -> Result<(), String> {
        if let Some(m) = caps.get(idx) {
            let v: u64 = m
                .as_str()
                .parse()
                .map_err(|_| format!("invalid duration component '{}'", m.as_str()))?;
            let part = v
                .checked_mul(unit_secs)
                .ok_or_else(|| format!("duration overflow in '{raw}'"))?;
            *acc = acc
                .checked_add(Duration::from_secs(part))
                .ok_or_else(|| format!("duration overflow in '{raw}'"))?;
        }
        Ok(())
    };

    add_int(1, 365 * 24 * 3600, &mut total)?;
    add_int(2, 30 * 24 * 3600, &mut total)?;
    add_int(3, 7 * 24 * 3600, &mut total)?;
    add_int(4, 24 * 3600, &mut total)?;
    add_int(5, 3600, &mut total)?;
    add_int(6, 60, &mut total)?;

    if let Some(m) = caps.get(7) {
        let secs: f64 = m
            .as_str()
            .parse()
            .map_err(|_| format!("invalid duration seconds '{}'", m.as_str()))?;
        total += Duration::from_secs_f64(secs);
    }
    Ok(total)
}

/// Formats a `Duration` into canonical ISO-8601 duration notation (e.g. `"PT24H"`).
pub fn format_iso_duration(d: Duration) -> String {
    if d.is_zero() {
        return "PT0S".to_string();
    }
    let mut secs = d.as_secs();
    let nanos = d.subsec_nanos();
    let hours = secs / 3600;
    secs %= 3600;
    let mins = secs / 60;
    secs %= 60;

    let mut out = String::from("PT");
    if hours > 0 {
        out.push_str(&format!("{hours}H"));
    }
    if mins > 0 {
        out.push_str(&format!("{mins}M"));
    }
    if secs > 0 || nanos > 0 {
        if nanos == 0 {
            out.push_str(&format!("{secs}S"));
        } else {
            let frac = format!("{nanos:09}");
            let trimmed = frac.trim_end_matches('0');
            out.push_str(&format!("{secs}.{trimmed}S"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_formats_durations() {
        assert_eq!(parse_iso_duration("PT1.2S").unwrap(), Duration::from_millis(1200));
        assert_eq!(parse_iso_duration("PT24H").unwrap(), Duration::from_secs(86400));
        assert_eq!(parse_iso_duration("PT48H").unwrap(), Duration::from_secs(172800));
        assert_eq!(parse_iso_duration("P2D").unwrap(), Duration::from_secs(172800));
        assert_eq!(format_iso_duration(Duration::from_secs(86400)), "PT24H");
        assert_eq!(format_iso_duration(Duration::from_millis(1200)), "PT1.2S");
        assert!(parse_iso_duration("PT").is_err());
    }
}
