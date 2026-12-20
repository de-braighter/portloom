package dev.portloom.spec.model;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Document store adapter binding (collection, document ID, partition key, schema version,
 * upcasters, TTL field, indexes, and optional document projection).
 */
public record DocumentBindingSpec(
        String collection,
        String documentId,
        String partitionKey,
        boolean optimisticLock,
        int schemaVersion,
        Map<Integer, String> upcasters,
        String ttlField,
        List<IndexSpec> indexes,
        ProjectionSpec projection) implements AdapterBindingSpec {

    public DocumentBindingSpec {
        documentId = (documentId == null || documentId.isBlank()) ? "id" : documentId;
        schemaVersion = Math.max(1, schemaVersion);
        upcasters = upcasters == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(upcasters));
        indexes = indexes == null ? List.of() : List.copyOf(indexes);
        projection = projection == null ? ProjectionSpec.empty() : projection;
    }
}
