package dev.portloom.spec.model;

/**
 * Relational column mapping metadata for a domain property or dotted value-object path.
 */
public record RelationalColumnRuleSpec(
        String column,
        String references,
        Integer length,
        Integer precision,
        Integer scale,
        Boolean nullable,
        Boolean unique,
        String converterHook) {
}
