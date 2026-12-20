package dev.portloom.spec.model;

import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Unified HTTP outbound binding covering both remote resource slices and RPC exchanges via {@code ops}.
 */
public record HttpBindingSpec(
        String upstream,
        Duration cacheTtl,
        String errorHook,
        Map<String, HttpOpSpec> ops) implements AdapterBindingSpec {

    public HttpBindingSpec {
        ops = ops == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(ops));
    }

    public record HttpOpSpec(
            String name,
            String operationId,
            String method,
            String path,
            String idempotencyKeyFrom,
            ProjectionSpec request,
            ProjectionSpec response) {

        public HttpOpSpec {
            request = request == null ? ProjectionSpec.empty() : request;
            response = response == null ? ProjectionSpec.empty() : response;
        }
    }
}
