package dev.portloom.core.search;

import java.util.Objects;

/**
 * Field sort instruction supporting dotted property paths (e.g. {@code total.amount}).
 */
public record SortCriteria(String field, SortDirection direction) {

    public SortCriteria {
        Objects.requireNonNull(field, "field must not be null");
        if (field.isBlank()) {
            throw new IllegalArgumentException("field must not be blank");
        }
        direction = direction == null ? SortDirection.ASC : direction;
    }

    public static SortCriteria asc(String field) {
        return new SortCriteria(field, SortDirection.ASC);
    }

    public static SortCriteria desc(String field) {
        return new SortCriteria(field, SortDirection.DESC);
    }
}
