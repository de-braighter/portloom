package dev.portloom.spec.model;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Parsed external upstream OpenAPI document used to resolve ACL schemas and {@code operationId}s.
 */
public record UpstreamDocument(
        String upstreamName,
        String sourceLocation,
        Map<String, PortableSchema> componentSchemas,
        Map<String, UpstreamOperation> operationsById) {

    public record UpstreamOperation(String operationId, String method, String path) {}

    public UpstreamDocument {
        componentSchemas = componentSchemas == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(componentSchemas));
        operationsById = operationsById == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(operationsById));
    }
}
