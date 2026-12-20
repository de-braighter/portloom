package dev.portloom.codegen;

import dev.portloom.spec.model.PortableSchema;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Emits immutable Java 21 {@code record} definitions with nested enums, defensive list copies,
 * and optional {@code with*} copy methods (used for slice domain models).
 */
public final class RecordSourceEmitter {

    private final JavaTypeMapper typeMapper;

    public RecordSourceEmitter(JavaTypeMapper typeMapper) {
        this.typeMapper = typeMapper;
    }

    public record FieldDef(String name, String javaType, PortableSchema schema, boolean isList) {}

    public String emitRecord(
            String packageName,
            String recordName,
            Map<String, PortableSchema> properties,
            List<String> requiredProperties,
            boolean withCopyMethods,
            String comment) {
        List<FieldDef> fields = new ArrayList<>();
        Map<String, List<String>> nestedEnums = new LinkedHashMap<>();

        properties.forEach((propName, propSchema) -> {
            boolean required = requiredProperties.contains(propName);
            String javaType = typeMapper.resolveFieldType(propSchema, propName, required, false);
            boolean isList = propSchema != null && "array".equals(propSchema.effectiveType());
            if (propSchema != null && !propSchema.enumValues().isEmpty()) {
                nestedEnums.put(javaType, propSchema.enumValues());
            }
            fields.add(new FieldDef(propName, javaType, propSchema, isList));
        });

        StringBuilder sb = new StringBuilder();
        sb.append("package ").append(packageName).append(";\n\n");
        if (comment != null && !comment.isBlank()) {
            sb.append("/**\n * ").append(comment).append("\n */\n");
        }
        sb.append("public record ").append(recordName).append("(");
        for (int i = 0; i < fields.size(); i++) {
            if (i > 0) {
                sb.append(", ");
            }
            FieldDef f = fields.get(i);
            sb.append(f.javaType()).append(" ").append(f.name());
        }
        sb.append(") {\n");

        // Defensive immutable copy for List fields
        List<FieldDef> listFields = fields.stream().filter(FieldDef::isList).toList();
        if (!listFields.isEmpty()) {
            sb.append("\n    public ").append(recordName).append(" {\n");
            for (FieldDef f : listFields) {
                sb.append("        ").append(f.name()).append(" = ").append(f.name())
                        .append(" == null ? java.util.List.of() : java.util.List.copyOf(")
                        .append(f.name()).append(");\n");
            }
            sb.append("    }\n");
        }

        // Nested enums
        for (Map.Entry<String, List<String>> enumEntry : nestedEnums.entrySet()) {
            sb.append("\n    public enum ").append(enumEntry.getKey()).append(" {\n");
            List<String> values = enumEntry.getValue();
            for (int i = 0; i < values.size(); i++) {
                sb.append("        ").append(NamingConventions.enumConstantName(values.get(i)));
                if (i < values.size() - 1) {
                    sb.append(",");
                }
                sb.append("\n");
            }
            sb.append("    }\n");
        }

        // with* copy methods for domain records
        if (withCopyMethods) {
            for (FieldDef target : fields) {
                sb.append("\n    public ").append(recordName).append(" ")
                        .append(NamingConventions.witherName(target.name()))
                        .append("(").append(target.javaType()).append(" value) {\n")
                        .append("        return new ").append(recordName).append("(");
                for (int i = 0; i < fields.size(); i++) {
                    if (i > 0) {
                        sb.append(", ");
                    }
                    FieldDef current = fields.get(i);
                    sb.append(current.name().equals(target.name()) ? "value" : "this." + current.name());
                }
                sb.append(");\n    }\n");
            }
        }

        sb.append("}\n");
        return sb.toString();
    }

    public String emitTopLevelEnum(String packageName, String enumName, List<String> values, String comment) {
        StringBuilder sb = new StringBuilder();
        sb.append("package ").append(packageName).append(";\n\n");
        if (comment != null && !comment.isBlank()) {
            sb.append("/**\n * ").append(comment).append("\n */\n");
        }
        sb.append("public enum ").append(enumName).append(" {\n");
        for (int i = 0; i < values.size(); i++) {
            sb.append("    ").append(NamingConventions.enumConstantName(values.get(i)));
            if (i < values.size() - 1) {
                sb.append(",");
            }
            sb.append("\n");
        }
        sb.append("}\n");
        return sb.toString();
    }
}
