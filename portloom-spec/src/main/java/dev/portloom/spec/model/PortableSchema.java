package dev.portloom.spec.model;

import java.util.List;
import java.util.Map;

/**
 * Language-neutral JSON Schema (Draft 2020-12 / OpenAPI 3.1 subset) representing a type,
 * value object, DTO, enum, or property.
 */
public record PortableSchema(
        String ref,
        String type,
        List<String> types,
        String format,
        String description,
        List<String> enumValues,
        Object defaultValue,
        Number minimum,
        Number maximum,
        Integer minLength,
        Integer maxLength,
        String pattern,
        PortableSchema items,
        Boolean uniqueItems,
        List<String> required,
        Boolean additionalPropertiesAllowed,
        PortableSchema additionalPropertiesSchema,
        Map<String, PortableSchema> properties,
        Map<String, PropertyExtensionSpec> propertyExtensions) {

    public PortableSchema {
        types = types == null ? List.of() : List.copyOf(types);
        enumValues = enumValues == null ? List.of() : List.copyOf(enumValues);
        required = required == null ? List.of() : List.copyOf(required);
        properties = properties == null ? Map.of() : copyOrdered(properties);
        propertyExtensions = propertyExtensions == null ? Map.of() : copyOrdered(propertyExtensions);
    }

    public boolean isRef() {
        return ref != null && !ref.isBlank();
    }

    public boolean isNullable() {
        return types.contains("null");
    }

    public String effectiveType() {
        if (type != null && !type.isBlank()) {
            return type;
        }
        return types.stream()
                .filter(t -> !"null".equals(t))
                .findFirst()
                .orElse(null);
    }

    public boolean isRequiredProperty(String propertyName) {
        return required.contains(propertyName);
    }

    private static <V> Map<String, V> copyOrdered(Map<String, V> source) {
        return java.util.Collections.unmodifiableMap(new java.util.LinkedHashMap<>(source));
    }
}
