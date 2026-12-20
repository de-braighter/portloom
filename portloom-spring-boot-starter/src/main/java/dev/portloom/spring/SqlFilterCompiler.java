package dev.portloom.spring;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.FilterOperator;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.RelationalChildTableSpec;
import dev.portloom.spec.model.RelationalColumnRuleSpec;

import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Compiles a driver-neutral {@link FilterExpression} AST into parameterized SQL {@code WHERE} clauses,
 * including {@code EXISTS} subqueries for 1:N owned child paths such as {@code lines.productId}.
 * Validates every resolved SQL identifier against a strict alphanumeric whitelist.
 */
public final class SqlFilterCompiler {

    private static final Pattern SAFE_IDENTIFIER = Pattern.compile("^[a-zA-Z_][a-zA-Z0-9_]*$");

    public record CompiledSql(String whereClause, Map<String, Object> params) {}

    private SqlFilterCompiler() {}

    public static CompiledSql compile(
            RelationalBindingSpec rel,
            String rootAlias,
            FilterExpression expression) {
        Map<String, Object> params = new LinkedHashMap<>();
        String clause = buildNode(rel, rootAlias, expression, params);
        return new CompiledSql(clause == null || clause.isBlank() ? "" : " WHERE " + clause, params);
    }

    public static String resolveColumnName(
            Map<String, RelationalColumnRuleSpec> rules,
            String fieldPath) {
        RelationalColumnRuleSpec rule = rules.get(fieldPath);
        String candidate;
        if (rule != null && rule.column() != null && !rule.column().isBlank()) {
            candidate = rule.column();
        } else {
            candidate = toSnakeCase(fieldPath.replace('.', '_'));
        }
        return requireSafeIdentifier(candidate, "column");
    }

    public static String requireSafeIdentifier(String identifier, String kind) {
        if (identifier == null || !SAFE_IDENTIFIER.matcher(identifier).matches()) {
            throw DomainValidationException.of("query", kind, "contains illegal SQL identifier: " + identifier);
        }
        return identifier;
    }

    public static String toSnakeCase(String identifier) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < identifier.length(); i++) {
            char ch = identifier.charAt(i);
            if (Character.isUpperCase(ch)) {
                if (i > 0 && identifier.charAt(i - 1) != '_') {
                    sb.append('_');
                }
                sb.append(Character.toLowerCase(ch));
            } else {
                sb.append(ch);
            }
        }
        return sb.toString().toLowerCase(Locale.ROOT);
    }

    private static String buildNode(
            RelationalBindingSpec rel,
            String rootAlias,
            FilterExpression expr,
            Map<String, Object> params) {
        if (expr == null || expr instanceof FilterExpression.Empty) {
            return "";
        }
        return switch (expr) {
            case FilterExpression.Empty ignored -> "";
            case FilterExpression.And and -> joinLogical(rel, rootAlias, and.expressions(), " AND ", params);
            case FilterExpression.Or or -> joinLogical(rel, rootAlias, or.expressions(), " OR ", params);
            case FilterExpression.Not not -> "NOT (" + buildNode(rel, rootAlias, not.expression(), params) + ")";
            case FilterExpression.Comparison cmp -> buildComparison(rel, rootAlias, cmp, params);
        };
    }

    private static String joinLogical(
            RelationalBindingSpec rel,
            String rootAlias,
            List<FilterExpression> list,
            String op,
            Map<String, Object> params) {
        List<String> parts = new ArrayList<>();
        for (FilterExpression item : list) {
            String part = buildNode(rel, rootAlias, item, params);
            if (!part.isBlank()) {
                parts.add("(" + part + ")");
            }
        }
        return String.join(op, parts);
    }

    private static String buildComparison(
            RelationalBindingSpec rel,
            String rootAlias,
            FilterExpression.Comparison cmp,
            Map<String, Object> params) {
        String field = cmp.field();
        int dot = field.indexOf('.');
        if (dot > 0) {
            String prefix = field.substring(0, dot);
            RelationalChildTableSpec child = rel.children().get(prefix);
            if (child != null) {
                String childField = field.substring(dot + 1);
                String childCol = requireSafeIdentifier(toSnakeCase(childField), "filterField");
                String rootPkCol = resolveColumnName(rel.columns(), rel.primaryKey());
                String inner = buildOperatorSql("c." + childCol, cmp.operator(), cmp.value(), params);
                return "EXISTS (SELECT 1 FROM " + requireSafeIdentifier(child.table(), "childTable")
                        + " c WHERE c." + requireSafeIdentifier(child.foreignKey(), "foreignKey")
                        + " = " + rootAlias + "." + rootPkCol + " AND " + inner + ")";
            }
        }
        String col = resolveColumnName(rel.columns(), field);
        return buildOperatorSql(rootAlias + "." + col, cmp.operator(), cmp.value(), params);
    }

    private static String buildOperatorSql(
            String columnRef,
            FilterOperator op,
            Object value,
            Map<String, Object> params) {
        if (op == FilterOperator.IS_NULL) {
            boolean expectNull = value == null || Boolean.parseBoolean(value.toString());
            return columnRef + (expectNull ? " IS NULL" : " IS NOT NULL");
        }
        if (op == FilterOperator.IN) {
            if (!(value instanceof Collection<?> coll) || coll.isEmpty()) {
                return "1 = 0";
            }
            List<String> placeholders = new ArrayList<>();
            for (Object item : coll) {
                String key = nextParam(params, normalizeSqlValue(item));
                placeholders.add(":" + key);
            }
            return columnRef + " IN (" + String.join(", ", placeholders) + ")";
        }
        return switch (op) {
            case EQ -> columnRef + " = :" + nextParam(params, normalizeSqlValue(value));
            case NEQ -> columnRef + " <> :" + nextParam(params, normalizeSqlValue(value));
            case GT -> columnRef + " > :" + nextParam(params, normalizeSqlValue(value));
            case GTE -> columnRef + " >= :" + nextParam(params, normalizeSqlValue(value));
            case LT -> columnRef + " < :" + nextParam(params, normalizeSqlValue(value));
            case LTE -> columnRef + " <= :" + nextParam(params, normalizeSqlValue(value));
            case CONTAINS -> columnRef + " LIKE :"
                    + nextParam(params, "%" + escapeLikeLiteral(value) + "%") + " ESCAPE '\\'";
            case CONTAINS_IGNORE_CASE -> "LOWER(" + columnRef + ") LIKE :"
                    + nextParam(params, "%" + escapeLikeLiteral(String.valueOf(value).toLowerCase(Locale.ROOT)) + "%")
                    + " ESCAPE '\\'";
            case STARTS_WITH -> columnRef + " LIKE :"
                    + nextParam(params, escapeLikeLiteral(value) + "%") + " ESCAPE '\\'";
            case IN, IS_NULL -> throw new AssertionError("Handled above");
        };
    }

    static String escapeLikeLiteral(Object value) {
        String raw = value == null ? "" : value.toString();
        return raw
                .replace("\\", "\\\\")
                .replace("%", "\\%")
                .replace("_", "\\_");
    }

    private static Object normalizeSqlValue(Object value) {
        if (value instanceof Enum<?> e) {
            return e.name();
        }
        return value;
    }

    private static String nextParam(Map<String, Object> params, Object value) {
        String key = "p" + params.size();
        params.put(key, value);
        return key;
    }
}
