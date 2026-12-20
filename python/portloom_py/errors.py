"""RFC 9457 Problem Details error model and factories matching Portloom Go/Java semantics."""

from __future__ import annotations

import sys
from dataclasses import dataclass, field
from typing import Any

PROBLEM_BASE_URI = "https://portloom.dev/problems/"


@dataclass(slots=True)
class FieldError:
    """Single field-level validation violation."""

    field: str
    message: str

    def to_dict(self) -> dict[str, str]:
        return {"field": self.field, "message": self.message}


@dataclass(slots=True)
class ProblemError(Exception):
    """Semantic Portloom error mapped directly to application/problem+json."""

    status: int
    title: str
    error_code: str
    detail: str
    metadata: dict[str, Any] = field(default_factory=dict)
    violations: list[FieldError] = field(default_factory=list)
    cause: BaseException | None = None

    def __str__(self) -> str:
        if self.detail:
            return self.detail
        if self.cause is not None:
            return str(self.cause)
        return self.error_code


def validation_error(entity: str, *violations: FieldError) -> ProblemError:
    detail = f"{entity} failed domain validation"
    if len(violations) == 1:
        detail = f"{entity}.{violations[0].field} {violations[0].message}"
    elif len(violations) > 1:
        detail = (
            f"{entity} failed validation ({len(violations)} violations; "
            f"first: {violations[0].field} {violations[0].message})"
        )
    v_dicts = [v.to_dict() for v in violations]
    return ProblemError(
        status=400,
        title="Domain Validation Failed",
        error_code="DOMAIN_VALIDATION_FAILED",
        detail=detail,
        metadata={"entity": entity, "violations": v_dicts},
        violations=list(violations),
    )


def field_validation_error(entity: str, field_name: str, message: str) -> ProblemError:
    return validation_error(entity, FieldError(field=field_name, message=message))


def invalid_state_error(
    aggregate: str,
    transition: str,
    current_state: str,
    allowed_states: list[str] | None,
) -> ProblemError:
    allowed = list(allowed_states or [])
    return ProblemError(
        status=409,
        title="Invalid State Transition",
        error_code="INVALID_STATE_TRANSITION",
        detail=(
            f"Transition '{transition}' on {aggregate} is not allowed from state "
            f"'{current_state}' (allowed: {allowed})"
        ),
        metadata={
            "aggregate": aggregate,
            "transition": transition,
            "currentState": current_state,
            "allowedStates": allowed,
        },
    )


def optimistic_lock_error(
    aggregate: str,
    aggregate_id: str,
    expected_version: int,
    actual_version: int,
) -> ProblemError:
    return ProblemError(
        status=409,
        title="Optimistic Lock Conflict",
        error_code="OPTIMISTIC_LOCK_CONFLICT",
        detail=(
            f"Concurrent modification detected on {aggregate} '{aggregate_id}': "
            f"expected version {expected_version} but found {actual_version}"
        ),
        metadata={
            "aggregate": aggregate,
            "aggregateId": aggregate_id,
            "expectedVersion": expected_version,
            "actualVersion": actual_version,
        },
    )


def not_found_error(resource_type: str, resource_id: str) -> ProblemError:
    return ProblemError(
        status=404,
        title="Resource Not Found",
        error_code="RESOURCE_NOT_FOUND",
        detail=f"{resource_type} with id '{resource_id}' was not found",
        metadata={"resourceType": resource_type, "resourceId": resource_id},
    )


def unauthorized_error(detail: str) -> ProblemError:
    return ProblemError(
        status=401,
        title="Unauthorized",
        error_code="AUTHENTICATION_REQUIRED",
        detail=detail,
    )


def forbidden_error(required_scope: str, operation_id: str) -> ProblemError:
    return ProblemError(
        status=403,
        title="Forbidden",
        error_code="INSUFFICIENT_SCOPE",
        detail=f"Operation '{operation_id}' requires scope '{required_scope}'",
        metadata={"requiredScope": required_scope, "operationId": operation_id},
    )


def tenant_claim_required_error(slice_name: str) -> ProblemError:
    return ProblemError(
        status=403,
        title="Tenant Claim Required",
        error_code="TENANT_CLAIM_REQUIRED",
        detail=f"Verified actor must carry a non-empty 'tenantId' claim to access slice '{slice_name}'",
    )


def payload_too_large_error(max_bytes: int) -> ProblemError:
    return ProblemError(
        status=413,
        title="Payload Too Large",
        error_code="PAYLOAD_TOO_LARGE",
        detail=f"Request body exceeds maximum allowed size of {max_bytes} bytes.",
    )


def internal_error(log_detail: str = "", cause: BaseException | None = None) -> ProblemError:
    if log_detail:
        print(f"portloom internal error: {log_detail}", file=sys.stderr, flush=True)
    elif cause is not None:
        print(f"portloom internal error: {type(cause).__name__}: {cause}", file=sys.stderr, flush=True)
    return ProblemError(
        status=500,
        title="Internal Server Error",
        error_code="INTERNAL_ERROR",
        detail="An unexpected internal error occurred.",
        cause=cause,
    )


def upstream_error(
    upstream: str,
    status_code: int,
    retryable: bool,
    detail: str,
    cause: BaseException | None = None,
) -> ProblemError:
    return ProblemError(
        status=503,
        title="Upstream Unavailable",
        error_code="UPSTREAM_UNAVAILABLE",
        detail=f"Upstream '{upstream}' unavailable: {detail}",
        metadata={
            "upstream": upstream,
            "statusCode": status_code,
            "retryable": retryable,
        },
        cause=cause,
    )


def domain_error(
    error_code: str,
    detail: str,
    meta: dict[str, Any] | None = None,
) -> ProblemError:
    return ProblemError(
        status=422,
        title="Domain Error",
        error_code=error_code,
        detail=detail,
        metadata=dict(meta or {}),
    )


def is_error_code(err: BaseException | None, code: str) -> bool:
    return isinstance(err, ProblemError) and err.error_code == code


def to_problem_dict(err: BaseException) -> tuple[int, dict[str, Any]]:
    """Convert any exception into an HTTP status and RFC 9457 JSON dict."""
    if isinstance(err, ProblemError):
        slug = err.error_code.lower().replace("_", "-")
        detail_text = str(err)
        if err.status >= 500 and err.error_code == "INTERNAL_ERROR":
            if detail_text and detail_text != "An unexpected internal error occurred.":
                print(f"portloom internal error: {detail_text}", file=sys.stderr, flush=True)
            detail_text = "An unexpected internal error occurred."
        body: dict[str, Any] = {
            "type": f"{PROBLEM_BASE_URI}{slug}",
            "title": err.title,
            "status": err.status,
            "detail": detail_text,
            "errorCode": err.error_code,
        }
        body.update(err.metadata)
        if err.violations:
            v_dicts = [v.to_dict() for v in err.violations]
            body["fieldErrors"] = v_dicts
            body["errors"] = v_dicts
        return err.status, body

    print(f"portloom internal error: {type(err).__name__}: {err}", file=sys.stderr, flush=True)
    return 500, {
        "type": f"{PROBLEM_BASE_URI}internal-error",
        "title": "Internal Server Error",
        "status": 500,
        "detail": "An unexpected internal error occurred.",
        "errorCode": "INTERNAL_ERROR",
    }
