package dev.portloom.spec.validation;

import com.fasterxml.jackson.databind.JsonNode;
import dev.portloom.spec.model.EmitStepSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.FlowRef;
import dev.portloom.spec.model.HttpBindingSpec;
import dev.portloom.spec.model.LoadStepSpec;
import dev.portloom.spec.model.MessageTriggerSpec;
import dev.portloom.spec.model.OperationBindingSpec;
import dev.portloom.spec.model.PathOperationSpec;
import dev.portloom.spec.model.PortableSchema;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.PortloomExtension;
import dev.portloom.spec.model.ProjectionSpec;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.model.SliceStateSpec;
import dev.portloom.spec.model.TimerTriggerSpec;
import dev.portloom.spec.model.UpstreamDocument;
import dev.portloom.spec.model.UpstreamSpec;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Verifies the 7 semantic graph invariants of the 4-primitive {@code x-portloom} v1.0 metamodel
 * beyond Draft 2020-12 JSON Schema syntax.
 */
public final class SemanticInvariantValidator {

    private static final Set<String> CRUD_ALL_OPS =
            Set.of("create", "read", "update", "delete", "search", "upsert");

    public List<ValidationIssue> validate(PortloomDocument doc) {
        List<ValidationIssue> issues = new ArrayList<>();
        PortloomExtension ext = doc.extension();

        checkReferentialIntegrity(doc, ext, issues);
        checkFsmReachabilityAndDeadEnds(ext, issues);
        checkTimerConsistency(doc, ext, issues);
        checkOutcomeBranchPresence(ext, issues);
        checkHttpRetryIdempotency(doc, ext, issues);
        checkPublicContractLeakGuard(doc.rawTree(), issues);
        checkHookSignatureCoherence(doc, ext, issues);

        return issues;
    }

    // Invariant 1: Referential integrity across slices, projections, bindings, flows, channels, and triggers.
    private void checkReferentialIntegrity(PortloomDocument doc, PortloomExtension ext, List<ValidationIssue> issues) {
        var channels = ext.channels();

        for (SliceSpec slice : ext.slices().values()) {
            String base = "#/x-portloom/slices/" + slice.name();
            checkProjection(doc, ext, slice.model(), base + "/model", issues);

            if (slice.httpBinding() != null) {
                HttpBindingSpec http = slice.httpBinding();
                if (!ext.upstreams().containsKey(http.upstream())) {
                    issues.add(ValidationIssue.error("INV1_UNKNOWN_UPSTREAM", base + "/binding/http/upstream",
                            "HTTP binding references unknown upstream '" + http.upstream() + "'"));
                } else {
                    UpstreamDocument upDoc = doc.upstreamDocuments().get(http.upstream());
                    http.ops().forEach((opName, op) -> {
                        String opPtr = base + "/binding/http/ops/" + opName;
                        if (upDoc != null && op.operationId() != null
                                && !upDoc.operationsById().containsKey(op.operationId())) {
                            issues.add(ValidationIssue.error("INV1_UNKNOWN_UPSTREAM_OPERATION", opPtr + "/operationId",
                                    "Upstream '" + http.upstream() + "' does not define operationId '"
                                            + op.operationId() + "'"));
                        }
                        checkProjection(doc, ext, op.request(), opPtr + "/request", issues);
                        checkProjection(doc, ext, op.response(), opPtr + "/response", issues);
                    });
                }
            }

            if (slice.documentBinding() != null) {
                checkProjection(doc, ext, slice.documentBinding().projection(), base + "/binding/document/projection", issues);
            }

            for (FlowDefinitionSpec flow : slice.flows().values()) {
                String fBase = base + "/flows/" + flow.name();
                checkProjection(doc, ext, flow.input(), fBase + "/input", issues);
                for (LoadStepSpec step : flow.load().values()) {
                    checkFlowRefExists(ext, step.call(), fBase + "/load/" + step.slot() + "/call", issues);
                }
                if (flow.outcome() != null) {
                    checkEmitDirectives(doc, ext, flow.outcome().emit(), fBase + "/outcome/emit", issues);
                }
                for (Map.Entry<String, FlowOutcomeSpec> branch : flow.on().entrySet()) {
                    checkEmitDirectives(doc, ext, branch.getValue().emit(), fBase + "/on/" + branch.getKey() + "/emit", issues);
                }
            }
        }

        // Check message triggers
        for (MessageTriggerSpec msg : ext.triggers().messages()) {
            String base = "#/x-portloom/triggers/messages/" + msg.id();
            if (!channels.containsKey(msg.channel())) {
                issues.add(ValidationIssue.error("INV1_UNKNOWN_CHANNEL", base + "/channel",
                        "Message trigger references unknown channel '" + msg.channel() + "'"));
            }
            if (msg.deadLetterChannel() != null && !channels.containsKey(msg.deadLetterChannel())) {
                issues.add(ValidationIssue.error("INV1_UNKNOWN_CHANNEL", base + "/deadLetterChannel",
                        "Message trigger references unknown deadLetterChannel '" + msg.deadLetterChannel() + "'"));
            }
            if (msg.target() != null) {
                checkFlowRefExists(ext, msg.target().flow(), base + "/target/flow", issues);
                checkProjection(doc, ext, msg.target().projection(), base + "/target/projection", issues);
            }
        }

        // Check timer triggers
        for (TimerTriggerSpec timer : ext.triggers().timers()) {
            String base = "#/x-portloom/triggers/timers/" + timer.id();
            if (timer.target() != null) {
                checkFlowRefExists(ext, timer.target().flow(), base + "/target/flow", issues);
                checkProjection(doc, ext, timer.target().projection(), base + "/target/projection", issues);
            }
        }

        // Check HTTP path operation bindings
        for (PathOperationSpec pathOp : doc.pathOperations()) {
            OperationBindingSpec binding = pathOp.binding();
            String base = "#/paths/" + pathOp.path() + "/" + pathOp.method().toLowerCase(Locale.ROOT) + "/x-portloom";
            checkFlowRefExists(ext, binding.flow(), base + "/flow", issues);
        }
    }

