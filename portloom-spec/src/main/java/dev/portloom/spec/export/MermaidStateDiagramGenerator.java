package dev.portloom.spec.export;

import dev.portloom.spec.model.EmitStepSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.model.SliceStateSpec;
import dev.portloom.spec.model.TimerTriggerSpec;

import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/**
 * Generates Mermaid {@code stateDiagram-v2} visualizations from stateful slices and their triggers.
 */
public final class MermaidStateDiagramGenerator {

    private MermaidStateDiagramGenerator() {}

    public static String generateAll(PortloomDocument document) {
        StringBuilder out = new StringBuilder();
        List<TimerTriggerSpec> timers = document.extension().triggers().timers();
        for (SliceSpec slice : document.extension().slices().values()) {
            if (slice.state() == null) {
                continue;
            }
            if (!out.isEmpty()) {
                out.append(System.lineSeparator());
            }
            out.append("## ").append(slice.name()).append(System.lineSeparator()).append(System.lineSeparator());
            out.append("```mermaid").append(System.lineSeparator());
            out.append(generate(slice, timers));
            out.append("```").append(System.lineSeparator());
        }
        return out.toString();
    }

    public static String generate(SliceSpec slice, List<TimerTriggerSpec> timers) {
        SliceStateSpec state = slice.state();
        if (state == null) {
            return "stateDiagram-v2" + System.lineSeparator();
        }
        StringBuilder sb = new StringBuilder();
        sb.append("stateDiagram-v2").append(System.lineSeparator());

        boolean initialEdgeEmitted = false;
        for (FlowDefinitionSpec flow : slice.flows().values()) {
            if (flow.isCreationFlow(state) && flow.effectiveOutcome().toState() != null) {
                sb.append("  [*] --> ").append(flow.effectiveOutcome().toState())
                        .append(" : ").append(formatLabel(flow.name(), null, flow.guards(), flow.effectiveOutcome().emit()))
                        .append(System.lineSeparator());
                initialEdgeEmitted = true;
            }
        }
        if (!initialEdgeEmitted) {
            sb.append("  [*] --> ").append(state.initial()).append(System.lineSeparator());
        }

        for (FlowDefinitionSpec flow : slice.flows().values()) {
            if (flow.isCreationFlow(state)) {
                continue;
            }
            for (String from : flow.when().stateIn()) {
                if (flow.isDecisionFlow()) {
                    for (Map.Entry<String, FlowOutcomeSpec> branch : flow.on().entrySet()) {
                        if (branch.getValue().toState() == null) {
                            continue;
                        }
                        sb.append("  ").append(from).append(" --> ").append(branch.getValue().toState())
                                .append(" : ").append(formatLabel(flow.name(), branch.getKey(), flow.guards(), branch.getValue().emit()))
                                .append(System.lineSeparator());
                    }
                } else if (flow.outcome() != null && flow.outcome().toState() != null) {
                    String label = formatLabel(flow.name(), null, flow.guards(), flow.outcome().emit());
                    String timerSuffix = findTimerSuffix(timers, slice.name(), from, flow.name());
                    sb.append("  ").append(from).append(" --> ").append(flow.outcome().toState())
                            .append(" : ").append(label).append(timerSuffix)
                            .append(System.lineSeparator());
                }
            }
        }

        for (String terminal : state.terminal()) {
            sb.append("  ").append(terminal).append(" --> [*]").append(System.lineSeparator());
        }
        return sb.toString();
    }

    private static String findTimerSuffix(
            List<TimerTriggerSpec> timers,
            String sliceName,
            String fromState,
            String flowName) {
        if (timers == null) {
            return "";
        }
        for (TimerTriggerSpec timer : timers) {
            if (timer.target() == null || timer.target().flow() == null) {
                continue;
            }
            if (sliceName.equals(timer.target().flow().slice())
                    && flowName.equals(timer.target().flow().flow())
                    && timer.inStates().contains(fromState)) {
                String trigger = timer.after() != null ? "after " + timer.after() : "at " + timer.atField();
                if (timer.repeat() != null) {
                    trigger = "every " + timer.repeat().every();
                }
                return " [timer " + timer.id() + " " + trigger + "]";
            }
        }
        return "";
    }

    private static String formatLabel(
            String flowName,
            String outcome,
            List<String> guards,
            List<EmitStepSpec> emits) {
        StringBuilder label = new StringBuilder(flowName);
        if (outcome != null) {
            label.append(" [").append(outcome).append("]");
        }
        if (!guards.isEmpty()) {
            label.append(" (guard ").append(String.join(", ", guards)).append(")");
        }
        if (!emits.isEmpty()) {
            String events = emits.stream().map(EmitStepSpec::eventType).collect(Collectors.joining(", "));
            label.append(" (emit ").append(events).append(")");
        }
        return label.toString();
    }
}
