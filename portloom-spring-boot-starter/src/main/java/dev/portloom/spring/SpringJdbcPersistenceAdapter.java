package dev.portloom.spring;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.model.Versioned;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.core.search.SortCriteria;
import dev.portloom.runtime.mapper.FieldAccessor;
import dev.portloom.runtime.mapper.RecordMapper;
import dev.portloom.runtime.mapper.RecordReflection;
import dev.portloom.runtime.spi.PersistencePort;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.RelationalChildTableSpec;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.lang.reflect.ParameterizedType;
import java.lang.reflect.RecordComponent;
import java.lang.reflect.Type;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Direct {@code Domain Record <-> SQL} relational adapter built on Spring {@link JdbcClient}.
 * Zero {@code @Entity} intermediate classes: flattens nested value objects directly to SQL columns,
 * persists 1:N owned child tables atomically, enforces CAS optimistic locking, compiles
 * {@code FilterExpression} ASTs to parameterized SQL, and strictly whitelists every {@code ORDER BY} field.
 */
public final class SpringJdbcPersistenceAdapter implements PersistencePort {

    private final JdbcClient jdbcClient;
    private final String sliceName;
    private final RelationalBindingSpec rel;
    private final RecordReflection.RecordMetadata modelMeta;
    private final Map<String, Class<?>> childElementTypes;
    private final Map<String, String> sortColumnWhitelist;
    private final String pkColumn;

    public SpringJdbcPersistenceAdapter(
            JdbcClient jdbcClient,
            String sliceName,
            RelationalBindingSpec rel,
            Class<?> modelClass) {
        this.jdbcClient = jdbcClient;
        this.sliceName = sliceName;
        this.rel = rel;
        this.modelMeta = RecordReflection.metadata(modelClass);
        this.childElementTypes = resolveChildElementTypes(modelClass, rel);
        this.pkColumn = SqlFilterCompiler.resolveColumnName(rel.columns(), rel.primaryKey());
        this.sortColumnWhitelist = buildSortColumnWhitelist(modelMeta, rel);
    }

    @Override
    public Versioned<Object> insert(Object entity) {
        Map<String, Object> cols = flattenRootColumns(entity);
        if (rel.optimisticLockEnabled()) {
            cols.put(rel.optimisticLockColumn(), 0L);
        }
        String colNames = String.join(", ", cols.keySet());
        String placeholders = String.join(", ", cols.keySet().stream().map(c -> ":" + c).toList());
        String sql = "INSERT INTO " + rel.table() + " (" + colNames + ") VALUES (" + placeholders + ")";
        jdbcClient.sql(sql).params(cols).update();

        Object id = FieldAccessor.readPath(entity, rel.primaryKey());
        insertChildren(id, entity);
        return new Versioned<>(entity, 0L);
    }

