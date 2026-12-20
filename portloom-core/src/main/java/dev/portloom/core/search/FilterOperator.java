package dev.portloom.core.search;

import java.util.Locale;

/**
 * Driver-neutral closed-world filter operators supported across SQL, document, and in-memory drivers.
 */
public enum FilterOperator {
    EQ,
    NEQ,
    IN,
    GT,
    GTE,
    LT,
    LTE,
    CONTAINS,
    CONTAINS_IGNORE_CASE,
    STARTS_WITH,
    IS_NULL;

    public static FilterOperator fromSpecName(String name) {
        return switch (name) {
            case "eq" -> EQ;
            case "neq" -> NEQ;
            case "in" -> IN;
            case "gt" -> GT;
            case "gte" -> GTE;
            case "lt" -> LT;
            case "lte" -> LTE;
            case "contains" -> CONTAINS;
            case "containsIgnoreCase" -> CONTAINS_IGNORE_CASE;
            case "startsWith" -> STARTS_WITH;
            case "isNull" -> IS_NULL;
            default -> valueOf(name.toUpperCase(Locale.ROOT));
        };
    }
}
