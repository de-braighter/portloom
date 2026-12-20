package dev.portloom.spec.model;

import java.util.List;

/**
 * Optional lifecycle state metadata turning {@code slice.flows} with {@code when.stateIn} / {@code toState}
 * into a statically verified finite state machine.
 */
public record SliceStateSpec(
        String field,
        String initial,
        List<String> terminal) {

    public SliceStateSpec {
        terminal = terminal == null ? List.of() : List.copyOf(terminal);
    }
}
