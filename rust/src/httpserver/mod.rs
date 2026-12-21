pub mod auth;
pub mod schema_validator;

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, delete, get, patch, post, put};
use serde_json::{Map, Value};

use crate::core::{
    ExecutionContext, FilterComparison, FilterOp, SearchRequest, SearchResponse, SortCriteria,
};
use crate::errors::ProblemError;
use crate::httpserver::auth::{Authenticator, SecurityConfig};
use crate::httpserver::schema_validator::{validate_path_params, validate_request_body};
use crate::runtime::mapper::map_domain_to_wire;
use crate::runtime::{Engine, FlowResult};
use crate::spec::{Document, PathOperation, sanitized_json};

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub openapi_path: String,
    pub cors_origin: String,
    pub security: SecurityConfig,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            openapi_path: "/openapi.json".to_string(),
            cors_origin: "http://localhost:4200".to_string(),
            security: SecurityConfig::default(),
        }
    }
}

#[derive(Clone)]
struct AppState {
    engine: Arc<Engine>,
    auth: Arc<Authenticator>,
    security_enabled: bool,
    sanitized_openapi: Arc<Vec<u8>>,
}

#[derive(Clone)]
struct CorsConfig {
    allowed_origin: String,
}

/// Builds an `axum::Router` mounting sanitized `GET /openapi.json` and every OpenAPI path
/// declaring `x-portloom.flow`, wrapped with CORS exposing `ETag`.
pub fn build_router(engine: Arc<Engine>, cfg: ServerConfig) -> Result<Router, String> {
    let openapi_path = if cfg.openapi_path.is_empty() {
        "/openapi.json".to_string()
    } else {
        cfg.openapi_path
    };
    let cors_origin = if cfg.cors_origin.is_empty() {
        "http://localhost:4200".to_string()
    } else {
        cfg.cors_origin
    };
    let sanitized = sanitized_json(&engine.doc).map_err(|e| format!("sanitize openapi: {e}"))?;
    let security_enabled = cfg.security.enabled;
    let state = AppState {
        engine: Arc::clone(&engine),
        auth: Arc::new(Authenticator::new(cfg.security)),
        security_enabled,
        sanitized_openapi: Arc::new(sanitized),
    };

    let mut router = Router::new().route(
        &openapi_path,
        get(|State(st): State<AppState>| async move {
            let mut resp = (StatusCode::OK, (*st.sanitized_openapi).clone()).into_response();
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            resp
        }),
    );

    for op in &engine.doc.path_operations {
        let captured = op.clone();
        let handler = move |State(st): State<AppState>,
                            headers: HeaderMap,
                            path_params: Option<Path<HashMap<String, String>>>,
                            Query(query): Query<HashMap<String, String>>,
                            req: Request<Body>| {
            let op_inner = captured.clone();
            async move {
                let params = path_params.map(|p| p.0).unwrap_or_default();
                handle_operation(st, op_inner, headers, params, query, req).await
            }
        };
        let mr: MethodRouter<AppState> = match op.method.as_str() {
            "GET" => get(handler),
            "POST" => post(handler),
            "PUT" => put(handler),
            "PATCH" => patch(handler),
            "DELETE" => delete(handler),
            _ => continue,
        };
        router = router.route(&op.path, mr);
    }

    let cors = CorsConfig {
        allowed_origin: cors_origin,
    };
    Ok(router
        .with_state(state)
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            let cors_cfg = cors.clone();
            async move { cors_middleware(cors_cfg, req, next).await }
        })))
}

/// Applies the same CORS layer to an arbitrary `Router` (including demo routes).
pub fn wrap_cors(router: Router, cors_origin: String) -> Router {
    let cors = CorsConfig {
        allowed_origin: if cors_origin.is_empty() {
            "http://localhost:4200".to_string()
        } else {
            cors_origin
        },
    };
    router.layer(middleware::from_fn(move |req: Request, next: Next| {
        let cors_cfg = cors.clone();
        async move { cors_middleware(cors_cfg, req, next).await }
    }))
}

