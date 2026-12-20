package dev.portloom.spec.model;

import java.util.List;

/**
 * Declarative expression-free field mapping between domain and wire/storage models.
 */
public record FieldMappingRuleSpec(
        String from,
        List<String> fields,
        boolean ignore,
        Object defaultValue,
        String converterHook) {

    public FieldMappingRuleSpec {
        fields = fields == null ? List.of() : List.copyOf(fields);
    }

    public boolean isBundle() {
        return !fields.isEmpty();
    }
}
