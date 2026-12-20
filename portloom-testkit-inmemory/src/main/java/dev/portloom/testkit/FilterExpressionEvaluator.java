package dev.portloom.testkit;

import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.FilterOperator;
import dev.portloom.runtime.mapper.FieldAccessor;
import dev.portloom.runtime.mapper.RecordMapper;

import java.math.BigDecimal;
import java.util.Collection;
import java.util.Locale;

/**
 * Evaluates driver-neutral {@link FilterExpression} ASTs against Java records or document maps,
 * including dotted paths and 1:N child collections (e.g. {@code lines.productId}).
 */
public final class FilterExpressionEvaluator {

    private FilterExpressionEvaluator() {}

    public static boolean matches(Object candidate, FilterExpression expression) {
        if (expression == null || expression instanceof FilterExpression.Empty) {
            return true;
        }
        return switch (expression) {
            case FilterExpression.Empty ignored -> true;
            case FilterExpression.And and -> and.expressions().stream().allMatch(e -> matches(candidate, e));
            case FilterExpression.Or or -> or.expressions().stream().anyMatch(e -> matches(candidate, e));
            case FilterExpression.Not not -> !matches(candidate, not.expression());
            case FilterExpression.Comparison cmp -> FieldAccessor.pathMatchesPredicate(
                    candidate,
                    cmp.field(),
                    actual -> evaluateComparison(actual, cmp.operator(), cmp.value()));
        };
    }

    private static boolean evaluateComparison(Object actual, FilterOperator op, Object expected) {
        if (op == FilterOperator.IS_NULL) {
            boolean expectNull = expected == null || Boolean.parseBoolean(expected.toString());
            return expectNull == (actual == null);
        }
        if (actual == null) {
            return false;
        }
        return switch (op) {
            case EQ -> valuesEqual(actual, expected);
            case NEQ -> !valuesEqual(actual, expected);
            case IN -> expected instanceof Collection<?> coll
                    && coll.stream().anyMatch(item -> valuesEqual(actual, item));
            case GT -> compareValues(actual, expected) > 0;
            case GTE -> compareValues(actual, expected) >= 0;
            case LT -> compareValues(actual, expected) < 0;
            case LTE -> compareValues(actual, expected) <= 0;
            case CONTAINS -> actual.toString().contains(String.valueOf(expected));
            case CONTAINS_IGNORE_CASE -> actual.toString().toLowerCase(Locale.ROOT)
                    .contains(String.valueOf(expected).toLowerCase(Locale.ROOT));
            case STARTS_WITH -> actual.toString().startsWith(String.valueOf(expected));
            case IS_NULL -> true;
        };
    }

    private static boolean valuesEqual(Object actual, Object expected) {
        if (expected == null) {
            return false;
        }
        if (actual.equals(expected)) {
            return true;
        }
        if (actual instanceof Enum<?> e) {
            return e.name().equals(expected.toString());
        }
        if (actual instanceof BigDecimal a) {
            Object b = RecordMapper.coerceScalar(expected, BigDecimal.class);
            return b instanceof BigDecimal bd && a.compareTo(bd) == 0;
        }
        Object coerced = RecordMapper.coerceScalar(expected, actual.getClass());
        return actual.equals(coerced);
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static int compareValues(Object actual, Object expected) {
        if (actual instanceof BigDecimal a) {
            return a.compareTo((BigDecimal) RecordMapper.coerceScalar(expected, BigDecimal.class));
        }
        if (actual instanceof Number a && expected instanceof Number b) {
            return Double.compare(a.doubleValue(), b.doubleValue());
        }
        Object coerced = RecordMapper.coerceScalar(expected, actual.getClass());
        if (actual instanceof Comparable comp && actual.getClass().isInstance(coerced)) {
            return comp.compareTo(coerced);
        }
        return actual.toString().compareTo(String.valueOf(expected));
    }
}
