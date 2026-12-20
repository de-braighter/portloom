package dev.portloom.spec.model;

import java.util.List;

/**
 * Precondition clause of a {@link FlowDefinitionSpec} ({@code stateIn}, {@code guards}, and optional {@code blockedReason}).
 */
public record FlowWhenSpec(
        List<String> stateIn,
        List<String> guards,
        String blockedReason) {

    public FlowWhenSpec {
        stateIn = stateIn == null ? List.of() : List.copyOf(stateIn);
        guards = guards == null ? List.of() : List.copyOf(guards);
    }

    public FlowWhenSpec(List<String> stateIn, List<String> guards) {
        this(stateIn, guards, null);
    }

    public static FlowWhenSpec empty() {
        return new FlowWhenSpec(List.of(), List.of(), null);
    }
}
