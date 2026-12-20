pub mod generated;
pub mod hooks;

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::to_bytes;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use chrono::{SecondsFormat, Utc};
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::core::{ExecutionContext, FilterComparison, SearchResponse, Versioned};
use crate::errors::ProblemError;
use crate::httpserver::auth::{Authenticator, SecurityConfig};
use crate::httpserver::json_response;
use crate::runtime::mapper::value_to_display_string;
use crate::runtime::ports::{BindingRequest, BindingResponse, BoxFuture, HttpBindingInvoker};
use crate::runtime::Engine;
use crate::spec::{HttpBinding, HttpOp};

pub const CUST_ACME: &str = "11111111-1111-4111-8111-111111111101";
pub const CUST_NORDIC: &str = "11111111-1111-4111-8111-111111111102";
pub const CUST_HELVETIA: &str = "11111111-1111-4111-8111-111111111103";

pub const ORDER_DRAFT: &str = "22222222-2222-4222-8222-222222222201";
pub const ORDER_SUBMITTED: &str = "22222222-2222-4222-8222-222222222202";
pub const ORDER_REVIEW: &str = "22222222-2222-4222-8222-222222222203";
pub const ORDER_APPROVED: &str = "22222222-2222-4222-8222-222222222204";

pub const PROD_VALVE: &str = "33333333-3333-4333-8333-333333333301";
pub const PROD_SENSOR: &str = "33333333-3333-4333-8333-333333333302";
pub const PROD_PUMP: &str = "33333333-3333-4333-8333-333333333303";

pub const DEMO_TENANT: &str = "88888888-8888-4888-8888-888888888801";

/// In-memory customer and scoring responses for standalone demo mode.
pub struct DemoHttpBindingInvoker {
    customers: HashMap<String, Map<String, Value>>,
}

impl Default for DemoHttpBindingInvoker {
    fn default() -> Self {
        Self::new()
    }
}

impl DemoHttpBindingInvoker {
    pub fn new() -> Self {
        let mut customers = HashMap::new();
        for raw in [
            json!({"id": CUST_ACME, "customerNumber": "CUST-1001", "name": "Acme Industrial GmbH", "blocked": false, "autoApproveLimit": "5000.00"}),
            json!({"id": CUST_NORDIC, "customerNumber": "CUST-1002", "name": "Nordic Robotics AB", "blocked": false, "autoApproveLimit": "12500.00"}),
            json!({"id": CUST_HELVETIA, "customerNumber": "CUST-1003", "name": "Helvetia Precision AG", "blocked": true, "autoApproveLimit": "0.00"}),
        ] {
            if let Some(obj) = raw.as_object().cloned() {
                let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                customers.insert(id, obj);
            }
        }
        Self { customers }
    }
}

impl HttpBindingInvoker for DemoHttpBindingInvoker {
    fn invoke<'a>(
        &'a self,
        slice_name: &'a str,
        flow_name: &'a str,
        _binding: &'a HttpBinding,
        _op: &'a HttpOp,
        key: &'a str,
        request: BindingRequest<'a>,
        _idempotency_key: &'a str,
        _exec_ctx: &'a ExecutionContext,
    ) -> BoxFuture<'a, Result<Option<BindingResponse>, ProblemError>> {
        Box::pin(async move {
            if slice_name == "customer" && flow_name == "read" {
                return Ok(self
                    .customers
                    .get(key)
                    .cloned()
                    .map(|m| BindingResponse::Json(Value::Object(m))));
            }
            if slice_name == "customer" && flow_name == "search" {
                let (filters, page, size) = match request {
                    BindingRequest::Search(sr) => {
                        (sr.filters.as_slice(), sr.page, sr.size.max(1))
                    }
                    _ => (&[][..], 0, 20),
                };
                let mut matched: Vec<Versioned> = self
                    .customers
                    .values()
                    .filter(|c| matches_demo_customer(c, filters))
                    .map(|c| Versioned {
                        value: c.clone(),
                        version: 0,
                    })
                    .collect();
                matched.sort_by(|a, b| {
                    let an = a
                        .value
                        .get("customerNumber")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let bn = b
                        .value
                        .get("customerNumber")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    an.cmp(bn)
                });
                let total = matched.len() as i64;
                let start = page.saturating_mul(size).min(matched.len());
                let end = start.saturating_add(size).min(matched.len());
                return Ok(Some(BindingResponse::Search(SearchResponse {
                    items: matched[start..end].to_vec(),
                    page,
                    size,
                    total_elements: total,
                })));
            }
            if slice_name == "scoring" && flow_name == "creditCheck" {
                let val = json!({ "solvent": true });
                return Ok(Some(BindingResponse::Json(val)));
            }
            Ok(None)
        })
    }
}

