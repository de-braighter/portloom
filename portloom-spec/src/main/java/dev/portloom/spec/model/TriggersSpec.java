package dev.portloom.spec.model;

import java.util.List;

/**
 * Primitive 4 (Non-HTTP Inbound): Unified asynchronous message subscriptions and transactional state timers.
 */
public record TriggersSpec(
        List<MessageTriggerSpec> messages,
        List<TimerTriggerSpec> timers) {

    public TriggersSpec {
        messages = messages == null ? List.of() : List.copyOf(messages);
        timers = timers == null ? List.of() : List.copyOf(timers);
    }

    public static TriggersSpec empty() {
        return new TriggersSpec(List.of(), List.of());
    }
}
