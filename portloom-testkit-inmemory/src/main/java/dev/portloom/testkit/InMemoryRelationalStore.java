package dev.portloom.testkit;

import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.model.Versioned;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.core.search.SortCriteria;
import dev.portloom.core.search.SortDirection;
import dev.portloom.runtime.mapper.FieldAccessor;
import dev.portloom.runtime.spi.PersistencePort;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Deterministic in-memory relational persistence driver supporting CAS optimistic locking,
 * isolated 1:N owned child snapshots, and {@code FilterExpression} search evaluation.
 */
public final class InMemoryRelationalStore implements PersistencePort {

    private final String sliceName;
    private final String keyField;
    private final List<String> childFields;
    private final ConcurrentHashMap<Object, Versioned<Object>> rows = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Object, Map<String, List<Object>>> childRows = new ConcurrentHashMap<>();

    public InMemoryRelationalStore(String sliceName, String keyField, List<String> childFields) {
        this.sliceName = sliceName;
        this.keyField = keyField;
        this.childFields = childFields == null ? List.of() : List.copyOf(childFields);
    }

    @Override
    public Versioned<Object> insert(Object entity) {
        Object id = FieldAccessor.readPath(entity, keyField);
        Versioned<Object> stored = new Versioned<>(entity, 0L);
        Versioned<Object> existing = rows.putIfAbsent(id, stored);
        if (existing != null) {
            throw new OptimisticLockConflictException(sliceName, id, -1L, existing.version());
        }
        storeChildren(id, entity);
        return stored;
    }

    @Override
    public Optional<Versioned<Object>> readVersioned(Object id) {
        return Optional.ofNullable(rows.get(id));
    }

    @Override
    public synchronized Versioned<Object> updateVersioned(Object entity, long expectedVersion) {
        Object id = FieldAccessor.readPath(entity, keyField);
        Versioned<Object> existing = rows.get(id);
        long actualVersion = existing == null ? -1L : existing.version();
        if (existing == null || existing.version() != expectedVersion) {
            throw new OptimisticLockConflictException(sliceName, id, expectedVersion, actualVersion);
        }
        Versioned<Object> updated = existing.withNextVersion(entity);
        rows.put(id, updated);
        storeChildren(id, entity);
        return updated;
    }

    @Override
    public synchronized Versioned<Object> upsert(Object entity) {
        Object id = FieldAccessor.readPath(entity, keyField);
        Versioned<Object> existing = rows.get(id);
        Versioned<Object> stored = existing == null ? new Versioned<>(entity, 0L) : existing.withNextVersion(entity);
        rows.put(id, stored);
        storeChildren(id, entity);
        return stored;
    }

    @Override
    public synchronized void delete(Object id) {
        rows.remove(id);
        childRows.remove(id);
    }

    @Override
    public SearchResponse<Versioned<Object>> search(SearchRequest request) {
        List<Versioned<Object>> matched = new ArrayList<>();
        for (Versioned<Object> entry : rows.values()) {
            if (FilterExpressionEvaluator.matches(entry.value(), request.filter())) {
                matched.add(entry);
            }
        }
        if (!request.sort().isEmpty()) {
            Comparator<Versioned<Object>> cmp = buildComparator(request.sort());
            matched.sort(cmp);
        }
        int total = matched.size();
        int from = (int) Math.min(request.pagination().offset(), total);
        int to = Math.min(from + request.pagination().size(), total);
        return new SearchResponse<>(
                matched.subList(from, to),
                request.pagination().page(),
                request.pagination().size(),
                total);
    }

    public List<Object> childrenOf(Object aggregateId, String childField) {
        return childRows.getOrDefault(aggregateId, Map.of()).getOrDefault(childField, List.of());
    }

    private void storeChildren(Object id, Object entity) {
        if (childFields.isEmpty()) {
            return;
        }
        Map<String, List<Object>> perChild = new LinkedHashMap<>();
        for (String childField : childFields) {
            Object raw = FieldAccessor.readPath(entity, childField);
            if (raw instanceof Collection<?> coll) {
                perChild.put(childField, List.copyOf(coll));
            }
        }
        childRows.put(id, perChild);
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static Comparator<Versioned<Object>> buildComparator(List<SortCriteria> criteriaList) {
        Comparator<Versioned<Object>> combined = null;
        for (SortCriteria criteria : criteriaList) {
            Comparator<Versioned<Object>> step = (a, b) -> {
                Object va = FieldAccessor.readPath(a.value(), criteria.field());
                Object vb = FieldAccessor.readPath(b.value(), criteria.field());
                if (va == null && vb == null) {
                    return 0;
                }
                if (va == null) {
                    return 1;
                }
                if (vb == null) {
                    return -1;
                }
                int cmp;
                if (va instanceof Comparable c && va.getClass().isInstance(vb)) {
                    cmp = c.compareTo(vb);
                } else {
                    cmp = va.toString().compareTo(vb.toString());
                }
                return criteria.direction() == SortDirection.DESC ? -cmp : cmp;
            };
            combined = combined == null ? step : combined.thenComparing(step);
        }
        return combined == null ? (a, b) -> 0 : combined;
    }
}
