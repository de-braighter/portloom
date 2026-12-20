package dev.portloom.spec.model;

import com.fasterxml.jackson.databind.JsonNode;
import java.nio.file.Path;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Complete parsed OpenAPI 3.1 document including the raw JSON tree (for schema validation and sanitization)
 * and the immutable {@code x-portloom} v1.0 metamodel.
 */
public record PortloomDocument(
        String openApiVersion,
        String title,
        String apiVersion,
        Path baseDirectory,
        JsonNode rawTree,
        PortloomExtension extension,
        Map<String, PortableSchema> componentSchemas,
        List<PathOperationSpec> pathOperations,
        Map<String, UpstreamDocument> upstreamDocuments) {

    public PortloomDocument {
        componentSchemas = componentSchemas == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(componentSchemas));
        pathOperations = pathOperations == null ? List.of() : List.copyOf(pathOperations);
        upstreamDocuments = upstreamDocuments == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(upstreamDocuments));
    }

    public PortableSchema resolveSchemaRef(String refOrName) {
        if (refOrName == null || refOrName.isBlank()) {
            return null;
        }
        if (refOrName.startsWith("#/components/schemas/")) {
            return componentSchemas.get(refOrName.substring("#/components/schemas/".length()));
        }
        if (refOrName.startsWith("#/x-portloom/types/")) {
            return extension.types().get(refOrName.substring("#/x-portloom/types/".length()));
        }
        if (!refOrName.startsWith("#") && refOrName.indexOf(':') > 0) {
            int colon = refOrName.indexOf(':');
            String upstream = refOrName.substring(0, colon);
            String schemaName = refOrName.substring(colon + 1);
            UpstreamDocument upDoc = upstreamDocuments.get(upstream);
            return upDoc == null ? null : upDoc.componentSchemas().get(schemaName);
        }
        return componentSchemas.get(refOrName);
    }

    public static String extractSchemaName(String refOrName) {
        if (refOrName == null) {
            return null;
        }
        int slash = refOrName.lastIndexOf('/');
        return slash >= 0 ? refOrName.substring(slash + 1) : refOrName;
    }
}
