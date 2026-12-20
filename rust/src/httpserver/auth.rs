use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::Utc;
use hmac::{Hmac, Mac};
use http::HeaderMap;
use rsa::pkcs1v15::{Signature, VerifyingKey};
use rsa::signature::Verifier;
use rsa::{BigUint, RsaPublicKey};
use serde_json::{Map, Value};
use sha2::Sha256;
use tokio::sync::{Mutex, RwLock};

use crate::errors::ProblemError;
use crate::spec::PathOperation;

type HmacSha256 = Hmac<Sha256>;

const JWKS_REFRESH_COOLDOWN: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Default)]
pub struct SecurityConfig {
    pub enabled: bool,
    pub jwks_url: String,
    pub hmac_secret: String,
}

/// Verifies RS256 (via JWKS) and optional HS256 Bearer JWTs and enforces OpenAPI scopes.
pub struct Authenticator {
    cfg: SecurityConfig,
    client: reqwest::Client,
    keys: Arc<RwLock<HashMap<String, RsaPublicKey>>>,
    refresh_lock: Arc<Mutex<Option<Instant>>>,
}

impl Authenticator {
    pub fn new(cfg: SecurityConfig) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .expect("build jwks http client");
        Self {
            cfg,
            client,
            keys: Arc::new(RwLock::new(HashMap::new())),
            refresh_lock: Arc::new(Mutex::new(None)),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.cfg.enabled
    }

    fn has_verifier(&self) -> bool {
        !self.cfg.jwks_url.trim().is_empty() || !self.cfg.hmac_secret.trim().is_empty()
    }

    pub async fn authenticate_and_authorize(
        &self,
        op: &PathOperation,
        headers: &HeaderMap,
    ) -> Result<Option<Map<String, Value>>, ProblemError> {
        let scopes: Vec<&str> = op.required_scopes.iter().map(String::as_str).collect();
        self.authenticate_operation(&op.operation_id, op.has_security, &scopes, headers)
            .await
    }

    pub async fn authenticate_scopes(
        &self,
        operation_id: &str,
        required_scopes: &[&str],
        headers: &HeaderMap,
    ) -> Result<Option<Map<String, Value>>, ProblemError> {
        self.authenticate_operation(operation_id, true, required_scopes, headers)
            .await
    }

