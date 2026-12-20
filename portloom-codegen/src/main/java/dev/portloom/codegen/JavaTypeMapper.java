package dev.portloom.codegen;

import dev.portloom.spec.model.PortableSchema;
import dev.portloom.spec.model.PortloomDocument;

/**
 * Maps portable JSON Schema (Draft 2020-12 / OpenAPI 3.1) types and formats to Java 21 types.
 */
public final class JavaTypeMapper {

    private final CodegenConfig config;

    public JavaTypeMapper(CodegenConfig config) {
        this.config = config;
    }

    public String resolveFieldType(
            PortableSchema schema,
            String fieldName,
            boolean required,
            boolean boxed) {
        if (schema == null) {
            return "Object";
        }
        if (schema.isRef()) {
            return resolveRefType(schema.ref());
        }
        if (!schema.enumValues().isEmpty()) {
            return NamingConventions.toPascalCase(fieldName);
        }
        String type = schema.effectiveType();
        if (type == null) {
            return "Object";
        }
        boolean useBoxed = boxed || !required || schema.isNullable();
        return switch (type) {
            case "string" -> mapStringFormat(schema.format());
            case "boolean" -> useBoxed ? "Boolean" : "boolean";
            case "integer" -> "int64".equals(schema.format())
                    ? (useBoxed ? "Long" : "long")
                    : (useBoxed ? "Integer" : "int");
            case "number" -> mapNumberFormat(schema.format(), useBoxed);
            case "array" -> {
                String elementType = resolveFieldType(schema.items(), fieldName + "Item", true, true);
                yield "java.util.List<" + elementType + ">";
            }
            case "object" -> "java.util.Map<String, Object>";
            default -> "Object";
        };
    }

    public String resolveRefType(String ref) {
        if (ref.startsWith("#/x-portloom/types/")) {
            String name = ref.substring("#/x-portloom/types/".length());
            return config.typesPackage() + "." + NamingConventions.toPascalCase(name);
        }
        if (ref.startsWith("#/components/schemas/")) {
            String name = ref.substring("#/components/schemas/".length());
            return config.dtoPackage() + "." + NamingConventions.toPascalCase(name);
        }
        return NamingConventions.toPascalCase(PortloomDocument.extractSchemaName(ref));
    }

    public static String mapStringFormat(String format) {
        if (format == null) {
            return "String";
        }
        return switch (format) {
            case "uuid" -> "java.util.UUID";
            case "decimal" -> "java.math.BigDecimal";
            case "date-time" -> "java.time.Instant";
            case "date" -> "java.time.LocalDate";
            case "time" -> "java.time.LocalTime";
            case "duration" -> "java.time.Duration";
            case "uri" -> "java.net.URI";
            case "byte" -> "byte[]";
            default -> "String";
        };
    }

    private static String mapNumberFormat(String format, boolean boxed) {
        if ("decimal".equals(format)) {
            return "java.math.BigDecimal";
        }
        if ("float".equals(format)) {
            return boxed ? "Float" : "float";
        }
        return boxed ? "Double" : "double";
    }
}
