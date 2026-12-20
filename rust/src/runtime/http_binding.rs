use std::collections::HashMap;
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use reqwest::Method;
use serde_json::{Map, Value};

use crate::core::ExecutionContext;
use crate::errors::ProblemError;
use crate::runtime::mapper::{read_path, value_to_display_string};
use crate::runtime::ports::{BindingRequest, BindingResponse, BoxFuture, HttpBindingInvoker};
use crate::spec::{Document, HttpBinding, HttpOp, RetryPolicy};

static PATH_PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{([^}]+)\}").expect("valid path placeholder regex"));

#[derive(Debug, Clone, Default)]
pub struct UpstreamClientConfig {
    pub base_url: String,
    pub default_headers: HashMap<String, String>,
    pub timeout: Option<Duration>,
}

/// Outbound HTTP binding invoker built on `reqwest` with per-upstream timeout and
/// bounded exponential retry ONLY for idempotent verbs (GET/PUT/DELETE) or POST/PATCH
/// carrying an `Idempotency-Key`.
pub struct ReqwestHttpBindingInvoker {
    doc: Document,
    upstreams: HashMap<String, UpstreamClientConfig>,
    client: reqwest::Client,
    jitter_state: RwLock<u64>,
}

impl ReqwestHttpBindingInvoker {
    pub fn new(doc: Document, upstreams: HashMap<String, UpstreamClientConfig>) -> Self {
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9e37_79b9_7f4a_7c15);
        Self {
            doc,
            upstreams,
            client: reqwest::Client::builder()
                .build()
                .expect("build reqwest client"),
            jitter_state: RwLock::new(seed),
        }
    }

    fn resolve_method_and_path(
        &self,
        upstream_name: &str,
        op: &HttpOp,
    ) -> Result<(String, String), ProblemError> {
        if !op.method.is_empty() && !op.path.is_empty() {
            return Ok((op.method.to_ascii_uppercase(), op.path.clone()));
        }
        if let Some(up_doc) = self.doc.upstream_documents.get(upstream_name) {
            if !op.operation_id.is_empty() {
                if let Some(up_op) = up_doc.operations_by_id.get(&op.operation_id) {
                    return Ok((up_op.method.to_ascii_uppercase(), up_op.path.clone()));
                }
            }
        }
        Err(ProblemError::internal(format!(
            "cannot resolve HTTP method/path for upstream '{upstream_name}' op '{}'",
            op.name
        )))
    }

    fn next_jitter(&self, low_ms: u64, high_ms: u64) -> u64 {
        if high_ms <= low_ms {
            return low_ms;
        }
        let mut s = self.jitter_state.write().map(|g| *g).unwrap_or(1);
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        if let Ok(mut g) = self.jitter_state.write() {
            *g = s;
        }
        low_ms + (s % (high_ms - low_ms + 1))
    }

    async fn sleep_backoff(&self, policy: &RetryPolicy, attempt: usize) {
        let base_ms = if policy.initial_delay.is_zero() {
            200u64
        } else {
            policy.initial_delay.as_millis() as u64
        };
        let shift = attempt.saturating_sub(1).min(10) as u32;
        let delay_ms = match policy.backoff.as_str() {
            "fixed" => base_ms,
            "exponential" => base_ms.saturating_mul(1u64 << shift),
            _ => {
                let exp = base_ms.saturating_mul(1u64 << shift);
                let half = (exp / 2).max(1);
                self.next_jitter(half, exp)
            }
        }
        .min(2000);
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
}

