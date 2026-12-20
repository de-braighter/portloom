package dev.portloom.core.exception;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Raised when an outbound upstream dependency is unreachable, times out, or returns a transient failure.
 */
public final class UpstreamUnavailableException extends DomainRuntimeException {

    private final String upstream;
    private final int statusCode;
    private final boolean retryable;

    public UpstreamUnavailableException(String upstream, String message, Throwable cause) {
        this(upstream, 503, true, message, cause);
    }

    public UpstreamUnavailableException(
            String upstream,
            int statusCode,
            boolean retryable,
            String message,
            Throwable cause) {
        super(
                "UPSTREAM_UNAVAILABLE",
                "Upstream '" + upstream + "' unavailable: " + message,
                buildMetadata(upstream, statusCode, retryable),
                cause);
        this.upstream = upstream;
        this.statusCode = statusCode;
        this.retryable = retryable;
    }

    public String upstream() {
        return upstream;
    }

    public int statusCode() {
        return statusCode;
    }

    public boolean retryable() {
        return retryable;
    }

    private static Map<String, Object> buildMetadata(String upstream, int statusCode, boolean retryable) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("upstream", upstream);
        map.put("statusCode", statusCode);
        map.put("retryable", retryable);
        return map;
    }
}
