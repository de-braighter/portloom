package dev.portloom.spec.model;

/**
 * Schema property extension ({@code components.schemas.*.properties.*.x-portloom}).
 */
public record PropertyExtensionSpec(
        String from,
        String converterHook,
        FilterRuleSpec filter) {
}