async fn cors_middleware(cfg: CorsConfig, req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let req_headers = req
        .headers()
        .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        .unwrap_or("Content-Type, Authorization, If-Match, X-Correlation-Id")
        .to_string();
    let is_options = req.method() == Method::OPTIONS;

    let mut resp = if is_options {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };

    let allow_origin = if cfg.allowed_origin == "*" {
        if !origin.is_empty() {
            origin
        } else {
            "*".to_string()
        }
    } else if origin.is_empty() || origin == cfg.allowed_origin {
        cfg.allowed_origin
    } else if matches!(
        origin.as_str(),
        "http://localhost:4200" | "http://localhost:4201" | "http://localhost:4202"
    ) {
        origin
    } else {
        String::new()
    };

    let hdrs = resp.headers_mut();
    if !allow_origin.is_empty() {
        if let Ok(val) = HeaderValue::from_str(&allow_origin) {
            hdrs.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
        }
        if allow_origin != "*" {
            hdrs.insert(header::VARY, HeaderValue::from_static("Origin"));
        }
    }
    hdrs.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    if let Ok(val) = HeaderValue::from_str(&req_headers) {
        hdrs.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, val);
    }
    hdrs.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("ETag"),
    );
    resp
}

async fn handle_operation(
    st: AppState,
    op: PathOperation,
    headers: HeaderMap,
    path_params: HashMap<String, String>,
    query: HashMap<String, String>,
    req: Request<Body>,
) -> Response {
    let actor = match st.auth.authenticate_and_authorize(&op, &headers).await {
        Ok(a) => a,
        Err(err) => return err.into_problem_response(),
    };
    if let Err(err) = validate_path_params(&op, &path_params) {
        return err.into_problem_response();
    }

    let is_search = op.binding.flow.flow == "search";
    let key = path_params
        .get(&op.binding.key_param)
        .cloned()
        .unwrap_or_default();

    let mut body_val: Option<Value> = None;
    let max_body_bytes: usize = 10 * 1024 * 1024;
    let body_bytes = match to_bytes(req.into_body(), max_body_bytes).await {
        Ok(b) => b,
        Err(e) => {
            let msg = e.to_string();
            if msg.to_ascii_lowercase().contains("length limit") {
                return ProblemError::payload_too_large(max_body_bytes).into_problem_response();
            }
            return ProblemError::field_validation(
                &op.operation_id,
                "payload",
                "invalid request payload",
            )
            .into_problem_response();
        }
    };
    if is_search || !op.request_schema_ref.is_empty() {
        if !body_bytes.iter().all(|b| b.is_ascii_whitespace()) {
            match serde_json::from_slice::<Value>(&body_bytes) {
                Ok(v) => body_val = Some(v),
                Err(e) => {
                    return ProblemError::field_validation(
                        &op.operation_id,
                        "payload",
                        e.to_string(),
                    )
                    .into_problem_response();
                }
            }
        }
        if let Err(err) = validate_request_body(&st.engine.doc, &op, is_search, body_val.as_ref()) {
            return err.into_problem_response();
        }
    }

    let mut search_req: Option<SearchRequest> = None;
    let mut input_map: Option<Map<String, Value>> = None;
    if is_search {
        match parse_search_request(&st.engine.doc, &op, &query, body_val.as_ref()) {
            Ok(sr) => search_req = Some(sr),
            Err(err) => return err.into_problem_response(),
        }
    } else if let Some(Value::Object(m)) = body_val {
        input_map = Some(m);
    }

    let if_match = match parse_if_match(
        headers
            .get("if-match")
            .map(|value| value.to_str().unwrap_or("")),
    ) {
        Ok(value) => value,
        Err(error) => return error.into_problem_response(),
    };
    let exec_ctx = ExecutionContext {
        actor,
        correlation_id: header_str(&headers, "x-correlation-id"),
        traceparent: header_str(&headers, "traceparent"),
        if_match,
        is_system: false,
        timer_id: String::new(),
        security_enabled: st.security_enabled,
    };

    let res = match st
        .engine
        .execute_flow(
            &op.binding.flow,
            &key,
            input_map.as_ref(),
            search_req.as_ref(),
            &exec_ctx,
            None,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return err.into_problem_response(),
    };

    if let Some(page) = res.search_page {
        return write_search_response(&st.engine, &op, page);
    }
    write_flow_response(&st.engine, &op, res)
}

