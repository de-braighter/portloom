package dev.portloom.spec.model;

/**
 * Declarative closed-world search filter mapping on a search filter DTO property.
 */
public record FilterRuleSpec(
        String field,
        String op,
        String predicateHook) {
}
