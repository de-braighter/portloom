package dev.portloom.spec.model;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Primitive 3: Universal 5-step execution unit unifying stateless operations, CRUD overrides,
 * and FSM transitions ({@code when -> load -> decide/outcome -> commit -> emit}).
 */
public record FlowDefinitionSpec(
        String name,
        ProjectionSpec input,
        FlowWhenSpec when,
        Map<String, LoadStepSpec> load,
        String decide,
        Map<String, FlowOutcomeSpec> on,
        FlowOutcomeSpec outcome,
        String outOverrideHook) {

    public FlowDefinitionSpec {
        input = input == null ? ProjectionSpec.empty() : input;
        when = when == null ? FlowWhenSpec.empty() : when;
        load = load == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(load));
        on = on == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(on));
    }

    public boolean isDecisionFlow() {
        return decide != null && !decide.isBlank();
    }

    public boolean hasStateIn() {
        return !when.stateIn().isEmpty();
    }

    public List<String> guards() {
        return when.guards();
    }

    public FlowOutcomeSpec effectiveOutcome() {
        return outcome == null ? FlowOutcomeSpec.none() : outcome;
    }

    public boolean isCreationFlow(SliceStateSpec state) {
        if (state == null || hasStateIn()) {
            return false;
        }
        FlowOutcomeSpec out = effectiveOutcome();
        return out.commit() == CommitMode.INSERT || (out.toState() != null && !out.toState().isBlank());
    }
}
