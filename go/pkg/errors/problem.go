package errors

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
)

const ProblemBaseURI = "https://portloom.dev/problems/"

// FieldError describes a single validation constraint violation.
type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

// ProblemError represents a semantic Portloom domain, validation, auth, state,
// optimistic lock, or upstream error that maps directly onto RFC 9457 Problem Details.
type ProblemError struct {
	Status     int
	Title      string
	ErrorCode  string
	Detail     string
	Metadata   map[string]any
	Violations []FieldError
	Err        error
}

func (e *ProblemError) Error() string {
	if e.Detail != "" {
		return e.Detail
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return e.ErrorCode
}

func (e *ProblemError) Unwrap() error {
	return e.Err
}

// ValidationError constructs a 400 DOMAIN_VALIDATION_FAILED error.
func ValidationError(entity string, violations ...FieldError) *ProblemError {
	detail := entity + " failed domain validation"
	if len(violations) == 1 {
		detail = fmt.Sprintf("%s.%s %s", entity, violations[0].Field, violations[0].Message)
	} else if len(violations) > 1 {
		detail = fmt.Sprintf("%s failed validation (%d violations; first: %s %s)",
			entity, len(violations), violations[0].Field, violations[0].Message)
	}
	meta := map[string]any{
		"entity":     entity,
		"violations": violations,
	}
	return &ProblemError{
		Status:     http.StatusBadRequest,
		Title:      "Domain Validation Failed",
		ErrorCode:  "DOMAIN_VALIDATION_FAILED",
		Detail:     detail,
		Metadata:   meta,
		Violations: violations,
	}
}

// FieldValidationError is a shorthand for a single-field ValidationError.
func FieldValidationError(entity, field, message string) *ProblemError {
	return ValidationError(entity, FieldError{Field: field, Message: message})
}

// InvalidStateError constructs a 409 INVALID_STATE_TRANSITION error.
func InvalidStateError(aggregate, transition, currentState string, allowedStates []string) *ProblemError {
	return &ProblemError{
		Status:    http.StatusConflict,
		Title:     "Invalid State Transition",
		ErrorCode: "INVALID_STATE_TRANSITION",
		Detail: fmt.Sprintf("Transition '%s' on %s is not allowed from state '%s' (allowed: %v)",
			transition, aggregate, currentState, allowedStates),
		Metadata: map[string]any{
			"aggregate":     aggregate,
			"transition":    transition,
			"currentState":  currentState,
			"allowedStates": allowedStates,
		},
	}
}

// OptimisticLockError constructs a 409 OPTIMISTIC_LOCK_CONFLICT error.
func OptimisticLockError(aggregate, aggregateID string, expectedVersion, actualVersion int64) *ProblemError {
	return &ProblemError{
		Status:    http.StatusConflict,
		Title:     "Optimistic Lock Conflict",
		ErrorCode: "OPTIMISTIC_LOCK_CONFLICT",
		Detail: fmt.Sprintf("Concurrent modification detected on %s '%s': expected version %d but found %d",
			aggregate, aggregateID, expectedVersion, actualVersion),
		Metadata: map[string]any{
			"aggregate":       aggregate,
			"aggregateId":     aggregateID,
			"expectedVersion": expectedVersion,
			"actualVersion":   actualVersion,
		},
	}
}

// NotFoundError constructs a 404 RESOURCE_NOT_FOUND error.
func NotFoundError(resourceType, resourceID string) *ProblemError {
	return &ProblemError{
		Status:    http.StatusNotFound,
		Title:     "Resource Not Found",
		ErrorCode: "RESOURCE_NOT_FOUND",
		Detail:    fmt.Sprintf("%s with id '%s' was not found", resourceType, resourceID),
		Metadata: map[string]any{
			"resourceType": resourceType,
			"resourceId":   resourceID,
		},
	}
}

// UnauthorizedError constructs a 401 AUTHENTICATION_REQUIRED error.
func UnauthorizedError(detail string) *ProblemError {
	return &ProblemError{
		Status:    http.StatusUnauthorized,
		Title:     "Unauthorized",
		ErrorCode: "AUTHENTICATION_REQUIRED",
		Detail:    detail,
		Metadata:  map[string]any{},
	}
}

// ForbiddenError constructs a 403 INSUFFICIENT_SCOPE error.
func ForbiddenError(requiredScope, operationID string) *ProblemError {
	return &ProblemError{
		Status:    http.StatusForbidden,
		Title:     "Forbidden",
		ErrorCode: "INSUFFICIENT_SCOPE",
		Detail:    fmt.Sprintf("Operation '%s' requires scope '%s'", operationID, requiredScope),
		Metadata: map[string]any{
			"requiredScope": requiredScope,
			"operationId":   operationID,
		},
	}
}

// TenantClaimRequiredError constructs a 403 TENANT_CLAIM_REQUIRED error.
func TenantClaimRequiredError(detail string) *ProblemError {
	if strings.TrimSpace(detail) == "" {
		detail = "Authenticated token is missing a required 'tenantId' claim."
	}
	return &ProblemError{
		Status:    http.StatusForbidden,
		Title:     "Tenant Claim Required",
		ErrorCode: "TENANT_CLAIM_REQUIRED",
		Detail:    detail,
		Metadata:  map[string]any{},
	}
}

// PayloadTooLargeError constructs a 413 PAYLOAD_TOO_LARGE error.
func PayloadTooLargeError(maxBytes int64) *ProblemError {
	return &ProblemError{
		Status:    http.StatusRequestEntityTooLarge,
		Title:     "Payload Too Large",
		ErrorCode: "PAYLOAD_TOO_LARGE",
		Detail:    fmt.Sprintf("Request body exceeds maximum allowed size of %d bytes.", maxBytes),
		Metadata:  map[string]any{"maxBytes": maxBytes},
	}
}

// UpstreamError constructs a 503 UPSTREAM_UNAVAILABLE error.
func UpstreamError(upstream string, statusCode int, retryable bool, detail string, cause error) *ProblemError {
	return &ProblemError{
		Status:    http.StatusServiceUnavailable,
		Title:     "Upstream Unavailable",
		ErrorCode: "UPSTREAM_UNAVAILABLE",
		Detail:    fmt.Sprintf("Upstream '%s' unavailable: %s", upstream, detail),
		Metadata: map[string]any{
			"upstream":   upstream,
			"statusCode": statusCode,
			"retryable":  retryable,
		},
		Err: cause,
	}
}

// DomainError constructs a 422 domain error with a custom errorCode.
func DomainError(errorCode, detail string, meta map[string]any) *ProblemError {
	if meta == nil {
		meta = map[string]any{}
	}
	return &ProblemError{
		Status:    http.StatusUnprocessableEntity,
		Title:     "Domain Error",
		ErrorCode: errorCode,
		Detail:    detail,
		Metadata:  meta,
	}
}

// IsErrorCode returns true if err wraps a ProblemError matching code.
func IsErrorCode(err error, code string) bool {
	var pe *ProblemError
	if errors.As(err, &pe) {
		return pe.ErrorCode == code
	}
	return false
}

// ToProblemMap converts any error into an RFC 9457 JSON object map and HTTP status.
func ToProblemMap(err error) (int, map[string]any) {
	var pe *ProblemError
	if errors.As(err, &pe) {
		slug := strings.ReplaceAll(strings.ToLower(pe.ErrorCode), "_", "-")
		body := map[string]any{
			"type":      ProblemBaseURI + slug,
			"title":     pe.Title,
			"status":    pe.Status,
			"detail":    pe.Error(),
			"errorCode": pe.ErrorCode,
		}
		for k, v := range pe.Metadata {
			body[k] = v
		}
		if len(pe.Violations) > 0 {
			body["fieldErrors"] = pe.Violations
		}
		return pe.Status, body
	}
	if err != nil {
		log.Printf("portloom internal error: %v", err)
	}
	return http.StatusInternalServerError, map[string]any{
		"type":      ProblemBaseURI + "internal-error",
		"title":     "Internal Server Error",
		"status":    http.StatusInternalServerError,
		"detail":    "An unexpected internal error occurred.",
		"errorCode": "INTERNAL_ERROR",
	}
}

// WriteProblem writes an RFC 9457 application/problem+json response.
func WriteProblem(w http.ResponseWriter, err error) {
	status, payload := ToProblemMap(err)
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
