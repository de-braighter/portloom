package dev.portloom.spec.model;

import java.time.Duration;
import java.util.List;

/**
 * Transactional state timer trigger invoking a canonical {@link FlowRef}.
 */
public record TimerTriggerSpec(
        String id,
        List<String> inStates,
        Duration after,
        String atField,
        RepeatSpec repeat,
        TriggerTargetSpec target) {

    public TimerTriggerSpec {
        inStates = inStates == null ? List.of() : List.copyOf(inStates);
    }

    public record RepeatSpec(Duration every, Integer maxOccurrences) {}
}