    private void checkProjection(
            PortloomDocument doc,
            PortloomExtension ext,
            ProjectionSpec projection,
            String pointer,
            List<ValidationIssue> issues) {
        if (projection == null) {
            return;
        }
        if (projection.fromSchema() != null) {
            if (projection.isUpstreamSchemaRef()) {
                String upName = projection.upstreamName();
                if (!ext.upstreams().containsKey(upName)) {
                    issues.add(ValidationIssue.error("INV1_UNKNOWN_UPSTREAM", pointer + "/fromSchema",
                            "Projection references unknown upstream '" + upName + "'"));
                } else {
                    UpstreamDocument upDoc = doc.upstreamDocuments().get(upName);
                    if (upDoc != null && !upDoc.componentSchemas().containsKey(projection.upstreamSchemaName())) {
                        issues.add(ValidationIssue.error("INV1_UNKNOWN_SCHEMA", pointer + "/fromSchema",
                                "Upstream '" + upName + "' spec does not define schema '"
                                        + projection.upstreamSchemaName() + "'"));
                    }
                }
            } else if (doc.resolveSchemaRef(projection.fromSchema()) == null) {
                issues.add(ValidationIssue.error("INV1_UNKNOWN_SCHEMA", pointer + "/fromSchema",
                        "Projection references unknown schema '" + projection.fromSchema() + "'"));
            }
        }
        projection.addFields().forEach((fieldName, schema) ->
                checkSchemaRefExists(doc, schema, pointer + "/addFields/" + fieldName, issues));
    }

    private void checkFlowRefExists(
            PortloomExtension ext,
            FlowRef ref,
            String pointer,
            List<ValidationIssue> issues) {
        if (ref == null) {
            return;
        }
        SliceSpec slice = ext.slices().get(ref.slice());
        if (slice == null) {
            issues.add(ValidationIssue.error("INV1_UNKNOWN_SLICE", pointer,
                    "FlowRef '" + ref + "' references unknown slice '" + ref.slice() + "'"));
            return;
        }
        if (!availableFlows(slice).contains(ref.flow())) {
            issues.add(ValidationIssue.error("INV1_UNKNOWN_FLOW", pointer,
                    "Slice '" + slice.name() + "' does not define flow '" + ref.flow() + "'"));
        }
    }

