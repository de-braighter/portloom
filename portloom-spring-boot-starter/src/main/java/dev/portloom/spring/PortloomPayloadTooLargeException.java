package dev.portloom.spring;

import dev.portloom.core.exception.DomainRuntimeException;

import java.util.Map;

/**
 * Thrown when an incoming HTTP request body exceeds the configured maximum byte limit (HTTP 413).
 */
public final class PortloomPayloadTooLargeException extends DomainRuntimeException {

    public static final String ERROR_CODE = "PAYLOAD_TOO_LARGE";

    public PortloomPayloadTooLargeException(int maxBytes) {
        super(
                ERROR_CODE,
                "Request payload exceeds maximum allowed size of " + maxBytes + " bytes",
                Map.of("maxBytes", maxBytes));
    }
}
