package dev.portloom.spec.model;

/**
 * Outbox event emission directive within a {@link FlowOutcomeSpec}.
 */
public record EmitStepSpec(
        String channel,
        String eventType,
        String orderingKeyFrom,
        ProjectionSpec projection,
        String projectorHook) {

    public EmitStepSpec {
        orderingKeyFrom = (orderingKeyFrom == null || orderingKeyFrom.isBlank()) ? "id" : orderingKeyFrom;
        projection = projection == null ? ProjectionSpec.empty() : projection;
    }
}
