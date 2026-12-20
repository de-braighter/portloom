package dev.portloom.spec.model;

/**
 * Concurrent query/upstream load step populating a typed context slot prior to {@code decide}/{@code mutator}.
 */
public record LoadStepSpec(
        String slot,
        FlowRef call,
        String inputFrom,
        boolean required) {
}
