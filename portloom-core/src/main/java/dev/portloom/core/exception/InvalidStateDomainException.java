package dev.portloom.core.exception;

import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Raised when an FSM transition is attempted from a state not permitted by its {@code from} set.
 */
public final class InvalidStateDomainException extends DomainRuntimeException {

    private final String aggregate;
    private final String transition;
    private final String currentState;
    private final List<String> allowedStates;

    public InvalidStateDomainException(
            String aggregate,
            String transition,
            String currentState,
            List<String> allowedStates) {
        super(
                "INVALID_STATE_TRANSITION",
                "Transition '" + transition + "' on " + aggregate
                        + " is not allowed from state '" + currentState
                        + "' (allowed: " + allowedStates + ")",
                Map.of(
                        "aggregate", aggregate,
                        "transition", transition,
                        "currentState", currentState,
                        "allowedStates", List.copyOf(allowedStates)));
        this.aggregate = Objects.requireNonNull(aggregate, "aggregate must not be null");
        this.transition = Objects.requireNonNull(transition, "transition must not be null");
        this.currentState = Objects.requireNonNull(currentState, "currentState must not be null");
        this.allowedStates = List.copyOf(allowedStates);
    }

    public String aggregate() {
        return aggregate;
    }

    public String transition() {
        return transition;
    }

    public String currentState() {
        return currentState;
    }

    public List<String> allowedStates() {
        return allowedStates;
    }
}
