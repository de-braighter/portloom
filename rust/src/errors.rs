use std::fmt;

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde_json::{Map, Value};

pub const PROBLEM_BASE_URI: &str = "https://portloom.dev/problems/";

/// Single validation constraint violation.
#[derive(Debug, Clone, Serialize)]
pub struct FieldError {
    pub field: String,
    pub message: String,
}

/// Semantic Portloom error mapping directly onto RFC 9457 `application/problem+json`.
#[derive(Debug, Clone)]
pub struct ProblemError {
    pub status: u16,
    pub title: String,
    pub error_code: String,
    pub detail: String,
    pub metadata: Map<String, Value>,
    pub violations: Vec<FieldError>,
}

impl ProblemError {
    pub fn validation(entity: impl Into<String>, violations: Vec<FieldError>) -> Self {
        let entity = entity.into();
        let detail = if violations.len() == 1 {
            format!("{entity}.{} {}", violations[0].field, violations[0].message)
        } else if violations.len() > 1 {
            format!(
                "{entity} failed validation ({} violations; first: {} {})",
                violations.len(),
                violations[0].field,
                violations[0].message
            )
        } else {
            format!("{entity} failed domain validation")
        };
        let mut metadata = Map::new();
        metadata.insert("entity".to_string(), Value::String(entity));
        metadata.insert(
            "violations".to_string(),
            serde_json::to_value(&violations).unwrap_or(Value::Array(Vec::new())),
        );
        Self {
            status: 400,
            title: "Domain Validation Failed".to_string(),
            error_code: "DOMAIN_VALIDATION_FAILED".to_string(),
            detail,
            metadata,
            violations,
        }
    }

    pub fn field_validation(
        entity: impl Into<String>,
        field: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self::validation(
            entity,
            vec![FieldError {
                field: field.into(),
                message: message.into(),
            }],
        )
    }

    pub fn invalid_state(
        aggregate: impl Into<String>,
        transition: impl Into<String>,
        current_state: impl Into<String>,
        allowed_states: Vec<String>,
    ) -> Self {
        let aggregate = aggregate.into();
        let transition = transition.into();
        let current_state = current_state.into();
        let detail = format!(
            "Transition '{transition}' on {aggregate} is not allowed from state '{current_state}' (allowed: {allowed_states:?})"
        );
        let mut metadata = Map::new();
        metadata.insert("aggregate".to_string(), Value::String(aggregate));
        metadata.insert("transition".to_string(), Value::String(transition));
        metadata.insert("currentState".to_string(), Value::String(current_state));
        metadata.insert(
            "allowedStates".to_string(),
            Value::Array(allowed_states.into_iter().map(Value::String).collect()),
        );
        Self {
            status: 409,
            title: "Invalid State Transition".to_string(),
            error_code: "INVALID_STATE_TRANSITION".to_string(),
            detail,
            metadata,
            violations: Vec::new(),
        }
    }

    pub fn optimistic_lock(
        aggregate: impl Into<String>,
        aggregate_id: impl Into<String>,
        expected_version: i64,
        actual_version: i64,
    ) -> Self {
        let aggregate = aggregate.into();
        let aggregate_id = aggregate_id.into();
        let detail = format!(
            "Concurrent modification detected on {aggregate} '{aggregate_id}': expected version {expected_version} but found {actual_version}"
        );
        let mut metadata = Map::new();
        metadata.insert("aggregate".to_string(), Value::String(aggregate));
        metadata.insert("aggregateId".to_string(), Value::String(aggregate_id));
        metadata.insert("expectedVersion".to_string(), Value::from(expected_version));
        metadata.insert("actualVersion".to_string(), Value::from(actual_version));
        Self {
            status: 409,
            title: "Optimistic Lock Conflict".to_string(),
            error_code: "OPTIMISTIC_LOCK_CONFLICT".to_string(),
            detail,
            metadata,
            violations: Vec::new(),
        }
    }

    pub fn not_found(resource_type: impl Into<String>, resource_id: impl Into<String>) -> Self {
        let resource_type = resource_type.into();
        let resource_id = resource_id.into();
        let detail = format!("{resource_type} with id '{resource_id}' was not found");
        let mut metadata = Map::new();
        metadata.insert("resourceType".to_string(), Value::String(resource_type));
        metadata.insert("resourceId".to_string(), Value::String(resource_id));
        Self {
            status: 404,
            title: "Resource Not Found".to_string(),
            error_code: "RESOURCE_NOT_FOUND".to_string(),
            detail,
            metadata,
            violations: Vec::new(),
        }
    }

    pub fn unauthorized(detail: impl Into<String>) -> Self {
        Self {
            status: 401,
            title: "Unauthorized".to_string(),
            error_code: "AUTHENTICATION_REQUIRED".to_string(),
            detail: detail.into(),
            metadata: Map::new(),
            violations: Vec::new(),
        }
    }