impl HttpBindingInvoker for ReqwestHttpBindingInvoker {
    fn invoke<'a>(
        &'a self,
        _slice_name: &'a str,
        _flow_name: &'a str,
        binding: &'a HttpBinding,
        op: &'a HttpOp,
        key: &'a str,
        request: BindingRequest<'a>,
        idempotency_key: &'a str,
        exec_ctx: &'a ExecutionContext,
    ) -> BoxFuture<'a, Result<Option<BindingResponse>, ProblemError>> {
        Box::pin(async move {
            let upstream_name = &binding.upstream;
            let cfg = self
                .upstreams
                .get(upstream_name)
                .filter(|c| !c.base_url.trim().is_empty())
                .ok_or_else(|| {
                    ProblemError::upstream(
                        upstream_name,
                        503,
                        false,
                        format!("no base URL configured for upstream '{upstream_name}'"),
                    )
                })?;

            let up_spec = self.doc.extension.upstreams.get(upstream_name);
            let (method_str, path_tpl) = self.resolve_method_and_path(upstream_name, op)?;
            let payload_map = match request {
                BindingRequest::Json(Value::Object(m)) => Some(m),
                _ => None,
            };
            let resolved_path = substitute_path_params(&path_tpl, key, payload_map)?;
            let target_url = format!("{}{resolved_path}", cfg.base_url.trim_end_matches('/'));

            let timeout = cfg
                .timeout
                .or_else(|| up_spec.and_then(|u| u.resilience.as_ref().map(|r| r.timeout)))
                .filter(|d| !d.is_zero())
                .unwrap_or(Duration::from_secs(2));

            let retry_policy = up_spec
                .and_then(|u| u.resilience.as_ref())
                .and_then(|r| r.retry.as_ref());

            let is_idempotent = matches!(method_str.as_str(), "GET" | "PUT" | "DELETE")
                || !idempotency_key.trim().is_empty();
            let max_attempts = match retry_policy {
                Some(p) if p.max_attempts > 1 && is_idempotent => p.max_attempts,
                _ => 1,
            };

            let method = Method::from_bytes(method_str.as_bytes())
                .map_err(|e| ProblemError::internal(format!("invalid HTTP method: {e}")))?;

            let body_bytes = if method_str != "GET" && method_str != "DELETE" {
                match request {
                    BindingRequest::Json(v) => Some(
                        serde_json::to_vec(v)
                            .map_err(|e| ProblemError::internal(format!("marshal request: {e}")))?,
                    ),
                    _ => None,
                }
            } else {
                None
            };

            let mut last_detail = "upstream call failed after retries".to_string();
            for attempt in 1..=max_attempts {
                let mut req = self
                    .client
                    .request(method.clone(), &target_url)
                    .timeout(timeout)
                    .header("Accept", "application/json, application/problem+json");
                if let Some(bytes) = &body_bytes {
                    req = req
                        .header("Content-Type", "application/json")
                        .body(bytes.clone());
                }
                for (k, v) in &cfg.default_headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                if !idempotency_key.is_empty() {
                    req = req.header("Idempotency-Key", idempotency_key);
                }
                if !exec_ctx.correlation_id.is_empty() {
                    req = req.header("X-Correlation-Id", &exec_ctx.correlation_id);
                }
                if !exec_ctx.traceparent.is_empty() {
                    req = req.header("traceparent", &exec_ctx.traceparent);
                }

                let resp = match req.send().await {
                    Ok(r) => r,
                    Err(err) => {
                        eprintln!("upstream '{upstream_name}' send error: {err}");
                        last_detail = "upstream request failed".to_string();
                        if attempt < max_attempts {
                            if let Some(pol) = retry_policy {
                                self.sleep_backoff(pol, attempt).await;
                            }
                            continue;
                        }
                        return Err(ProblemError::upstream(upstream_name, 503, true, last_detail));
                    }
                };

                let status = resp.status().as_u16();
                let resp_bytes = match resp.bytes().await {
                    Ok(b) => b,
                    Err(err) => {
                        eprintln!("upstream '{upstream_name}' body read error: {err}");
                        last_detail = "upstream response read failed".to_string();
                        if attempt < max_attempts {
                            if let Some(pol) = retry_policy {
                                self.sleep_backoff(pol, attempt).await;
                            }
                            continue;
                        }
                        return Err(ProblemError::upstream(upstream_name, 503, true, last_detail));
                    }
                };

                if status == 404 {
                    return Ok(None);
                }
                if (200..300).contains(&status) {
                    if status == 204 || resp_bytes.iter().all(|b| b.is_ascii_whitespace()) {
                        return Ok(Some(BindingResponse::Empty));
                    }
                    let decoded: Value = serde_json::from_slice(&resp_bytes).map_err(|e| {
                        ProblemError::internal(format!(
                            "decode upstream response from {upstream_name}: {e}"
                        ))
                    })?;
                    return Ok(Some(BindingResponse::Json(decoded)));
                }
                if is_retryable_status(status) && attempt < max_attempts {
                    if let Some(pol) = retry_policy {
                        self.sleep_backoff(pol, attempt).await;
                    }
                    continue;
                }
                return Err(translate_upstream_error(upstream_name, status, &resp_bytes));
            }
            Err(ProblemError::upstream(upstream_name, 503, true, last_detail))
        })
    }
}