fn write_search_response(engine: &Engine, op: &PathOperation, page: SearchResponse) -> Response {
    let Some(sl) = engine.doc.extension.slices.get(&op.binding.flow.slice) else {
        return ProblemError::not_found("slice", &op.binding.flow.slice).into_problem_response();
    };
    let item_schema_ref =
        if !op.response_schema_ref.is_empty() && !op.response_schema_ref.ends_with("PageDto") {
            &op.response_schema_ref
        } else {
            &sl.model.from_schema
        };
    let mut items = Vec::with_capacity(page.items.len());
    for entry in &page.items {
        if sl.http.is_some() {
            items.push(Value::Object(entry.value.clone()));
            continue;
        }
        match map_domain_to_wire(
            &engine.doc,
            sl,
            &engine.hooks,
            &entry.value,
            item_schema_ref,
        ) {
            Ok(wire) => items.push(Value::Object(wire)),
            Err(err) => return err.into_problem_response(),
        }
    }
    let total_pages = page.total_pages();
    let has_next = page.has_next();
    let mut payload = Map::new();
    payload.insert("items".to_string(), Value::Array(items));
    payload.insert("page".to_string(), Value::from(page.page));
    payload.insert("size".to_string(), Value::from(page.size));
    payload.insert(
        "totalElements".to_string(),
        Value::from(page.total_elements),
    );
    payload.insert("totalPages".to_string(), Value::from(total_pages));
    payload.insert("hasNext".to_string(), Value::Bool(has_next));
    json_response(StatusCode::OK, Value::Object(payload), None)
}

fn write_flow_response(engine: &Engine, op: &PathOperation, res: FlowResult) -> Response {
    let Some(sl) = engine.doc.extension.slices.get(&op.binding.flow.slice) else {
        return ProblemError::not_found("slice", &op.binding.flow.slice).into_problem_response();
    };
    let mut body = if sl.http.is_some() {
        res.value.unwrap_or_default()
    } else if let Some(val) = &res.value {
        match map_domain_to_wire(&engine.doc, sl, &engine.hooks, val, &op.response_schema_ref) {
            Ok(w) => w,
            Err(err) => return err.into_problem_response(),
        }
    } else {
        Map::new()
    };

    if op.binding.include_allowed_flows {
        let allowed_ops = engine.allowed_http_operation_ids(&sl.name, &res.allowed_flows);
        let blocked_ops = engine.blocked_http_operation_ids(&sl.name, &res.blocked_flows);
        body.insert(
            "_allowedFlows".to_string(),
            Value::Array(allowed_ops.into_iter().map(Value::String).collect()),
        );
        let mut blocked_map = Map::new();
        for (k, v) in blocked_ops {
            blocked_map.insert(k, Value::String(v));
        }
        body.insert("_blockedFlows".to_string(), Value::Object(blocked_map));
        body.insert(
            "allowedTransitions".to_string(),
            Value::Array(res.allowed_flows.into_iter().map(Value::String).collect()),
        );
    }

    let status = StatusCode::from_u16(op.success_status).unwrap_or(StatusCode::OK);
    let etag = format!("\"{}\"", res.version);
    json_response(status, Value::Object(body), Some(etag))
}