    private void checkEmitDirectives(
            PortloomDocument doc,
            PortloomExtension ext,
            List<EmitStepSpec> emits,
            String basePointer,
            List<ValidationIssue> issues) {
        for (int i = 0; i < emits.size(); i++) {
            EmitStepSpec emit = emits.get(i);
            String ptr = basePointer + "[" + i + "]";
            if (!ext.channels().containsKey(emit.channel())) {
                issues.add(ValidationIssue.error("INV1_UNKNOWN_CHANNEL", ptr + "/channel",
                        "Emit step references unknown channel '" + emit.channel() + "'"));
            }
            checkProjection(doc, ext, emit.projection(), ptr + "/projection", issues);
        }
    }

    private void checkSchemaRefExists(PortloomDocument doc, PortableSchema schema, String pointer, List<ValidationIssue> issues) {
        if (schema == null) {
            return;
        }
        if (schema.isRef() && doc.resolveSchemaRef(schema.ref()) == null) {
            issues.add(ValidationIssue.error("INV1_UNKNOWN_SCHEMA", pointer + "/$ref",
                    "Unknown schema reference '" + schema.ref() + "'"));
        }
        if (schema.items() != null) {
            checkSchemaRefExists(doc, schema.items(), pointer + "/items", issues);
        }
        schema.properties().forEach((name, prop) ->
                checkSchemaRefExists(doc, prop, pointer + "/properties/" + name, issues));
    }