    @Override
    public Optional<Versioned<Object>> readVersioned(Object id) {
        String sql = "SELECT * FROM " + rel.table() + " WHERE " + pkColumn + " = :id";
        List<Versioned<Object>> rows = jdbcClient.sql(sql)
                .param("id", toSqlParam(id))
                .query((rs, rowNum) -> mapRootRow(rs))
                .list();
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public Versioned<Object> updateVersioned(Object entity, long expectedVersion) {
        Object id = FieldAccessor.readPath(entity, rel.primaryKey());
        Map<String, Object> cols = flattenRootColumns(entity);
        cols.remove(pkColumn);

        List<String> assignments = new ArrayList<>();
        for (String col : cols.keySet()) {
            assignments.add(col + " = :" + col);
        }
        Map<String, Object> params = new LinkedHashMap<>(cols);
        params.put("pk", toSqlParam(id));

        String sql;
        if (rel.optimisticLockEnabled()) {
            assignments.add(rel.optimisticLockColumn() + " = " + rel.optimisticLockColumn() + " + 1");
            params.put("expectedVersion", expectedVersion);
            sql = "UPDATE " + rel.table() + " SET " + String.join(", ", assignments)
                    + " WHERE " + pkColumn + " = :pk AND " + rel.optimisticLockColumn() + " = :expectedVersion";
        } else {
            sql = "UPDATE " + rel.table() + " SET " + String.join(", ", assignments)
                    + " WHERE " + pkColumn + " = :pk";
        }

        int updated = jdbcClient.sql(sql).params(params).update();
        if (updated == 0) {
            long actual = readVersioned(id).map(Versioned::version).orElse(-1L);
            throw new OptimisticLockConflictException(sliceName, id, expectedVersion, actual);
        }
        deleteChildren(id);
        insertChildren(id, entity);
        return new Versioned<>(entity, expectedVersion + 1);
    }

    @Override
    public Versioned<Object> upsert(Object entity) {
        Object id = FieldAccessor.readPath(entity, rel.primaryKey());
        Optional<Versioned<Object>> existing = readVersioned(id);
        return existing.isPresent()
                ? updateVersioned(entity, existing.get().version())
                : insert(entity);
    }

    @Override
    public void delete(Object id) {
        deleteChildren(id);
        jdbcClient.sql("DELETE FROM " + rel.table() + " WHERE " + pkColumn + " = :id")
                .param("id", toSqlParam(id))
                .update();
    }

    @Override
    public SearchResponse<Versioned<Object>> search(SearchRequest request) {
        SqlFilterCompiler.CompiledSql compiled = SqlFilterCompiler.compile(rel, "r", request.filter());
        Long total = jdbcClient.sql("SELECT COUNT(*) FROM " + rel.table() + " r" + compiled.whereClause())
                .params(compiled.params())
                .query(Long.class)
                .single();

        StringBuilder select = new StringBuilder("SELECT r.* FROM ").append(rel.table()).append(" r")
                .append(compiled.whereClause());
        if (!request.sort().isEmpty()) {
            List<String> orderParts = new ArrayList<>();
            for (SortCriteria sc : request.sort()) {
                String safeColumn = sortColumnWhitelist.get(sc.field());
                if (safeColumn == null) {
                    throw DomainValidationException.of(
                            sliceName, "sortField", "is not an allowed sort field: " + sc.field());
                }
                orderParts.add("r." + safeColumn + " " + sc.direction().name());
            }
            select.append(" ORDER BY ").append(String.join(", ", orderParts));
        }
        Map<String, Object> queryParams = new LinkedHashMap<>(compiled.params());
        queryParams.put("limit", request.pagination().size());
        queryParams.put("offset", request.pagination().offset());
        select.append(" LIMIT :limit OFFSET :offset");

        List<Versioned<Object>> items = jdbcClient.sql(select.toString())
                .params(queryParams)
                .query((rs, rowNum) -> mapRootRow(rs))
                .list();

        return new SearchResponse<>(items, request.pagination().page(), request.pagination().size(), total);
    }

    private static Map<String, String> buildSortColumnWhitelist(
            RecordReflection.RecordMetadata meta,
            RelationalBindingSpec rel) {
        Map<String, String> allowed = new LinkedHashMap<>();
        for (RecordReflection.ComponentMeta comp : meta.components()) {
            if (rel.children().containsKey(comp.name())) {
                continue;
            }
            if (comp.type().isRecord()) {
                RecordReflection.RecordMetadata voMeta = RecordReflection.metadata(comp.type());
                for (RecordReflection.ComponentMeta voComp : voMeta.components()) {
                    String path = comp.name() + "." + voComp.name();
                    String colName = SqlFilterCompiler.resolveColumnName(rel.columns(), path);
                    allowed.put(path, colName);
                    allowed.put(colName, colName);
                    allowed.put(voComp.name(), colName);
                }
            } else {
                String colName = SqlFilterCompiler.resolveColumnName(rel.columns(), comp.name());
                allowed.put(comp.name(), colName);
                allowed.put(colName, colName);
            }
        }
        if (rel.optimisticLockEnabled()) {
            String lockCol = SqlFilterCompiler.requireSafeIdentifier(rel.optimisticLockColumn(), "optimisticLock");
            allowed.put(lockCol, lockCol);
        }
        return Collections.unmodifiableMap(allowed);
    }

    private Map<String, Object> flattenRootColumns(Object entity) {
        Map<String, Object> cols = new LinkedHashMap<>();
        for (RecordReflection.ComponentMeta comp : modelMeta.components()) {
            if (rel.children().containsKey(comp.name())) {
                continue;
            }
            Object value = modelMeta.readComponent(entity, comp.name());
            if (comp.type().isRecord() && value != null) {
                RecordReflection.RecordMetadata voMeta = RecordReflection.metadata(comp.type());
                for (RecordReflection.ComponentMeta voComp : voMeta.components()) {
                    String colName = SqlFilterCompiler.resolveColumnName(rel.columns(), comp.name() + "." + voComp.name());
                    cols.put(colName, toSqlParam(voMeta.readComponent(value, voComp.name())));
                }
            } else if (comp.type().isRecord()) {
                RecordReflection.RecordMetadata voMeta = RecordReflection.metadata(comp.type());
                for (RecordReflection.ComponentMeta voComp : voMeta.components()) {
                    String colName = SqlFilterCompiler.resolveColumnName(rel.columns(), comp.name() + "." + voComp.name());
                    cols.put(colName, null);
                }
            } else {
                String colName = SqlFilterCompiler.resolveColumnName(rel.columns(), comp.name());
                cols.put(colName, toSqlParam(value));
            }
        }
        return cols;
    }

    private void insertChildren(Object parentId, Object entity) {
        for (var entry : rel.children().entrySet()) {
            String childField = entry.getKey();
            RelationalChildTableSpec child = entry.getValue();
            Object rawList = modelMeta.readComponent(entity, childField);
            if (!(rawList instanceof List<?> items) || items.isEmpty()) {
                continue;
            }
            Class<?> itemType = childElementTypes.get(childField);
            RecordReflection.RecordMetadata itemMeta = RecordReflection.metadata(itemType);
            for (Object item : items) {
                Map<String, Object> cols = new LinkedHashMap<>();
                cols.put(child.foreignKey(), toSqlParam(parentId));
                for (RecordReflection.ComponentMeta cc : itemMeta.components()) {
                    String colName = SqlFilterCompiler.toSnakeCase(cc.name());
                    cols.put(colName, toSqlParam(itemMeta.readComponent(item, cc.name())));
                }
                String names = String.join(", ", cols.keySet());
                String placeholders = String.join(", ", cols.keySet().stream().map(c -> ":" + c).toList());
                jdbcClient.sql("INSERT INTO " + child.table() + " (" + names + ") VALUES (" + placeholders + ")")
                        .params(cols)
                        .update();
            }
        }
    }

    private void deleteChildren(Object parentId) {
        for (RelationalChildTableSpec child : rel.children().values()) {
            jdbcClient.sql("DELETE FROM " + child.table() + " WHERE " + child.foreignKey() + " = :fk")
                    .param("fk", toSqlParam(parentId))
                    .update();
        }
    }

    private Versioned<Object> mapRootRow(ResultSet rs) throws SQLException {
        Object idRaw = rs.getObject(pkColumn);
        Object id = RecordMapper.coerceScalar(idRaw, modelMeta.component(rel.primaryKey()).type());
        long version = rel.optimisticLockEnabled() ? rs.getLong(rel.optimisticLockColumn()) : 0L;

        Object[] args = new Object[modelMeta.components().size()];
        for (int i = 0; i < modelMeta.components().size(); i++) {
            RecordReflection.ComponentMeta comp = modelMeta.components().get(i);
            if (rel.children().containsKey(comp.name())) {
                args[i] = loadChildren(id, comp.name(), rel.children().get(comp.name()));
            } else if (comp.type().isRecord()) {
                RecordReflection.RecordMetadata voMeta = RecordReflection.metadata(comp.type());
                Object[] voArgs = new Object[voMeta.components().size()];
                for (int j = 0; j < voMeta.components().size(); j++) {
                    RecordReflection.ComponentMeta voComp = voMeta.components().get(j);
                    String col = SqlFilterCompiler.resolveColumnName(rel.columns(), comp.name() + "." + voComp.name());
                    voArgs[j] = readColumn(rs, col, voComp.type());
                }
                args[i] = voMeta.construct(voArgs);
            } else {
                String col = SqlFilterCompiler.resolveColumnName(rel.columns(), comp.name());
                args[i] = readColumn(rs, col, comp.type());
            }
        }
        return new Versioned<>(modelMeta.construct(args), version);
    }

    private List<Object> loadChildren(Object parentId, String childField, RelationalChildTableSpec child) {
        Class<?> itemType = childElementTypes.get(childField);
        RecordReflection.RecordMetadata itemMeta = RecordReflection.metadata(itemType);
        String sql = "SELECT * FROM " + child.table() + " WHERE " + child.foreignKey() + " = :fk";
        if (child.orderBy() != null && !child.orderBy().isBlank()) {
            sql += " ORDER BY " + SqlFilterCompiler.requireSafeIdentifier(
                    SqlFilterCompiler.toSnakeCase(child.orderBy()), "orderBy");
        }
        return jdbcClient.sql(sql)
                .param("fk", toSqlParam(parentId))
                .query((rs, rowNum) -> {
                    Object[] args = new Object[itemMeta.components().size()];
                    for (int i = 0; i < itemMeta.components().size(); i++) {
                        RecordReflection.ComponentMeta cc = itemMeta.components().get(i);
                        String col = SqlFilterCompiler.toSnakeCase(cc.name());
                        args[i] = readColumn(rs, col, cc.type());
                    }
                    return itemMeta.construct(args);
                })
                .list();
    }

    private static Object readColumn(ResultSet rs, String col, Class<?> targetType) throws SQLException {
        Object raw = rs.getObject(col);
        if (raw == null) {
            return null;
        }
        if (raw instanceof Timestamp ts && targetType == Instant.class) {
            return ts.toInstant();
        }
        return RecordMapper.coerceScalar(raw, targetType);
    }

    private static Object toSqlParam(Object value) {
        if (value instanceof Enum<?> e) {
            return e.name();
        }
        if (value instanceof Instant instant) {
            return Timestamp.from(instant);
        }
        if (value instanceof java.time.Duration duration) {
            return duration.toString();
        }
        return value;
    }

    private static Map<String, Class<?>> resolveChildElementTypes(Class<?> modelClass, RelationalBindingSpec rel) {
        Map<String, Class<?>> result = new LinkedHashMap<>();
        for (RecordComponent rc : modelClass.getRecordComponents()) {
            if (rel.children().containsKey(rc.getName()) && rc.getGenericType() instanceof ParameterizedType pt) {
                Type arg = pt.getActualTypeArguments()[0];
                if (arg instanceof Class<?> c) {
                    result.put(rc.getName(), c);
                }
            }
        }
        return result;
    }
}
