package dev.portloom.testkit;

import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.model.Versioned;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.runtime.mapper.FieldAccessor;
import dev.portloom.runtime.mapper.RecordMapper;
import dev.portloom.runtime.spi.PersistencePort;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Deterministic in-memory document persistence driver supporting CAS optimistic locking,
 * historical {@code schemaVersion} {@link DocumentUpcaster} chains on read, and {@code FilterExpression} search.
 */
public final class InMemoryDocumentStore implements PersistencePort {

    private static final String SCHEMA_VERSION_FIELD = "_schemaVersion";

    private final String sliceName;
    private final String idField;
    private final Class<?> modelClass;
    private final int currentSchemaVersion;
    private final Map<Integer, DocumentUpcaster> upcasters;
    private final ConcurrentHashMap<Object, StoredDocument> documents = new ConcurrentHashMap<>();
    private final RecordMapper recordMapper = new RecordMapper(Map.of(), Map.of(), Map.of());

    private record StoredDocument(Map<String, Object> data, long version) {}

    public InMemoryDocumentStore(
            String sliceName,
            String idField,
            Class<?> modelClass,
            int currentSchemaVersion,
            Map<Integer, DocumentUpcaster> upcasters) {
        this.sliceName = sliceName;
        this.idField = idField;
        this.modelClass = modelClass;
        this.currentSchemaVersion = Math.max(1, currentSchemaVersion);
        this.upcasters = upcasters == null ? Map.of() : Map.copyOf(upcasters);
    }

    public void seedRawDocument(Object id, int schemaVersion, Map<String, Object> body) {
        Map<String, Object> copy = new LinkedHashMap<>(body);
        copy.put(SCHEMA_VERSION_FIELD, schemaVersion);
        documents.put(id, new StoredDocument(copy, 0L));
    }

    @Override
    public Versioned<Object> insert(Object entity) {
        Object id = FieldAccessor.readPath(entity, idField);
        Map<String, Object> data = new LinkedHashMap<>(FieldAccessor.toFlatMap(entity));
        data.put(SCHEMA_VERSION_FIELD, currentSchemaVersion);
        StoredDocument existing = documents.putIfAbsent(id, new StoredDocument(data, 0L));
        if (existing != null) {
            throw new OptimisticLockConflictException(sliceName, id, -1L, existing.version());
        }
        return new Versioned<>(entity, 0L);
    }

    @Override
    public Optional<Versioned<Object>> readVersioned(Object id) {
        StoredDocument stored = documents.get(id);
        if (stored == null) {
            return Optional.empty();
        }
        Object materialized = materialize(stored.data());
        return Optional.of(new Versioned<>(materialized, stored.version()));
    }

    @Override
    public synchronized Versioned<Object> updateVersioned(Object entity, long expectedVersion) {
        Object id = FieldAccessor.readPath(entity, idField);
        StoredDocument existing = documents.get(id);
        if (existing == null || existing.version() != expectedVersion) {
            throw new OptimisticLockConflictException(sliceName, id, expectedVersion, existing == null ? -1L : existing.version());
        }
        Map<String, Object> data = new LinkedHashMap<>(FieldAccessor.toFlatMap(entity));
        data.put(SCHEMA_VERSION_FIELD, currentSchemaVersion);
        long nextVersion = existing.version() + 1;
        documents.put(id, new StoredDocument(data, nextVersion));
        return new Versioned<>(entity, nextVersion);
    }

    @Override
    public synchronized Versioned<Object> upsert(Object entity) {
        Object id = FieldAccessor.readPath(entity, idField);
        StoredDocument existing = documents.get(id);
        long nextVersion = existing == null ? 0L : existing.version() + 1;
        Map<String, Object> data = new LinkedHashMap<>(FieldAccessor.toFlatMap(entity));
        data.put(SCHEMA_VERSION_FIELD, currentSchemaVersion);
        documents.put(id, new StoredDocument(data, nextVersion));
        return new Versioned<>(entity, nextVersion);
    }

    @Override
    public synchronized void delete(Object id) {
        documents.remove(id);
    }

    @Override
    public SearchResponse<Versioned<Object>> search(SearchRequest request) {
        List<Versioned<Object>> matches = new ArrayList<>();
        for (StoredDocument doc : documents.values()) {
            Object materialized = materialize(doc.data());
            if (FilterExpressionEvaluator.matches(materialized, request.filter())) {
                matches.add(new Versioned<>(materialized, doc.version()));
            }
        }
        int total = matches.size();
        int from = (int) Math.min(request.pagination().offset(), total);
        int to = Math.min(from + request.pagination().size(), total);
        return new SearchResponse<>(
                matches.subList(from, to),
                request.pagination().page(),
                request.pagination().size(),
                total);
    }

    private Object materialize(Map<String, Object> raw) {
        Map<String, Object> current = new LinkedHashMap<>(raw);
        int version = ((Number) current.getOrDefault(SCHEMA_VERSION_FIELD, currentSchemaVersion)).intValue();
        while (version < currentSchemaVersion) {
            DocumentUpcaster upcaster = upcasters.get(version);
            if (upcaster == null) {
                throw new IllegalStateException("No DocumentUpcaster registered for slice '" + sliceName
                        + "' from schemaVersion " + version);
            }
            current = new LinkedHashMap<>(upcaster.upcast(current));
            version++;
            current.put(SCHEMA_VERSION_FIELD, version);
        }
        if (modelClass != null && modelClass.isRecord()) {
            return recordMapper.mapForward(current, modelClass, Map.of());
        }
        return current;
    }
}
