package dev.portloom.core.search;

import java.util.Collection;
import java.util.List;
import java.util.Objects;

/**
 * Driver-neutral immutable filter expression AST translated by relational, document,
 * or in-memory search drivers.
 */
public sealed interface FilterExpression
        permits FilterExpression.Empty,
                FilterExpression.Comparison,
                FilterExpression.And,
                FilterExpression.Or,
                FilterExpression.Not {

    static FilterExpression empty() {
        return Empty.INSTANCE;
    }

    static FilterExpression comparison(String field, FilterOperator operator, Object value) {
        return new Comparison(field, operator, value);
    }

    static FilterExpression eq(String field, Object value) {
        return new Comparison(field, FilterOperator.EQ, value);
    }

    static FilterExpression neq(String field, Object value) {
        return new Comparison(field, FilterOperator.NEQ, value);
    }

    static FilterExpression in(String field, Collection<?> values) {
        Objects.requireNonNull(values, "values must not be null");
        return new Comparison(field, FilterOperator.IN, List.copyOf(values));
    }

    static FilterExpression isNull(String field, boolean expectNull) {
        return new Comparison(field, FilterOperator.IS_NULL, expectNull);
    }

    static FilterExpression and(List<FilterExpression> expressions) {
        List<FilterExpression> nonEmpty = expressions.stream()
                .filter(e -> !(e instanceof Empty))
                .toList();
        if (nonEmpty.isEmpty()) {
            return Empty.INSTANCE;
        }
        if (nonEmpty.size() == 1) {
            return nonEmpty.getFirst();
        }
        return new And(nonEmpty);
    }

    static FilterExpression or(List<FilterExpression> expressions) {
        List<FilterExpression> nonEmpty = expressions.stream()
                .filter(e -> !(e instanceof Empty))
                .toList();
        if (nonEmpty.isEmpty()) {
            return Empty.INSTANCE;
        }
        if (nonEmpty.size() == 1) {
            return nonEmpty.getFirst();
        }
        return new Or(nonEmpty);
    }

    static FilterExpression not(FilterExpression expression) {
        return new Not(expression);
    }

    enum Empty implements FilterExpression {
        INSTANCE
    }

    record Comparison(String field, FilterOperator operator, Object value) implements FilterExpression {
        public Comparison {
            Objects.requireNonNull(field, "field must not be null");
            if (field.isBlank()) {
                throw new IllegalArgumentException("field must not be blank");
            }
            Objects.requireNonNull(operator, "operator must not be null");
        }
    }

    record And(List<FilterExpression> expressions) implements FilterExpression {
        public And {
            Objects.requireNonNull(expressions, "expressions must not be null");
            expressions = List.copyOf(expressions);
        }
    }

    record Or(List<FilterExpression> expressions) implements FilterExpression {
        public Or {
            Objects.requireNonNull(expressions, "expressions must not be null");
            expressions = List.copyOf(expressions);
        }
    }

    record Not(FilterExpression expression) implements FilterExpression {
        public Not {
            Objects.requireNonNull(expression, "expression must not be null");
        }
    }
}
