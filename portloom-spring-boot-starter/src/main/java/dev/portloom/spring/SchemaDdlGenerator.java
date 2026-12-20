package dev.portloom.spring;

import dev.portloom.runtime.mapper.RecordReflection;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.RelationalChildTableSpec;
import dev.portloom.spec.model.RelationalColumnRuleSpec;

import java.lang.reflect.ParameterizedType;
import java.lang.reflect.RecordComponent;
import java.lang.reflect.Type;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * Derives clean SQL DDL ({@code CREATE TABLE IF NOT EXISTS ...}) directly from a slice's
 * {@link RelationalBindingSpec} and compiled domain record, plus infrastructure tables for
 * transactional outbox, inbox deduplication, and persistent FSM timers.
 */
public final class SchemaDdlGenerator {

    private SchemaDdlGenerator() {}

    public static List<String> generateInfrastructureStatements() {
        return List.of(
                """
                CREATE TABLE IF NOT EXISTS portloom_outbox (
                    event_id VARCHAR(128) PRIMARY KEY,
                    channel VARCHAR(128) NOT NULL,
                    event_type VARCHAR(255) NOT NULL,
                    ordering_key VARCHAR(255),
                    correlation_id VARCHAR(255),
                    traceparent VARCHAR(255),
                    occurred_at TIMESTAMP NOT NULL,
                    payload_type VARCHAR(512),
                    payload_json TEXT NOT NULL,
                    published BOOLEAN NOT NULL DEFAULT FALSE,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    dead_letter BOOLEAN NOT NULL DEFAULT FALSE,
                    dead_letter_reason VARCHAR(1024)
                )
                """,
                """
                CREATE TABLE IF NOT EXISTS portloom_inbox (
                    subscription_id VARCHAR(128) NOT NULL,
                    idempotency_key VARCHAR(255) NOT NULL,
                    processed_at TIMESTAMP NOT NULL,
                    PRIMARY KEY (subscription_id, idempotency_key)
                )
                """,
                """
                CREATE TABLE IF NOT EXISTS portloom_timers (
                    timer_id VARCHAR(128) PRIMARY KEY,
                    slice_name VARCHAR(128) NOT NULL,
                    aggregate_id VARCHAR(255) NOT NULL,
                    aggregate_id_type VARCHAR(512),
                    timer_name VARCHAR(128) NOT NULL,
                    flow_name VARCHAR(128) NOT NULL,
                    in_states VARCHAR(1024) NOT NULL,
                    due_at TIMESTAMP NOT NULL,
                    repeat_every VARCHAR(64),
                    max_occurrences INTEGER,
                    occurrences_fired INTEGER NOT NULL DEFAULT 0,
                    cancelled BOOLEAN NOT NULL DEFAULT FALSE,
                    completed BOOLEAN NOT NULL DEFAULT FALSE
                )
                """);
    }

    public static List<String> generateStatements(RelationalBindingSpec rel, Class<?> modelClass) {
        List<String> statements = new ArrayList<>();
        RecordReflection.RecordMetadata meta = RecordReflection.metadata(modelClass);
        RecordComponent[] rawComponents = modelClass.getRecordComponents();

        List<String> rootCols = new ArrayList<>();
        String pkCol = SqlFilterCompiler.resolveColumnName(rel.columns(), rel.primaryKey());

        for (int i = 0; i < meta.components().size(); i++) {
            RecordReflection.ComponentMeta comp = meta.components().get(i);
            if (rel.children().containsKey(comp.name())) {
                continue;
            }
            if (comp.type().isRecord()) {
                RecordReflection.RecordMetadata voMeta = RecordReflection.metadata(comp.type());
                for (RecordReflection.ComponentMeta voComp : voMeta.components()) {
                    String path = comp.name() + "." + voComp.name();
                    String colName = SqlFilterCompiler.resolveColumnName(rel.columns(), path);
                    RelationalColumnRuleSpec rule = rel.columns().get(path);
                    rootCols.add(colName + " " + sqlType(voComp.type(), rule));
                }
            } else {
                String colName = SqlFilterCompiler.resolveColumnName(rel.columns(), comp.name());
                RelationalColumnRuleSpec rule = rel.columns().get(comp.name());
                String def = colName + " " + sqlType(comp.type(), rule);
                if (colName.equals(pkCol)) {
                    def += " PRIMARY KEY";
                }
                rootCols.add(def);
            }
        }
        if (rel.optimisticLockEnabled()) {
            rootCols.add(rel.optimisticLockColumn() + " BIGINT NOT NULL DEFAULT 0");
        }
        statements.add("CREATE TABLE IF NOT EXISTS " + rel.table() + " (" + String.join(", ", rootCols) + ")");

        for (var entry : rel.children().entrySet()) {
            String childField = entry.getKey();
            RelationalChildTableSpec child = entry.getValue();
            Class<?> childItemType = findListElementType(rawComponents, childField);
            if (childItemType == null || !childItemType.isRecord()) {
                continue;
            }
            List<String> childCols = new ArrayList<>();
            childCols.add(child.foreignKey() + " " + sqlType(meta.component(rel.primaryKey()).type(), null) + " NOT NULL");
            RecordReflection.RecordMetadata childMeta = RecordReflection.metadata(childItemType);
            for (RecordReflection.ComponentMeta cc : childMeta.components()) {
                String colName = SqlFilterCompiler.toSnakeCase(cc.name());
                childCols.add(colName + " " + sqlType(cc.type(), null));
            }
            statements.add("CREATE TABLE IF NOT EXISTS " + child.table() + " (" + String.join(", ", childCols) + ")");
        }
        return statements;
    }

    private static Class<?> findListElementType(RecordComponent[] components, String fieldName) {
        for (RecordComponent rc : components) {
            if (rc.getName().equals(fieldName) && rc.getGenericType() instanceof ParameterizedType pt) {
                Type arg = pt.getActualTypeArguments()[0];
                if (arg instanceof Class<?> c) {
                    return c;
                }
            }
        }
        return null;
    }

    private static String sqlType(Class<?> javaType, RelationalColumnRuleSpec rule) {
        if (javaType == UUID.class) {
            return "UUID";
        }
        if (javaType == BigDecimal.class) {
            int precision = (rule != null && rule.precision() != null) ? rule.precision() : 19;
            int scale = (rule != null && rule.scale() != null) ? rule.scale() : 2;
            return "DECIMAL(" + precision + ", " + scale + ")";
        }
        if (javaType == int.class || javaType == Integer.class) {
            return "INTEGER";
        }
        if (javaType == long.class || javaType == Long.class) {
            return "BIGINT";
        }
        if (javaType == boolean.class || javaType == Boolean.class) {
            return "BOOLEAN";
        }
        if (javaType == double.class || javaType == Double.class) {
            return "DOUBLE PRECISION";
        }
        if (javaType == float.class || javaType == Float.class) {
            return "REAL";
        }
        if (javaType == Instant.class) {
            return "TIMESTAMP";
        }
        if (javaType == LocalDate.class) {
            return "DATE";
        }
        if (javaType == LocalTime.class) {
            return "TIME";
        }
        if (javaType == Duration.class) {
            return "VARCHAR(64)";
        }
        int length = (rule != null && rule.length() != null) ? rule.length() : 255;
        return "VARCHAR(" + length + ")";
    }
}
