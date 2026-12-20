package dev.portloom.spec.validation;

import java.util.List;
import java.util.Objects;
import java.util.stream.Collectors;

/**
 * Immutable collection of findings emitted by specification validation.
 */
public record ValidationReport(List<ValidationIssue> issues) {

    public ValidationReport {
        Objects.requireNonNull(issues, "issues must not be null");
        issues = List.copyOf(issues);
    }

    public boolean isValid() {
        return issues.stream().noneMatch(i -> i.severity() == ValidationSeverity.ERROR);
    }

    public boolean hasWarnings() {
        return issues.stream().anyMatch(i -> i.severity() == ValidationSeverity.WARNING);
    }

    public List<ValidationIssue> errors() {
        return issues.stream().filter(i -> i.severity() == ValidationSeverity.ERROR).toList();
    }

    public List<ValidationIssue> warnings() {
        return issues.stream().filter(i -> i.severity() == ValidationSeverity.WARNING).toList();
    }

    public boolean hasCode(String code) {
        return issues.stream().anyMatch(i -> i.code().equals(code));
    }

    public String format() {
        if (issues.isEmpty()) {
            return "Validation passed with 0 issues.";
        }
        return issues.stream()
                .map(ValidationIssue::toString)
                .collect(Collectors.joining(System.lineSeparator()));
    }
}
