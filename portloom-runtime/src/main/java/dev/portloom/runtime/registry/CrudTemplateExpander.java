package dev.portloom.runtime.registry;

import dev.portloom.spec.model.CommitMode;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.FlowWhenSpec;
import dev.portloom.spec.model.HttpBindingSpec;
import dev.portloom.spec.model.ProjectionSpec;
import dev.portloom.spec.model.SliceSpec;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Desugars declarative {@code crud.*} and {@code custom.*} presets as well as {@code binding.http.ops}
 * into canonical {@link FlowDefinitionSpec} entries so every route, load step, message trigger, and timer
 * runs through the exact same single flow execution path.
 */
public final class CrudTemplateExpander {

    private static final List<String> ALL_CRUD =
            List.of("create", "read", "update", "delete", "search", "upsert");

    private CrudTemplateExpander() {}

    public static Map<String, FlowDefinitionSpec> expand(
            SliceSpec slice,
            Map<String, FlowDefinitionSpec> customTemplates) {
        Map<String, FlowDefinitionSpec> result = new LinkedHashMap<>();

        // 1. Templates (crud.* / custom.*)
        for (String template : slice.templates()) {
            if ("crud.all".equals(template)) {
                for (String verb : ALL_CRUD) {
                    result.put(verb, buildCrudFlow(slice, verb));
                }
            } else if (template.startsWith("crud.")) {
                String verb = template.substring("crud.".length());
                result.put(verb, buildCrudFlow(slice, verb));
            } else if (customTemplates != null && customTemplates.containsKey(template)) {
                FlowDefinitionSpec custom = customTemplates.get(template);
                result.put(template, new FlowDefinitionSpec(
                        template, custom.input(), custom.when(), custom.load(),
                        custom.decide(), custom.on(), custom.outcome(), custom.outOverrideHook()));
            }
        }

        // 2. HTTP binding ops automatically expose matching flows if not explicitly overridden
        if (slice.httpBinding() != null) {
            for (HttpBindingSpec.HttpOpSpec op : slice.httpBinding().ops().values()) {
                result.putIfAbsent(op.name(), new FlowDefinitionSpec(
                        op.name(), op.request(), FlowWhenSpec.empty(), Map.of(),
                        null, Map.of(), FlowOutcomeSpec.none(), null));
            }
        }

        // 3. Explicit slice.flows override desugared templates
        result.putAll(slice.flows());
        return result;
    }

    private static FlowDefinitionSpec buildCrudFlow(SliceSpec slice, String verb) {
        CommitMode commit = switch (verb) {
            case "create" -> CommitMode.INSERT;
            case "update" -> CommitMode.UPDATE;
            case "upsert" -> CommitMode.UPSERT;
            case "delete" -> CommitMode.DELETE;
            default -> CommitMode.NONE;
        };
        String initialState = ("create".equals(verb) && slice.state() != null) ? slice.state().initial() : null;
        return new FlowDefinitionSpec(
                verb,
                ProjectionSpec.empty(),
                FlowWhenSpec.empty(),
                Map.of(),
                null,
                Map.of(),
                new FlowOutcomeSpec(initialState, null, commit, List.of()),
                null);
    }
}
