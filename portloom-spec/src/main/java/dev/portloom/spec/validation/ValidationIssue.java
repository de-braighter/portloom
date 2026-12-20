package dev.portloom.spec.validation;

import java.util.Objects;

/**
 * Single schema or semantic invariant finding produced by {@code PortloomSpecValidator}.
 */
public record ValidationIssue(
        String code,
        ValidationSeverity severity,
        String pointer,
        String message) {

    public ValidationIssue {
        Objects.requireNonNull(code, "code must not be null");
        Objects.requireNonNull(severity, "severity must not be null");
        Objects.requireNonNull(pointer, "pointer must not be null");
        Objects.requireNonNull(message, "message must not be null");
    }

    public static ValidationIssue error(String code, String pointer, String message) {
        return new ValidationIssue(code, ValidationSeverity.ERROR, pointer, message);
    }

    public static ValidationIssue warning(String code, String pointer, String message) {
        return new ValidationIssue(code, ValidationSeverity.WARNING, pointer, message);
    }

    @Override
    public String toString() {
        return "[" + severity + "] " + code + " at " + pointer + ": " + message;
    }
}
