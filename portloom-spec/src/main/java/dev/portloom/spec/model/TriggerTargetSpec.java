package dev.portloom.spec.model;

/**
 * Target specification shared by asynchronous message triggers and transactional state timers.
 */
public record TriggerTargetSpec(
        FlowRef flow,
        String keyFrom,
        ProjectionSpec projection) {

    public TriggerTargetSpec {
        projection = projection == null ? ProjectionSpec.empty() : projection;
    }
}
