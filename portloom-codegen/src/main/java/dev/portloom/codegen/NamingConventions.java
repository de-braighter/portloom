package dev.portloom.codegen;

import java.util.Locale;

/**
 * Converts language-neutral {@code kebab-case} hook IDs and schema identifiers
 * into idiomatic Java type, field, and method names.
 */
public final class NamingConventions {

    private NamingConventions() {}

    public static String toPascalCase(String raw) {
        if (raw == null || raw.isBlank()) {
            throw new IllegalArgumentException("Identifier must not be blank");
        }
        StringBuilder out = new StringBuilder();
        boolean upperNext = true;
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch == '-' || ch == '_' || ch == '.') {
                upperNext = true;
                continue;
            }
            if (upperNext) {
                out.append(Character.toUpperCase(ch));
                upperNext = false;
            } else {
                out.append(ch);
            }
        }
        return out.toString();
    }

    public static String toCamelCase(String raw) {
        String pascal = toPascalCase(raw);
        if (pascal.isEmpty()) {
            return pascal;
        }
        return Character.toLowerCase(pascal.charAt(0)) + pascal.substring(1);
    }

    public static String hookClassName(String hookId, String roleSuffix) {
        String base = toPascalCase(hookId);
        if (base.endsWith(roleSuffix)) {
            return base;
        }
        return base + roleSuffix;
    }

    public static String witherName(String fieldName) {
        return "with" + toPascalCase(fieldName);
    }

    public static String enumConstantName(String value) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (Character.isLetterOrDigit(ch)) {
                sb.append(Character.toUpperCase(ch));
            } else {
                sb.append('_');
            }
        }
        String result = sb.toString();
        if (result.isEmpty() || Character.isDigit(result.charAt(0))) {
            return "V_" + result.toUpperCase(Locale.ROOT);
        }
        return result;
    }
}
