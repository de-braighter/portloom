package dev.portloom.spec.model;

import java.util.List;

/**
 * State/mutation/commit/emit consequence applied either directly or per discrete Decider outcome branch.
 */
public record FlowOutcomeSpec(
        String toState,
        String mutator,
        CommitMode commit,
        List<EmitStepSpec> emit) {

    public FlowOutcomeSpec {
        commit = commit == null ? CommitMode.NONE : commit;
        emit = emit == null ? List.of() : List.copyOf(emit);
    }

    public static FlowOutcomeSpec none() {
        return new FlowOutcomeSpec(null, null, CommitMode.NONE, List.of());
    }
}