fn parse_search_request(
    doc: &Document,
    op: &PathOperation,
    query: &HashMap<String, String>,
    body: Option<&Value>,
) -> Result<SearchRequest, ProblemError> {
    let mut page = parse_pagination(query.get("page"), "page", 0, 0)?;
    let mut size = parse_pagination(query.get("size"), "size", 20, 1)?;
    let mut sort_field = query.get("sortField").cloned().unwrap_or_default();
    let mut sort_dir = query.get("sortDirection").cloned().unwrap_or_default();

    let mut raw_filters = Map::new();
    if let Some(Value::Object(m)) = body {
        if let Some(Value::Object(nested)) = m.get("filters") {
            for (k, v) in nested {
                raw_filters.insert(k.clone(), v.clone());
            }
            if let Some(pv) = m.get("page").and_then(|v| v.as_i64()) {
                page = pv;
            }
            if let Some(sv) = m.get("size").and_then(|v| v.as_i64()) {
                size = sv;
            }
            if let Some(sf) = m.get("sortField").and_then(|v| v.as_str()) {
                if !sf.is_empty() {
                    sort_field = sf.to_string();
                }
            }
            if let Some(sd) = m.get("sortDirection").and_then(|v| v.as_str()) {
                if !sd.is_empty() {
                    sort_dir = sd.to_string();
                }
            }
        } else {
            for (k, v) in m {
                raw_filters.insert(k.clone(), v.clone());
            }
        }
    }

    let filter_schemas = if !op.search_filter_schemas.is_empty() {
        &op.search_filter_schemas
    } else if let Some(req_schema) = doc.resolve_schema_ref(&op.request_schema_ref) {
        &req_schema.properties
    } else {
        &op.search_filter_schemas
    };

    let mut filters = Vec::new();
    for (key, val) in raw_filters {
        if val.is_null() {
            continue;
        }
        let Some(ps) = filter_schemas.get(&key) else {
            return Err(ProblemError::field_validation(
                &op.binding.flow.slice,
                key,
                "is not an allowed search filter",
            ));
        };
        let (target_field, filter_op) = if let Some(fr) = &ps.filter {
            (
                if fr.field.is_empty() {
                    key.clone()
                } else {
                    fr.field.clone()
                },
                if fr.op.is_empty() {
                    FilterOp::Eq
                } else {
                    FilterOp::parse(&fr.op)
                },
            )
        } else {
            (key.clone(), FilterOp::Eq)
        };
        filters.push(FilterComparison {
            field: target_field,
            op: filter_op,
            value: val,
        });
    }

    if page < 0 {
        return Err(ProblemError::field_validation(
            "request",
            "page",
            "must be an integer >= 0",
        ));
    }
    if size < 1 {
        return Err(ProblemError::field_validation(
            "request",
            "size",
            "must be an integer >= 1",
        ));
    }
    let page = page as usize;
    let max_page = if op.binding.max_page_size > 0 {
        op.binding.max_page_size
    } else {
        100
    };
    let size = size.max(1).min(max_page as i64) as usize;

    let mut sort = Vec::new();
    if !sort_field.trim().is_empty() {
        let dir = if sort_dir.eq_ignore_ascii_case("DESC") {
            "DESC"
        } else {
            "ASC"
        };
        sort.push(SortCriteria {
            field: sort_field,
            direction: dir.to_string(),
        });
    } else if let Some(def) = &op.binding.default_sort {
        if !def.field.is_empty() {
            sort.push(SortCriteria {
                field: def.field.clone(),
                direction: def.direction.clone(),
            });
        }
    }

    Ok(SearchRequest {
        filters,
        page,
        size,
        sort,
    })
}

fn header_str(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}

fn parse_if_match(header: Option<&str>) -> Result<Option<i64>, ProblemError> {
    let Some(raw) = header else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    let pattern =
        regex::Regex::new(r#"^(?:(?:W/)?"([0-9]+)"|([0-9]+))$"#).expect("constant ETag pattern");
    if let Some(captures) = pattern.captures(trimmed) {
        if let Some(value) = captures.get(1).or_else(|| captures.get(2)) {
            if let Ok(n) = value.as_str().parse::<i64>() {
                if n <= 9_007_199_254_740_991 {
                    return Ok(Some(n));
                }
            }
        }
    }
    Err(ProblemError::field_validation(
        "request",
        "If-Match",
        "must be a valid numeric version ETag",
    ))
}

fn parse_pagination(
    raw: Option<&String>,
    field: &str,
    fallback: i64,
    min: i64,
) -> Result<i64, ProblemError> {
    let Some(raw) = raw else {
        return Ok(fallback);
    };
    let value = raw.trim();
    if !value.starts_with('+') {
        if let Ok(n) = value.parse::<i64>() {
            if n >= min && n <= 9_007_199_254_740_991 {
                return Ok(n);
            }
        }
    }
    Err(ProblemError::field_validation(
        "request",
        field,
        format!("must be an integer >= {min}"),
    ))
}

pub fn json_response(status: StatusCode, payload: Value, etag: Option<String>) -> Response {
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    let mut resp = (status, bytes).into_response();
    let hdrs = resp.headers_mut();
    hdrs.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if let Some(tag) = etag {
        if let Ok(hv) = HeaderValue::from_str(&tag) {
            hdrs.insert(header::ETAG, hv);
        }
    }
    resp
}