    pub fn forbidden(required_scope: impl Into<String>, operation_id: impl Into<String>) -> Self {
        let required_scope = required_scope.into();
        let operation_id = operation_id.into();
        let detail = format!("Operation '{operation_id}' requires scope '{required_scope}'");
        let mut metadata = Map::new();
        metadata.insert("requiredScope".to_string(), Value::String(required_scope));
        metadata.insert("operationId".to_string(), Value::String(operation_id));
        Self {
            status: 403,
            title: "Forbidden".to_string(),
            error_code: "INSUFFICIENT_SCOPE".to_string(),
            detail,
            metadata,
            violations: Vec::new(),
        }
    }

    pub fn tenant_claim_required(slice_name: impl Into<String>) -> Self {
        let slice_name = slice_name.into();
        let detail = format!(
            "Verified actor must carry a non-empty 'tenantId' claim to access slice '{slice_name}'"
        );
        Self {
            status: 403,
            title: "Tenant Claim Required".to_string(),
            error_code: "TENANT_CLAIM_REQUIRED".to_string(),
            detail,
            metadata: Map::new(),
            violations: Vec::new(),
        }
    }

    pub fn payload_too_large(max_bytes: usize) -> Self {
        Self {
            status: 413,
            title: "Payload Too Large".to_string(),
            error_code: "PAYLOAD_TOO_LARGE".to_string(),
            detail: format!("Request body exceeds maximum allowed size of {max_bytes} bytes."),
            metadata: Map::new(),
            violations: Vec::new(),
        }
    }

    pub fn custom(
        status: u16,
        title: impl Into<String>,
        error_code: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            status,
            title: title.into(),
            error_code: error_code.into(),
            detail: detail.into(),
            metadata: Map::new(),
            violations: Vec::new(),
        }
    }

    pub fn upstream(
        upstream: impl Into<String>,
        status_code: u16,
        retryable: bool,
        detail: impl Into<String>,
    ) -> Self {
        let upstream = upstream.into();
        let detail_text = format!("Upstream '{upstream}' unavailable: {}", detail.into());
        let mut metadata = Map::new();
        metadata.insert("upstream".to_string(), Value::String(upstream));
        metadata.insert("statusCode".to_string(), Value::from(status_code));
        metadata.insert("retryable".to_string(), Value::Bool(retryable));
        Self {
            status: 503,
            title: "Upstream Unavailable".to_string(),
            error_code: "UPSTREAM_UNAVAILABLE".to_string(),
            detail: detail_text,
            metadata,
            violations: Vec::new(),
        }
    }

    pub fn domain(
        error_code: impl Into<String>,
        detail: impl Into<String>,
        metadata: Map<String, Value>,
    ) -> Self {
        Self {
            status: 422,
            title: "Domain Error".to_string(),
            error_code: error_code.into(),
            detail: detail.into(),
            metadata,
            violations: Vec::new(),
        }
    }

    pub fn internal(detail: impl Into<String>) -> Self {
        let msg = detail.into();
        if !msg.is_empty() && msg != "An unexpected internal error occurred." {
            eprintln!("portloom internal error: {msg}");
        }
        Self {
            status: 500,
            title: "Internal Server Error".to_string(),
            error_code: "INTERNAL_ERROR".to_string(),
            detail: "An unexpected internal error occurred.".to_string(),
            metadata: Map::new(),
            violations: Vec::new(),
        }
    }

    pub fn is_code(&self, code: &str) -> bool {
        self.error_code == code
    }

    pub fn to_problem_value(&self) -> Value {
        let slug = self.error_code.to_lowercase().replace('_', "-");
        let mut body = Map::new();
        body.insert(
            "type".to_string(),
            Value::String(format!("{PROBLEM_BASE_URI}{slug}")),
        );
        body.insert("title".to_string(), Value::String(self.title.clone()));
        body.insert("status".to_string(), Value::from(self.status));
        body.insert("detail".to_string(), Value::String(self.detail.clone()));
        body.insert(
            "errorCode".to_string(),
            Value::String(self.error_code.clone()),
        );
        for (k, v) in &self.metadata {
            body.insert(k.clone(), v.clone());
        }
        if !self.violations.is_empty() {
            body.insert(
                "fieldErrors".to_string(),
                serde_json::to_value(&self.violations).unwrap_or(Value::Array(Vec::new())),
            );
        }
        Value::Object(body)
    }

    pub fn into_problem_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let bytes = serde_json::to_vec(&self.to_problem_value()).unwrap_or_default();
        let mut resp = (status, bytes).into_response();
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/problem+json"),
        );
        resp
    }
}

impl fmt::Display for ProblemError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if !self.detail.is_empty() {
            f.write_str(&self.detail)
        } else {
            f.write_str(&self.error_code)
        }
    }
}

impl std::error::Error for ProblemError {}