    async fn authenticate_operation(
        &self,
        operation_id: &str,
        has_security: bool,
        required_scopes: &[&str],
        headers: &HeaderMap,
    ) -> Result<Option<Map<String, Value>>, ProblemError> {
        let auth_header = headers
            .get(http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let (has_bearer, token) = if auth_header.len() > 7
            && auth_header[..7].eq_ignore_ascii_case("Bearer ")
        {
            (true, auth_header[7..].trim())
        } else {
            (false, "")
        };

        if !self.cfg.enabled {
            if has_bearer && !token.is_empty() && self.has_verifier() {
                return Ok(Some(self.verify_jwt(token).await?));
            }
            return Ok(None);
        }

        if !has_security {
            if has_bearer && !token.is_empty() && self.has_verifier() {
                return Ok(Some(self.verify_jwt(token).await?));
            }
            return Ok(None);
        }

        if !has_bearer || token.is_empty() {
            return Err(ProblemError::unauthorized(format!(
                "Missing Bearer token for secured operation '{operation_id}'"
            )));
        }

        let actor = self.verify_jwt(token).await?;
        let mut granted = HashSet::new();
        collect_claim_strings(&mut granted, actor.get("scopes"));

        for req in required_scopes {
            if !granted.contains(*req) {
                return Err(ProblemError::forbidden(*req, operation_id));
            }
        }
        Ok(Some(actor))
    }

    async fn verify_jwt(&self, token: &str) -> Result<Map<String, Value>, ProblemError> {
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() != 3 {
            return Err(ProblemError::unauthorized("Malformed JWT token"));
        }
        let header_bytes = URL_SAFE_NO_PAD
            .decode(parts[0])
            .map_err(|_| ProblemError::unauthorized("Malformed JWT header"))?;
        let payload_bytes = URL_SAFE_NO_PAD
            .decode(parts[1])
            .map_err(|_| ProblemError::unauthorized("Malformed JWT payload"))?;
        let sig_bytes = URL_SAFE_NO_PAD
            .decode(parts[2])
            .map_err(|_| ProblemError::unauthorized("Malformed JWT signature"))?;

        let header: Value = serde_json::from_slice(&header_bytes)
            .map_err(|_| ProblemError::unauthorized("Invalid JWT header JSON"))?;
        let alg = header.get("alg").and_then(|v| v.as_str()).unwrap_or("");
        let kid = header
            .get("kid")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("default");

        let signing_input = format!("{}.{}", parts[0], parts[1]);
        match alg {
            "RS256" => {
                self.verify_rs256(kid, signing_input.as_bytes(), &sig_bytes)
                    .await?
            }
            "HS256" => self.verify_hs256(signing_input.as_bytes(), &sig_bytes)?,
            other => {
                return Err(ProblemError::unauthorized(format!(
                    "Unsupported JWT alg: {other}"
                )))
            }
        }

        let claims: Map<String, Value> = serde_json::from_slice(&payload_bytes)
            .ok()
            .and_then(|v: Value| v.as_object().cloned())
            .ok_or_else(|| ProblemError::unauthorized("Invalid JWT claims JSON"))?;

        let exp = claims
            .get("exp")
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite())
            .ok_or_else(|| {
                ProblemError::unauthorized("JWT token is missing required 'exp' claim")
            })?;
        let now_secs = Utc::now().timestamp();
        if now_secs > (exp as i64) + 5 {
            return Err(ProblemError::unauthorized("JWT token has expired"));
        }

        let mut actor = Map::new();
        let user_id = claims
            .get("userId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| claims.get("sub").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
            .unwrap_or("00000000-0000-0000-0000-000000000001");
        actor.insert("userId".to_string(), Value::String(user_id.to_string()));

        for field in ["tenantId", "email", "displayName"] {
            if let Some(val) = claims.get(field).and_then(|v| v.as_str()) {
                if !val.is_empty() {
                    actor.insert(field.to_string(), Value::String(val.to_string()));
                }
            }
        }

        let roles: Vec<Value> = claims
            .get("roles")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|r| r.as_str().map(|s| Value::String(s.to_string())))
                    .collect()
            })
            .unwrap_or_default();
        actor.insert("roles".to_string(), Value::Array(roles));

        let scopes: Vec<Value> = if let Some(arr) = claims.get("scopes").and_then(|v| v.as_array())
        {
            arr.iter()
                .filter_map(|s| s.as_str().map(|st| Value::String(st.to_string())))
                .collect()
        } else if let Some(scope_str) = claims.get("scope").and_then(|v| v.as_str()) {
            scope_str
                .split_whitespace()
                .map(|s| Value::String(s.to_string()))
                .collect()
        } else {
            Vec::new()
        };
        actor.insert("scopes".to_string(), Value::Array(scopes));
        Ok(actor)
    }

    fn verify_hs256(&self, signing_input: &[u8], sig_bytes: &[u8]) -> Result<(), ProblemError> {
        if self.cfg.hmac_secret.trim().is_empty() {
            return Err(ProblemError::unauthorized(
                "HS256 token presented but no hmac-secret is configured",
            ));
        }
        let mut mac = HmacSha256::new_from_slice(self.cfg.hmac_secret.as_bytes())
            .map_err(|_| ProblemError::unauthorized("Invalid HS256 secret"))?;
        mac.update(signing_input);
        mac.verify_slice(sig_bytes)
            .map_err(|_| ProblemError::unauthorized("Invalid JWT signature"))
    }

    async fn verify_rs256(
        &self,
        kid: &str,
        signing_input: &[u8],
        sig_bytes: &[u8],
    ) -> Result<(), ProblemError> {
        let jwks_url = self.cfg.jwks_url.trim();
        if jwks_url.is_empty() {
            return Err(ProblemError::unauthorized(
                "RS256 token presented but no jwks-url is configured",
            ));
        }
        require_http_jwks_url(jwks_url)?;

        let mut pub_key = self.keys.read().await.get(kid).cloned();
        if pub_key.is_none() {
            let mut last_refresh = self.refresh_lock.lock().await;
            pub_key = self.keys.read().await.get(kid).cloned();
            if pub_key.is_none() {
                let can_refresh = last_refresh
                    .is_none_or(|t| t.elapsed() >= JWKS_REFRESH_COOLDOWN);
                if can_refresh {
                    *last_refresh = Some(Instant::now());
                    self.refresh_jwks(jwks_url).await?;
                    pub_key = self.keys.read().await.get(kid).cloned();
                }
            }
        }
        let Some(key) = pub_key else {
            return Err(ProblemError::unauthorized(format!("Unknown JWK kid: {kid}")));
        };
        let vk = VerifyingKey::<Sha256>::new(key);
        let sig = Signature::try_from(sig_bytes)
            .map_err(|_| ProblemError::unauthorized("Invalid JWT signature encoding"))?;
        vk.verify(signing_input, &sig)
            .map_err(|_| ProblemError::unauthorized("Invalid JWT signature"))
    }

    async fn refresh_jwks(&self, jwks_url: &str) -> Result<(), ProblemError> {
        require_http_jwks_url(jwks_url)?;
        let resp = self
            .client
            .get(jwks_url)
            .send()
            .await
            .map_err(|_| ProblemError::unauthorized("Failed to fetch JWKS"))?;
        let status = resp.status().as_u16();
        if status != 200 {
            return Err(ProblemError::unauthorized(format!(
                "JWKS endpoint returned HTTP {status}"
            )));
        }
        let doc: Value = resp
            .json()
            .await
            .map_err(|e| ProblemError::unauthorized(format!("Failed to parse JWKS JSON: {e}")))?;
        let keys = doc
            .get("keys")
            .and_then(|v| v.as_array())
            .ok_or_else(|| ProblemError::unauthorized("JWKS missing 'keys' array"))?;

        let mut parsed = HashMap::new();
        for k in keys {
            if k.get("kty").and_then(|v| v.as_str()) != Some("RSA") {
                continue;
            }
            let (Some(n_b64), Some(e_b64)) = (
                k.get("n").and_then(|v| v.as_str()),
                k.get("e").and_then(|v| v.as_str()),
            ) else {
                continue;
            };
            let (Ok(n_bytes), Ok(e_bytes)) =
                (URL_SAFE_NO_PAD.decode(n_b64), URL_SAFE_NO_PAD.decode(e_b64))
            else {
                continue;
            };
            let n = BigUint::from_bytes_be(&n_bytes);
            let e = BigUint::from_bytes_be(&e_bytes);
            let Ok(pub_key) = RsaPublicKey::new(n, e) else {
                continue;
            };
            let kid = k
                .get("kid")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("default");
            parsed.insert(kid.to_string(), pub_key);
        }

        let mut cache = self.keys.write().await;
        for (kid, key) in parsed {
            cache.insert(kid, key);
        }
        Ok(())
    }
}

fn require_http_jwks_url(url: &str) -> Result<(), ProblemError> {
    let lower = url.trim().to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or("");
    if rest.is_empty() || rest.starts_with('/') {
        return Err(ProblemError::unauthorized(
            "JWKS URL must use http:// or https:// scheme",
        ));
    }
    Ok(())
}

fn collect_claim_strings(target: &mut HashSet<String>, raw: Option<&Value>) {
    if let Some(Value::Array(arr)) = raw {
        for item in arr {
            if let Some(s) = item.as_str() {
                target.insert(s.to_string());
            }
        }
    }
}