fn substitute_path_params(
    path_tpl: &str,
    key: &str,
    payload: Option<&Map<String, Value>>,
) -> Result<String, ProblemError> {
    let mut missing: Option<String> = None;
    let resolved = PATH_PLACEHOLDER_RE.replace_all(path_tpl, |caps: &regex::Captures<'_>| {
        let param = &caps[1];
        let val = if !key.is_empty() {
            key.to_string()
        } else if let Some(m) = payload {
            read_path(m, param)
                .map(value_to_display_string)
                .unwrap_or_default()
        } else {
            String::new()
        };
        if val.is_empty() {
            missing = Some(param.to_string());
            caps[0].to_string()
        } else {
            encode_path_segment(&val)
        }
    });
    if let Some(param) = missing {
        return Err(ProblemError::internal(format!(
            "missing path parameter '{param}' for HTTP binding path '{path_tpl}'"
        )));
    }
    Ok(resolved.into_owned())
}

fn encode_path_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn is_retryable_status(status: u16) -> bool {
    matches!(status, 502 | 503 | 504)
}

fn translate_upstream_error(upstream_name: &str, status: u16, body: &[u8]) -> ProblemError {
    let raw_text = String::from_utf8_lossy(body).trim().to_string();
    if !raw_text.is_empty() {
        eprintln!("upstream '{upstream_name}' returned HTTP {status}");
    }
    let mut error_code = String::new();
    if raw_text.starts_with('{') {
        if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(body) {
            if let Some(ec) = obj.get("errorCode").and_then(|v| v.as_str()) {
                error_code = ec.to_string();
            }
        }
    }
    match status {
        400 => ProblemError::field_validation(
            upstream_name,
            "request",
            format!("Upstream '{upstream_name}' rejected request (HTTP 400)"),
        ),
        409 => {
            if error_code == "OPTIMISTIC_LOCK_CONFLICT" {
                ProblemError::optimistic_lock(upstream_name, "remote", -1, -1)
            } else {
                ProblemError::invalid_state(upstream_name, "remote", "CONFLICT", Vec::new())
            }
        }
        422 => {
            let code = if error_code.is_empty() {
                "UPSTREAM_DOMAIN_ERROR"
            } else {
                &error_code
            };
            let mut meta = Map::new();
            meta.insert("upstream".to_string(), Value::String(upstream_name.to_string()));
            meta.insert("status".to_string(), Value::from(status));
            ProblemError::domain(
                code,
                format!("Upstream '{upstream_name}' returned domain error (HTTP 422)"),
                meta,
            )
        }
        _ => ProblemError::upstream(
            upstream_name,
            status,
            is_retryable_status(status),
            format!("Upstream returned HTTP {status}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_path_segments_safely() {
        assert_eq!(
            encode_path_segment("11111111-1111-4111-8111-111111111101"),
            "11111111-1111-4111-8111-111111111101"
        );
        assert_eq!(encode_path_segment("a/b c"), "a%2Fb%20c");
    }
}