    // Invariant 2: FSM reachability from initial state & dead-end freedom for non-terminal states.
    private void checkFsmReachabilityAndDeadEnds(PortloomExtension ext, List<ValidationIssue> issues) {
        for (SliceSpec slice : ext.slices().values()) {
            SliceStateSpec stateSpec = slice.state();
            if (stateSpec == null) {
                continue;
            }
            String base = "#/x-portloom/slices/" + slice.name() + "/state";
            Set<String> allStates = new LinkedHashSet<>();
            allStates.add(stateSpec.initial());
            allStates.addAll(stateSpec.terminal());

            Map<String, Set<String>> adjacency = new HashMap<>();
            Map<String, Boolean> hasOutgoing = new HashMap<>();

            for (FlowDefinitionSpec flow : slice.flows().values()) {
                List<String> targets = collectTargetStates(flow);
                allStates.addAll(flow.when().stateIn());
                allStates.addAll(targets);

                for (String from : flow.when().stateIn()) {
                    hasOutgoing.put(from, true);
                    adjacency.computeIfAbsent(from, k -> new LinkedHashSet<>()).addAll(targets);
                }
            }
            for (TimerTriggerSpec timer : ext.triggers().timers()) {
                if (timer.target() == null || timer.target().flow() == null
                        || !timer.target().flow().slice().equals(slice.name())) {
                    continue;
                }
                allStates.addAll(timer.inStates());
                if (slice.flows().containsKey(timer.target().flow().flow())) {
                    for (String st : timer.inStates()) {
                        hasOutgoing.put(st, true);
                    }
                }
            }

            Set<String> reachable = new HashSet<>();
            Deque<String> queue = new ArrayDeque<>();
            reachable.add(stateSpec.initial());
            queue.add(stateSpec.initial());
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                if (flow.isCreationFlow(stateSpec)) {
                    for (String target : collectTargetStates(flow)) {
                        if (reachable.add(target)) {
                            queue.add(target);
                        }
                    }
                }
            }
            while (!queue.isEmpty()) {
                String current = queue.poll();
                for (String next : adjacency.getOrDefault(current, Set.of())) {
                    if (reachable.add(next)) {
                        queue.add(next);
                    }
                }
            }

            Set<String> terminalSet = Set.copyOf(stateSpec.terminal());
            for (String state : allStates) {
                if (!reachable.contains(state)) {
                    issues.add(ValidationIssue.error("INV2_FSM_UNREACHABLE_STATE", base,
                            "State '" + state + "' in slice '" + slice.name()
                                    + "' is unreachable from initial state '" + stateSpec.initial() + "'"));
                }
                if (!terminalSet.contains(state) && !hasOutgoing.getOrDefault(state, false)) {
                    issues.add(ValidationIssue.error("INV2_FSM_DEAD_END_STATE", base,
                            "Non-terminal state '" + state + "' in slice '" + slice.name()
                                    + "' has no outgoing flow or timer"));
                }
            }
        }
    }

    private static List<String> collectTargetStates(FlowDefinitionSpec flow) {
        List<String> targets = new ArrayList<>();
        if (flow.outcome() != null && flow.outcome().toState() != null) {
            targets.add(flow.outcome().toState());
        }
        for (FlowOutcomeSpec branch : flow.on().values()) {
            if (branch.toState() != null) {
                targets.add(branch.toState());
            }
        }
        return targets;
    }

    // Invariant 3: Timer inStates subset of target flow's when.stateIn & atField must have format: date-time.
    private void checkTimerConsistency(PortloomDocument doc, PortloomExtension ext, List<ValidationIssue> issues) {
        for (TimerTriggerSpec timer : ext.triggers().timers()) {
            if (timer.target() == null || timer.target().flow() == null) {
                continue;
            }
            FlowRef ref = timer.target().flow();
            SliceSpec slice = ext.slices().get(ref.slice());
            if (slice == null) {
                continue;
            }
            String base = "#/x-portloom/triggers/timers/" + timer.id();
            FlowDefinitionSpec flow = slice.flows().get(ref.flow());
            if (flow != null && slice.state() != null) {
                for (String inState : timer.inStates()) {
                    if (!flow.when().stateIn().contains(inState)) {
                        issues.add(ValidationIssue.error("INV3_TIMER_INVALID_STATE", base + "/inStates",
                                "Timer state '" + inState + "' is not in flow '" + ref
                                        + "' allowed 'when.stateIn' states " + flow.when().stateIn()));
                    }
                }
            }
            if (timer.atField() != null) {
                Map<String, PortableSchema> domainFields = resolveDomainFields(doc, slice);
                PortableSchema fieldSchema = resolveFieldPathSchema(doc, domainFields, timer.atField());
                if (fieldSchema == null) {
                    issues.add(ValidationIssue.error("INV3_TIMER_UNKNOWN_AT_FIELD", base + "/atField",
                            "Timer atField '" + timer.atField() + "' does not exist on slice '"
                                    + slice.name() + "' domain model"));
                } else if (!"date-time".equals(fieldSchema.format())) {
                    issues.add(ValidationIssue.error("INV3_TIMER_INVALID_AT_FIELD_FORMAT", base + "/atField",
                            "Timer atField '" + timer.atField() + "' must have format 'date-time' (found '"
                                    + fieldSchema.format() + "')"));
                }
            }
        }
    }

    // Invariant 4 (spec-time part; runtime enum match verified by OutcomeExhaustivenessChecker).
    private void checkOutcomeBranchPresence(PortloomExtension ext, List<ValidationIssue> issues) {
        for (SliceSpec slice : ext.slices().values()) {
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                if (flow.isDecisionFlow() && flow.on().isEmpty()) {
                    issues.add(ValidationIssue.error("INV4_EMPTY_DECIDE_OUTCOMES",
                            "#/x-portloom/slices/" + slice.name() + "/flows/" + flow.name() + "/on",
                            "Decision flow '" + slice.name() + "." + flow.name()
                                    + "' must declare at least one outcome branch under 'on'"));
                }
            }
        }
    }

    // Invariant 5: POST/PATCH on retrying HTTP binding requires idempotencyKeyFrom.
    private void checkHttpRetryIdempotency(PortloomDocument doc, PortloomExtension ext, List<ValidationIssue> issues) {
        for (SliceSpec slice : ext.slices().values()) {
            HttpBindingSpec http = slice.httpBinding();
            if (http == null) {
                continue;
            }
            UpstreamSpec upstream = ext.upstreams().get(http.upstream());
            if (!hasActiveRetry(upstream)) {
                continue;
            }
            http.ops().forEach((opName, op) -> {
                String method = resolveMethod(doc, http.upstream(), op.operationId(), op.method());
                if (isNonIdempotentMethod(method) && isBlank(op.idempotencyKeyFrom())) {
                    issues.add(ValidationIssue.error("INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY",
                            "#/x-portloom/slices/" + slice.name() + "/binding/http/ops/" + opName,
                            "HTTP operation uses " + method + " against retrying upstream '" + http.upstream()
                                    + "' without 'idempotencyKeyFrom'"));
                }
            });
        }
    }

    // Invariant 6: Public schema leak guard — #/components/schemas and #/paths must never $ref #/x-portloom/*.
    private void checkPublicContractLeakGuard(JsonNode root, List<ValidationIssue> issues) {
        JsonNode componentsSchemas = root.path("components").path("schemas");
        if (componentsSchemas.isObject()) {
            scanForPortloomRef(componentsSchemas, "#/components/schemas", issues);
        }
        JsonNode paths = root.path("paths");
        if (paths.isObject()) {
            scanForPortloomRef(paths, "#/paths", issues);
        }
    }

    private void scanForPortloomRef(JsonNode node, String pointer, List<ValidationIssue> issues) {
        if (node == null) {
            return;
        }
        if (node.isObject()) {
            node.fields().forEachRemaining(entry -> {
                String key = entry.getKey();
                JsonNode val = entry.getValue();
                if ("$ref".equals(key) && val.isTextual() && val.asText().startsWith("#/x-portloom/")) {
                    issues.add(ValidationIssue.error("INV6_PUBLIC_SCHEMA_LEAK", pointer + "/$ref",
                            "Public OpenAPI contract must not reference internal extension schema '"
                                    + val.asText() + "'"));
                } else {
                    scanForPortloomRef(val, pointer + "/" + key, issues);
                }
            });
        } else if (node.isArray()) {
            for (int i = 0; i < node.size(); i++) {
                scanForPortloomRef(node.get(i), pointer + "[" + i + "]", issues);
            }
        }
    }

    // Invariant 7: Context and load slot schemas/paths must resolve cleanly.
    private void checkHookSignatureCoherence(PortloomDocument doc, PortloomExtension ext, List<ValidationIssue> issues) {
        ext.context().forEach((name, slot) -> {
            if (slot.schema() == null || (slot.schema().isRef() && doc.resolveSchemaRef(slot.schema().ref()) == null)) {
                issues.add(ValidationIssue.error("INV7_UNRESOLVED_CONTEXT_SCHEMA",
                        "#/x-portloom/context/" + name + "/schema",
                        "Context slot '" + name + "' schema cannot be resolved"));
            }
        });

        for (SliceSpec slice : ext.slices().values()) {
            Map<String, PortableSchema> fields = resolveDomainFields(doc, slice);
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                String basePtr = "#/x-portloom/slices/" + slice.name() + "/flows/" + flow.name() + "/load";
                for (LoadStepSpec step : flow.load().values()) {
                    String ptr = basePtr + "/" + step.slot();
                    if (step.inputFrom() != null && !step.inputFrom().equals(slice.name())) {
                        String relPath = stripSlicePrefix(slice.name(), step.inputFrom());
                        if (resolveFieldPathSchema(doc, fields, relPath) == null) {
                            issues.add(ValidationIssue.error("INV7_UNRESOLVED_LOAD_INPUT_PATH", ptr + "/inputFrom",
                                    "Load step inputFrom '" + step.inputFrom() + "' cannot be resolved on slice '"
                                            + slice.name() + "' model"));
                        }
                    }
                    if (step.call() != null) {
                        SliceSpec target = ext.slices().get(step.call().slice());
                        if (target != null && target.model().fromSchema() != null
                                && doc.resolveSchemaRef(target.model().fromSchema()) == null) {
                            issues.add(ValidationIssue.error("INV7_UNRESOLVED_CALL_RESPONSE", ptr + "/call",
                                    "Target slice '" + target.name() + "' model schema cannot be resolved"));
                        }
                    }
                }
            }
        }
    }

    public static Map<String, PortableSchema> resolveDomainFields(PortloomDocument doc, SliceSpec slice) {
        return resolveProjectionFields(doc, slice.model());
    }

    public static Map<String, PortableSchema> resolveProjectionFields(PortloomDocument doc, ProjectionSpec projection) {
        Map<String, PortableSchema> fields = new LinkedHashMap<>();
        if (projection == null) {
            return fields;
        }
        PortableSchema baseSchema = projection.fromSchema() == null
                ? null
                : doc.resolveSchemaRef(projection.fromSchema());
        if (baseSchema != null) {
            Set<String> include = Set.copyOf(projection.include());
            Set<String> exclude = Set.copyOf(projection.exclude());
            baseSchema.properties().forEach((name, schema) -> {
                if (!include.isEmpty() && !include.contains(name)) {
                    return;
                }
                if (exclude.contains(name)) {
                    return;
                }
                fields.put(name, schema);
            });
        }
        fields.putAll(projection.addFields());
        return fields;
    }

    private PortableSchema resolveFieldPathSchema(
            PortloomDocument doc,
            Map<String, PortableSchema> rootFields,
            String path) {
        String[] segments = path.split("\\.");
        PortableSchema current = rootFields.get(segments[0]);
        for (int i = 1; i < segments.length && current != null; i++) {
            PortableSchema resolved = current.isRef() ? doc.resolveSchemaRef(current.ref()) : current;
            if (resolved == null) {
                return null;
            }
            if ("array".equals(resolved.effectiveType()) && resolved.items() != null) {
                resolved = resolved.items().isRef() ? doc.resolveSchemaRef(resolved.items().ref()) : resolved.items();
            }
            current = resolved == null ? null : resolved.properties().get(segments[i]);
        }
        return current == null ? null : (current.isRef() ? doc.resolveSchemaRef(current.ref()) : current);
    }

    public static Set<String> availableFlows(SliceSpec slice) {
        Set<String> flows = new HashSet<>(slice.flows().keySet());
        for (String template : slice.templates()) {
            if ("crud.all".equals(template)) {
                flows.addAll(CRUD_ALL_OPS);
            } else if (template.startsWith("crud.")) {
                flows.add(template.substring("crud.".length()));
            } else if (template.startsWith("custom.")) {
                flows.add(template);
            }
        }
        if (slice.httpBinding() != null) {
            flows.addAll(slice.httpBinding().ops().keySet());
        }
        return flows;
    }

    private static boolean hasActiveRetry(UpstreamSpec upstream) {
        return upstream != null
                && upstream.resilience() != null
                && upstream.resilience().retry() != null
                && upstream.resilience().retry().maxAttempts() > 1;
    }

    private static String resolveMethod(PortloomDocument doc, String upstreamName, String operationId, String inlineMethod) {
        if (inlineMethod != null && !inlineMethod.isBlank()) {
            return inlineMethod.toUpperCase(Locale.ROOT);
        }
        UpstreamDocument upDoc = doc.upstreamDocuments().get(upstreamName);
        if (upDoc != null && operationId != null) {
            UpstreamDocument.UpstreamOperation op = upDoc.operationsById().get(operationId);
            if (op != null) {
                return op.method();
            }
        }
        return null;
    }

    private static boolean isNonIdempotentMethod(String method) {
        return "POST".equals(method) || "PATCH".equals(method);
    }

    private static String stripSlicePrefix(String sliceName, String path) {
        String prefix = sliceName + ".";
        return path.startsWith(prefix) ? path.substring(prefix.length()) : path;
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }
}
