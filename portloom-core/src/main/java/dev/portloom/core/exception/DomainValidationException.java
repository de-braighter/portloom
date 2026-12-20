package dev.portloom.core.exception;

import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Raised when domain invariants or input validations fail.
 * In asynchronous subscriptions this error routes directly to the dead-letter channel without retries.
 */
public final class DomainValidationException extends DomainRuntimeException {

    private final String entity;
    private final List<FieldViolation> violations;

    public record FieldViolation(String field, String message) {
        public FieldViolation {
            Objects.requireNonNull(field, "field must not be null");
            Objects.requireNonNull(message, "message must not be null");
        }
    }

    public DomainValidationException(String entity, List<FieldViolation> violations) {
        super(
                "DOMAIN_VALIDATION_FAILED",
                formatMessage(entity, violations),
                Map.of("entity", entity, "violations", List.copyOf(violations)));
        this.entity = Objects.requireNonNull(entity, "entity must not be null");
        this.violations = List.copyOf(violations);
    }

    public static DomainValidationException of(String entity, String field, String message) {
        return new DomainValidationException(entity, List.of(new FieldViolation(field, message)));
    }

    public String entity() {
        return entity;
    }

    public List<FieldViolation> violations() {
        return violations;
    }

    private static String formatMessage(String entity, List<FieldViolation> violations) {
        if (violations == null || violations.isEmpty()) {
            return entity + " failed domain validation";
        }
        FieldViolation first = violations.getFirst();
        if (violations.size() == 1) {
            return entity + "." + first.field() + " " + first.message();
        }
        return entity + " failed validation (" + violations.size() + " violations; first: "
                + first.field() + " " + first.message() + ")";
    }
}
