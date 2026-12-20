package dev.portloom.runtime.execution;

import dev.portloom.core.model.EventEnvelope;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Result of executing any flow through {@link FlowExecutor}.
 */
public record FlowResult(
        Object value,
        long version,
        List<String> allowedFlows,
        Map<String, String> blockedFlows,
        List<EventEnvelope> emittedEvents) {

    public FlowResult {
        allowedFlows = allowedFlows == null ? List.of() : List.copyOf(allowedFlows);
        blockedFlows = blockedFlows == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(blockedFlows));
        emittedEvents = emittedEvents == null ? List.of() : List.copyOf(emittedEvents);
    }

    public FlowResult(
            Object value,
            long version,
            List<String> allowedFlows,
            List<EventEnvelope> emittedEvents) {
        this(value, version, allowedFlows, Map.of(), emittedEvents);
    }
}
