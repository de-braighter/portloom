package dev.portloom.core.exception;

import java.util.Map;
import java.util.Objects;

/**
 * Base semantic domain exception carrying a stable machine-readable error code
 * and optional structured metadata for edge translators (e.g. RFC 9457 ProblemDetail).
 */
public class DomainRuntimeException extends RuntimeException {

    private final String errorCode;
    private final Map<String, Object> metadata;

    public DomainRuntimeException(String errorCode, String message) {
        this(errorCode, message, Map.of(), null);
    }

    public DomainRuntimeException(String errorCode, String message, Throwable cause) {
        this(errorCode, message, Map.of(), cause);
    }

    public DomainRuntimeException(String errorCode, String message, Map<String, Object> metadata) {
        this(errorCode, message, metadata, null);
    }

    public DomainRuntimeException(
            String errorCode,
            String message,
            Map<String, Object> metadata,
            Throwable cause) {
        super(Objects.requireNonNull(message, "message must not be null"), cause);
        this.errorCode = Objects.requireNonNull(errorCode, "errorCode must not be null");
        this.metadata = metadata == null ? Map.of() : Map.copyOf(metadata);
    }

    public String errorCode() {
        return errorCode;
    }

    public Map<String, Object> metadata() {
        return metadata;
    }
}
