package dev.portloom.spec.model;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Relational database adapter binding (table, primary key, optimistic locking, flattened value-object columns,
 * owned 1:N child tables, and indexes).
 */
public record RelationalBindingSpec(
        String table,
        String primaryKey,
        boolean optimisticLockEnabled,
        String optimisticLockColumn,
        Map<String, RelationalColumnRuleSpec> columns,
        Map<String, RelationalChildTableSpec> children,
        List<IndexSpec> indexes) implements AdapterBindingSpec {

    public RelationalBindingSpec {
        primaryKey = (primaryKey == null || primaryKey.isBlank()) ? "id" : primaryKey;
        optimisticLockColumn = optimisticLockEnabled
                ? ((optimisticLockColumn == null || optimisticLockColumn.isBlank()) ? "version" : optimisticLockColumn)
                : null;
        columns = columns == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(columns));
        children = children == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(children));
        indexes = indexes == null ? List.of() : List.copyOf(indexes);
    }
}