fn matches_demo_customer(c: &Map<String, Value>, filters: &[FilterComparison]) -> bool {
    for f in filters {
        match f.field.as_str() {
            "name" => {
                let hay = c
                    .get("name")
                    .map(value_to_display_string)
                    .unwrap_or_default()
                    .to_lowercase();
                let needle = value_to_display_string(&f.value).to_lowercase();
                if !hay.contains(&needle) {
                    return false;
                }
            }
            "blocked" => {
                let want = value_to_display_string(&f.value).eq_ignore_ascii_case("true");
                let got = c.get("blocked").and_then(|v| v.as_bool()).unwrap_or(false);
                if got != want {
                    return false;
                }
            }
            "customerNumber" => {
                let got = c
                    .get("customerNumber")
                    .map(value_to_display_string)
                    .unwrap_or_default();
                if got != value_to_display_string(&f.value) {
                    return false;
                }
            }
            _ => {}
        }
    }
    true
}

/// Inserts the 4 demo orders matching `OrdersApplication.java` and `go/examples/orders/demo.go`.
pub async fn seed_demo_orders(engine: &Engine) -> Result<(), ProblemError> {
    let Some(port) = engine.persistence.get("order") else {
        return Ok(());
    };
    if port.read_versioned(None, ORDER_DRAFT).await?.is_some() {
        return Ok(());
    }
    let seeds = vec![
        json!({
            "id": ORDER_DRAFT,
            "customerId": CUST_ACME,
            "status": "DRAFT",
            "tenantId": DEMO_TENANT,
            "total": { "amount": "1490.00", "currency": "EUR" },
            "lines": [
                { "position": 1, "productId": PROD_VALVE, "quantity": 4 },
                { "position": 2, "productId": PROD_SENSOR, "quantity": 2 }
            ]
        }),
        json!({
            "id": ORDER_SUBMITTED,
            "customerId": CUST_NORDIC,
            "status": "SUBMITTED",
            "tenantId": DEMO_TENANT,
            "total": { "amount": "6400.00", "currency": "EUR" },
            "lines": [
                { "position": 1, "productId": PROD_PUMP, "quantity": 1 }
            ]
        }),
        json!({
            "id": ORDER_REVIEW,
            "customerId": CUST_HELVETIA,
            "status": "UNDER_REVIEW",
            "tenantId": DEMO_TENANT,
            "total": { "amount": "18200.00", "currency": "CHF" },
            "lines": [
                { "position": 1, "productId": PROD_PUMP, "quantity": 3 }
            ]
        }),
        json!({
            "id": ORDER_APPROVED,
            "customerId": CUST_ACME,
            "status": "APPROVED",
            "tenantId": DEMO_TENANT,
            "total": { "amount": "820.50", "currency": "EUR" },
            "lines": [
                { "position": 1, "productId": PROD_SENSOR, "quantity": 5 }
            ]
        }),
    ];
    for s in seeds {
        if let Some(obj) = s.as_object() {
            port.insert(None, obj).await?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Default)]
pub struct DemoConfig {
    pub security: SecurityConfig,
    pub demo_auth: bool,
}

#[derive(Default)]
struct DemoInner {
    pending_mfa_email: String,
    change_sets: IndexMap<String, Value>,
    versions: HashMap<String, i64>,
}

#[derive(Clone)]
struct DemoState {
    inner: Arc<Mutex<DemoInner>>,
    auth: Arc<Authenticator>,
    allow_demo_auth: bool,
}

/// Mounts the demo auth (when security is disabled), status, support, products, and composer routes.
pub fn demo_router() -> Router {
    demo_router_with_config(DemoConfig::default())
}

/// Mounts demo/composer routes enforcing demo-auth gating and JWT scope checks when security is enabled.
pub fn demo_router_with_config(cfg: DemoConfig) -> Router {
    let mut change_sets = seed_change_sets();
    let mut versions = HashMap::new();
    for id in change_sets.keys() {
        versions.insert(id.clone(), 1);
    }
    // Preserve deterministic order.
    let ordered: IndexMap<String, Value> = ["panel-chips", "lead-statement", "jacquard-base", "chip-shadow"]
        .iter()
        .filter_map(|k| change_sets.shift_remove(*k).map(|v| ((*k).to_string(), v)))
        .collect();

    let allow_demo_auth = !cfg.security.enabled || cfg.demo_auth;
    let state = DemoState {
        inner: Arc::new(Mutex::new(DemoInner {
            pending_mfa_email: String::new(),
            change_sets: ordered,
            versions,
        })),
        auth: Arc::new(Authenticator::new(cfg.security)),
        allow_demo_auth,
    };

    Router::new()
        .route("/api/public/system-status", get(handle_system_status))
        .route("/api/auth/login", post(handle_login))
        .route("/api/demo/auth/login", post(handle_login))
        .route("/api/auth/mfa/verify", post(handle_mfa_verify))
        .route("/api/demo/auth/mfa/verify", post(handle_mfa_verify))
        .route("/api/public/support-questions", post(handle_support_question))
        .route("/api/products", get(handle_products))
        .route("/api/composer/change-sets/search", post(handle_cs_search))
        .route("/api/composer/change-sets/{id}", get(handle_cs_get))
        .route(
            "/api/composer/change-sets/{id}/resolve-conflict",
            post(handle_cs_resolve_conflict),
        )
        .route("/api/composer/change-sets/{id}/judge", post(handle_cs_judge))
        .route("/api/composer/change-sets/{id}/promote", post(handle_cs_promote))
        .route("/api/composer/change-sets/{id}/revert", post(handle_cs_revert))
        .route("/api/composer/pull-productive", post(handle_cs_pull_productive))
        .with_state(state)
}

async fn handle_system_status() -> Response {
    json_response(
        StatusCode::OK,
        json!({
            "maintenanceActive": false,
            "bannerMessage": "Connected to Portloom Rust backend."
        }),
        None,
    )
}

async fn handle_products() -> Response {
    json_response(
        StatusCode::OK,
        json!([
            { "id": PROD_VALVE, "sku": "VLV-100", "name": "Hydraulic Valve", "unitPrice": "290.45", "currency": "EUR" },
            { "id": PROD_SENSOR, "sku": "SNS-200", "name": "Optical Sensor", "unitPrice": "164.10", "currency": "EUR" },
            { "id": PROD_PUMP, "sku": "PMP-300", "name": "Axial Pump", "unitPrice": "6400.00", "currency": "EUR" }
        ]),
        None,
    )
}

async fn handle_login(State(st): State<DemoState>, req: Request) -> Response {
    if !st.allow_demo_auth {
        return ProblemError::not_found(
            "Route",
            format!("{} {}", req.method(), req.uri().path()),
        )
        .into_problem_response();
    }
    let body = read_json_map(req).await;
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let password = body.get("password").and_then(|v| v.as_str()).unwrap_or("");
    if email.is_empty() || password.len() < 4 {
        return ProblemError::custom(
            401,
            "Invalid Credentials",
            "INVALID_CREDENTIALS",
            "Please check your email and password.",
        )
        .into_problem_response();
    }
    if email == "mfa@portloom.dev" {
        let mut inner = st.inner.lock().await;
        inner.pending_mfa_email = email;
        return json_response(
            StatusCode::OK,
            json!({
                "step": "MFA_REQUIRED",
                "mfaChallengeId": "challenge-demo-001"
            }),
            None,
        );
    }
    json_response(
        StatusCode::OK,
        json!({
            "step": "AUTHENTICATED",
            "token": "demo-jwt-direct",
            "actor": {
                "userId": "99999999-9999-4999-8999-999999999901",
                "tenantId": DEMO_TENANT,
                "email": email,
                "displayName": "Alex Mercer",
                "roles": ["MANAGER"],
                "scopes": ["orders:read", "orders:write", "orders:approve", "customers:read"]
            }
        }),
        None,
    )
}

async fn handle_mfa_verify(State(st): State<DemoState>, req: Request) -> Response {
    if !st.allow_demo_auth {
        return ProblemError::not_found(
            "Route",
            format!("{} {}", req.method(), req.uri().path()),
        )
        .into_problem_response();
    }
    let body = read_json_map(req).await;
    let code = body.get("code").and_then(|v| v.as_str()).unwrap_or("");
    if code != "123456" {
        return ProblemError::field_validation(
            "auth",
            "code",
            "Verification code must be 123456 in demo mode.",
        )
        .into_problem_response();
    }
    let email = {
        let inner = st.inner.lock().await;
        if inner.pending_mfa_email.is_empty() {
            "mfa@portloom.dev".to_string()
        } else {
            inner.pending_mfa_email.clone()
        }
    };
    json_response(
        StatusCode::OK,
        json!({
            "token": "demo-jwt-mfa",
            "actor": {
                "userId": "99999999-9999-4999-8999-999999999902",
                "tenantId": DEMO_TENANT,
                "email": email,
                "displayName": "Jordan Vance (MFA)",
                "roles": ["MANAGER"],
                "scopes": ["orders:read", "orders:write", "orders:approve", "customers:read"]
            }
        }),
        None,
    )
}

async fn handle_support_question(req: Request) -> Response {
    let _ = read_json_map(req).await;
    let id = Uuid::new_v4().to_string();
    let suffix = id[..4].to_uppercase();
    json_response(
        StatusCode::CREATED,
        json!({
            "ticketId": format!("SUP-{suffix}"),
            "receivedAt": Utc::now().to_rfc3339_opts(SecondsFormat::AutoSi, true)
        }),
        None,
    )
}

async fn handle_cs_search(
    State(st): State<DemoState>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    if let Err(err) = st
        .auth
        .authenticate_scopes("searchChangeSets", &["orders:read"], &headers)
        .await
    {
        return err.into_problem_response();
    }
    let _ = read_json_map(req).await;
    let inner = st.inner.lock().await;
    let items: Vec<Value> = inner
        .change_sets
        .values()
        .map(decorate_change_set)
        .collect();
    let total = items.len();
    json_response(
        StatusCode::OK,
        json!({
            "items": items,
            "page": 0,
            "size": 20,
            "totalElements": total,
            "totalPages": 1,
            "hasNext": false
        }),
        None,
    )
}

async fn handle_cs_get(
    State(st): State<DemoState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = st
        .auth
        .authenticate_scopes("getChangeSet", &["orders:read"], &headers)
        .await
    {
        return err.into_problem_response();
    }
    let inner = st.inner.lock().await;
    let Some(cs) = inner.change_sets.get(&id) else {
        return ProblemError::not_found("ChangeSet", id).into_problem_response();
    };
    let ver = inner.versions.get(&id).copied().unwrap_or(1);
    json_response(StatusCode::OK, decorate_change_set(cs), Some(format!("\"{ver}\"")))
}

async fn handle_cs_resolve_conflict(
    State(st): State<DemoState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    if let Err(err) = st
        .auth
        .authenticate_scopes("resolveChangeSetConflict", &["orders:write"], &headers)
        .await
    {
        return err.into_problem_response();
    }
    let body = read_json_map(req).await;
    let node_id = body.get("nodeId").and_then(|v| v.as_str()).unwrap_or("");
    let resolution = body
        .get("resolution")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("MERGE_IN_TEST");

    let mut inner = st.inner.lock().await;
    let Some(cs) = inner.change_sets.get_mut(&id) else {
        return ProblemError::not_found("ChangeSet", id).into_problem_response();
    };
    let mut any_unresolved = false;
    if let Some(nodes) = cs.get_mut("nodes").and_then(|v| v.as_array_mut()) {
        for n in nodes.iter_mut() {
            if n.get("nodeId").and_then(|v| v.as_str()) == Some(node_id) {
                n["resolution"] = Value::String(resolution.to_string());
                n["productionStatus"] = Value::String(format!(
                    "resolved ({})",
                    resolution.to_lowercase().replace('_', " ")
                ));
            }
            let conflicted = n
                .get("conflicted")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let res = n
                .get("resolution")
                .and_then(|v| v.as_str())
                .unwrap_or("UNRESOLVED");
            if conflicted && res == "UNRESOLVED" {
                any_unresolved = true;
            }
        }
    }
    cs["status"] = Value::String(if any_unresolved { "CONFLICT" } else { "OPEN" }.to_string());
    let decorated = decorate_change_set(cs);
    let ver = inner.versions.entry(id).or_insert(1);
    *ver += 1;
    let etag = format!("\"{}\"", *ver);
    json_response(StatusCode::OK, decorated, Some(etag))
}

async fn handle_cs_judge(
    State(st): State<DemoState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    if let Err(err) = st
        .auth
        .authenticate_scopes("judgeChangeSet", &["orders:write"], &headers)
        .await
    {
        return err.into_problem_response();
    }
    let _ = read_json_map(req).await;
    let mut inner = st.inner.lock().await;
    let Some(cs) = inner.change_sets.get_mut(&id) else {
        return ProblemError::not_found("ChangeSet", id).into_problem_response();
    };
    if has_unresolved_conflict(cs) {
        return ProblemError::custom(
            400,
            "Domain Validation Failed",
            "DOMAIN_VALIDATION_FAILED",
            "Resolve all 3-way node conflicts before judging the gate.",
        )
        .into_problem_response();
    }
    if let Some(checks) = cs.get_mut("gateChecks").and_then(|v| v.as_array_mut()) {
        for c in checks.iter_mut() {
            if c.get("id").and_then(|v| v.as_str()) == Some("dry-run") {
                c["verdict"] = Value::String("PASS".to_string());
                c["detail"] =
                    Value::String("clean merge against production verified".to_string());
            }
        }
    }
    cs["status"] = Value::String("READY".to_string());
    let decorated = decorate_change_set(cs);
    let ver = inner.versions.entry(id).or_insert(1);
    *ver += 1;
    let etag = format!("\"{}\"", *ver);
    json_response(StatusCode::OK, decorated, Some(etag))
}

async fn handle_cs_promote(
    State(st): State<DemoState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    if let Err(err) = st
        .auth
        .authenticate_scopes("promoteChangeSet", &["orders:approve"], &headers)
        .await
    {
        return err.into_problem_response();
    }
    let _ = read_json_map(req).await;
    let mut inner = st.inner.lock().await;
    let Some(cs) = inner.change_sets.get_mut(&id) else {
        return ProblemError::not_found("ChangeSet", id).into_problem_response();
    };
    if cs.get("status").and_then(|v| v.as_str()) != Some("READY") {
        return ProblemError::custom(
            409,
            "Invalid State Transition",
            "INVALID_STATE_TRANSITION",
            "Promote waits for a green gate",
        )
        .into_problem_response();
    }
    let next_prod = cs
        .get("productiveRevision")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        + 1;
    let node_count = cs
        .get("nodes")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    cs["productiveRevision"] = Value::from(next_prod);
    cs["productiveTarget"] = Value::String(format!("concept-map@{next_prod}"));
    cs["metaLine"] = Value::String(format!("{node_count} nodes · into {next_prod}"));
    cs["status"] = Value::String("PROMOTED".to_string());
    let decorated = decorate_change_set(cs);
    let ver = inner.versions.entry(id).or_insert(1);
    *ver += 1;
    let etag = format!("\"{}\"", *ver);
    json_response(StatusCode::OK, decorated, Some(etag))
}

async fn handle_cs_revert(
    State(st): State<DemoState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    if let Err(err) = st
        .auth
        .authenticate_scopes("revertChangeSet", &["orders:write"], &headers)
        .await
    {
        return err.into_problem_response();
    }
    let _ = read_json_map(req).await;
    let mut inner = st.inner.lock().await;
    let Some(cs) = inner.change_sets.get_mut(&id) else {
        return ProblemError::not_found("ChangeSet", id).into_problem_response();
    };
    cs["status"] = Value::String("DROPPED".to_string());
    let decorated = decorate_change_set(cs);
    let ver = inner.versions.entry(id).or_insert(1);
    *ver += 1;
    let etag = format!("\"{}\"", *ver);
    json_response(StatusCode::OK, decorated, Some(etag))
}

async fn handle_cs_pull_productive(
    State(st): State<DemoState>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    if let Err(err) = st
        .auth
        .authenticate_scopes("pullFromProductive", &["orders:write"], &headers)
        .await
    {
        return err.into_problem_response();
    }
    let _ = read_json_map(req).await;
    let inner = st.inner.lock().await;
    let synced = inner
        .change_sets
        .values()
        .filter(|cs| {
            matches!(
                cs.get("status").and_then(|v| v.as_str()),
                Some("OPEN" | "CONFLICT")
            )
        })
        .count();
    json_response(
        StatusCode::OK,
        json!({
            "productiveRevision": 134,
            "syncedCount": synced
        }),
        None,
    )
}

fn decorate_change_set(raw: &Value) -> Value {
    let mut out = raw.as_object().cloned().unwrap_or_default();
    let status = out.get("status").and_then(|v| v.as_str()).unwrap_or("");
    let mut allowed = Vec::new();
    let mut blocked = Map::new();
    if status != "PROMOTED" && status != "DROPPED" {
        if has_unresolved_conflict(raw) {
            blocked.insert(
                "judgeChangeSet".to_string(),
                Value::String(
                    "Resolve all 3-way node conflicts before judging the gate.".to_string(),
                ),
            );
        } else {
            allowed.push(Value::String("judgeChangeSet".to_string()));
        }
        if status == "READY" {
            allowed.push(Value::String("promoteChangeSet".to_string()));
        } else {
            blocked.insert(
                "promoteChangeSet".to_string(),
                Value::String("Promote waits for a green gate".to_string()),
            );
        }
        allowed.push(Value::String("revertChangeSet".to_string()));
    }
    out.insert("_allowedFlows".to_string(), Value::Array(allowed));
    out.insert("_blockedFlows".to_string(), Value::Object(blocked));
    Value::Object(out)
}

fn has_unresolved_conflict(cs: &Value) -> bool {
    let Some(nodes) = cs.get("nodes").and_then(|v| v.as_array()) else {
        return false;
    };
    nodes.iter().any(|n| {
        let conflicted = n
            .get("conflicted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let res = n
            .get("resolution")
            .and_then(|v| v.as_str())
            .unwrap_or("UNRESOLVED");
        conflicted && res == "UNRESOLVED"
    })
}

fn seed_change_sets() -> IndexMap<String, Value> {
    let mut map = IndexMap::new();
    map.insert(
        "panel-chips".to_string(),
        json!({
            "id": "panel-chips",
            "status": "CONFLICT",
            "subtitle": "Chips in tone · sdlc:D-212",
            "metaLine": "3 nodes · fork 128",
            "reason": "Reason sdlc:D-212 \"Chips show their tone\"",
            "testTarget": "concept-map-test@57",
            "productiveTarget": "concept-map@134",
            "forkRevision": 128,
            "testRevision": 57,
            "productiveRevision": 134,
            "writeSummary": "3 nodes, values of test 57",
            "unchangedNodes": "skin:jacquard, markup:node-fields, app:explore",
            "promotionKey": "promote.panel-chips.57",
            "nodes": [
                {"nodeId": "skin:jacquard", "nodeKind": "token role", "removedLine": "--j-ok: step(green,6)", "addedLine": "--j-ok: step(green,5)", "testSummary": "1 token updated", "productionStatus": "equal to fork", "conflicted": false},
                {"nodeId": "markup:node-fields", "nodeKind": "component", "addedLine": "class: tone-{item.tone} on chip", "testSummary": "+1 row · 0 removed", "productionStatus": "equal to fork", "conflicted": false},
                {"nodeId": "app:explore", "nodeKind": "page", "addedLine": "uses markup:node-fields for #panel", "testSummary": "slot binding updated", "productionStatus": "changed at 133 by stibos", "conflicted": true, "resolution": "UNRESOLVED", "forkValue": "#panel → node-fields-v5", "testValue": "#panel → node-fields", "productionValue": "#panel → node-fields-v5\n#head → node-head"}
            ],
            "gateChecks": [
                {"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "vocabulary explore, context long-titles"},
                {"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "cascade, contrast 4.8:1, apps 0.10.0"},
                {"id": "dry-run", "label": "Dry run on production", "verdict": "REFUSED", "detail": "unchanged app:explore moved at 133"}
            ]
        }),
    );
    map.insert(
        "lead-statement".to_string(),
        json!({
            "id": "lead-statement",
            "status": "OPEN",
            "subtitle": "Statement as lead · sdlc:I-88",
            "metaLine": "1 node · fork 131",
            "reason": "Reason sdlc:I-88 \"Promote lead summary typography\"",
            "testTarget": "concept-map-test@58",
            "productiveTarget": "concept-map@134",
            "forkRevision": 131,
            "testRevision": 58,
            "productiveRevision": 134,
            "writeSummary": "1 node, values of test 58",
            "unchangedNodes": "markup:lead-statement",
            "promotionKey": "promote.lead-statement.58",
            "nodes": [
                {"nodeId": "markup:lead-statement", "nodeKind": "component", "addedLine": "font-size: var(--j-lead-lg)", "testSummary": "+1 row · 0 removed", "productionStatus": "equal to fork", "conflicted": false}
            ],
            "gateChecks": [
                {"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "all suites passing"},
                {"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "contrast 5.2:1"},
                {"id": "dry-run", "label": "Dry run on production", "verdict": "PENDING", "detail": "press Ctrl+J (Judge) to verify"}
            ]
        }),
    );
    map.insert(
        "jacquard-base".to_string(),
        json!({
            "id": "jacquard-base",
            "status": "PROMOTED",
            "subtitle": "One shared skin · sdlc:D-205",
            "metaLine": "2 nodes · into 127",
            "reason": "Reason sdlc:D-205 \"Unify jacquard base tokens\"",
            "testTarget": "concept-map-test@51",
            "productiveTarget": "concept-map@127",
            "forkRevision": 125,
            "testRevision": 51,
            "productiveRevision": 127,
            "writeSummary": "2 nodes promoted into 127",
            "unchangedNodes": "skin:jacquard, skin:tokens",
            "promotionKey": "promote.jacquard-base.51",
            "nodes": [
                {"nodeId": "skin:jacquard", "nodeKind": "token role", "addedLine": "--j-surface: slate-950", "testSummary": "promoted at 127", "productionStatus": "promoted", "conflicted": false}
            ],
            "gateChecks": [
                {"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "verified at 127"},
                {"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "clean"},
                {"id": "dry-run", "label": "Dry run on production", "verdict": "PASS", "detail": "committed as 127"}
            ]
        }),
    );
    map.insert(
        "chip-shadow".to_string(),
        json!({
            "id": "chip-shadow",
            "status": "DROPPED",
            "subtitle": "Literal shadow refused",
            "metaLine": "1 node",
            "reason": "Dropped experiment: literal box-shadow violated token rule",
            "testTarget": "concept-map-test@49",
            "productiveTarget": "concept-map@134",
            "forkRevision": 124,
            "testRevision": 49,
            "productiveRevision": 134,
            "writeSummary": "dropped (0 writes)",
            "unchangedNodes": "skin:chip-shadow",
            "promotionKey": "promote.chip-shadow.49",
            "nodes": [],
            "gateChecks": [
                {"id": "rules", "label": "Rules 1 violation", "verdict": "REFUSED", "detail": "literal shadow token prohibited"}
            ]
        }),
    );
    map
}

async fn read_json_map(req: Request) -> Map<String, Value> {
    let Ok(bytes) = to_bytes(req.into_body(), 1024 * 1024).await else {
        return Map::new();
    };
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}
