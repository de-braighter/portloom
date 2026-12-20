package dev.portloom.spring;

import dev.portloom.core.exception.DomainRuntimeException;

import java.util.Map;

/**
 * Semantic authentication (HTTP 401) and authorization/scope (HTTP 403) exception translated to
 * RFC 9457 {@code ProblemDetail} by {@link PortloomProblemDetailsHandler}.
 */
public final class PortloomAuthException extends DomainRuntimeException {

    private final int httpStatus;

    private PortloomAuthException(int httpStatus, String errorCode, String message, Map<String, Object> metadata) {
        super(errorCode, message, metadata);
        this.httpStatus = httpStatus;
    }

    public static PortloomAuthException unauthorized(String message) {
        return new PortloomAuthException(401, "AUTHENTICATION_REQUIRED", message, Map.of());
    }

    public static PortloomAuthException forbidden(String requiredScope, String operationId) {
        return new PortloomAuthException(
                403,
                "INSUFFICIENT_SCOPE",
                "Operation '" + operationId + "' requires scope '" + requiredScope + "'",
                Map.of("requiredScope", requiredScope, "operationId", operationId));
    }

    public int httpStatus() {
        return httpStatus;
    }
}
