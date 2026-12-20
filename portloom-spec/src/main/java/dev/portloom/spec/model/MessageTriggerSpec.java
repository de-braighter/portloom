package dev.portloom.spec.model;

/**
 * Asynchronous message subscription trigger invoking a canonical {@link FlowRef}.
 */
public record MessageTriggerSpec(
        String id,
        String channel,
        String eventType,
        String idempotentBy,
        ResiliencePolicySpec resilience,
        String deadLetterChannel,
        TriggerTargetSpec target) {

    public MessageTriggerSpec {
        idempotentBy = (idempotentBy == null || idempotentBy.isBlank()) ? "eventId" : idempotentBy;
    }
}
