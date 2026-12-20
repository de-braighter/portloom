package dev.portloom.e2e.model;

import com.fasterxml.jackson.databind.JsonNode;
import dev.portloom.spec.model.PortloomDocument;

import java.time.Duration;
import java.util.List;
import java.util.Map;

/**
 * Immutable 4-primitive AST for {@code e2e.portloom.yaml} v1.0
 * ({@code actors}, {@code fixtures}, {@code witnesses}, {@code scenarios}).
 */
public record E2eManifest(
        String version,
        String contractPath,
        PortloomDocument contract,
        Map<String, ActorSpec> actors,
        Map<String, JsonNode> fixtures,
        WitnessesSpec witnesses,
        Map<String, ScenarioSpec> scenarios) {

    public record ActorSpec(
            String name,
            String userId,
            String tenantId,
            List<String> roles,
            List<String> scopes,
            Map<String, Object> claims,
            Map<String, String> headers) {}

    public record StubResponseSpec(
            int status,
            JsonNode body,
            Map<String, String> headers,
            Duration delay,
            String fault) {}

    public record DbAssertionSpec(
            String table,
            String collection,
            Map<String, Object> where,
            Integer count,
            Map<String, Object> expect) {}

    public record EmittedEventSpec(
            String channel,
            String eventType,
            int count,
            JsonNode payload) {}

    public record DlqEventSpec(
            String channel,
            String eventType,
            int count) {}

    public record UpstreamCallExpectation(
            Integer count,
            Boolean sameIdempotencyKey,
            JsonNode lastRequest) {}

    public record ProblemExpectation(
            String type,
            String code,
            Integer status,
            String detailContains) {}

    public record ExpectationSpec(
            List<Integer> statuses,
            ProblemExpectation problem,
            String state,
            List<String> allowedFlows,
            JsonNode body,
            List<EmittedEventSpec> emitted,
            List<DlqEventSpec> dlq,
            Map<String, UpstreamCallExpectation> upstreamCalls,
            List<DbAssertionSpec> db) {}

    public record FlowWitnessSpec(
            String actor,
            JsonNode input,
            Map<String, List<StubResponseSpec>> stubs,
            ExpectationSpec expect) {}

    public record GuardWitnessSpec(
            FlowWitnessSpec pass,
            FlowWitnessSpec fail) {}

    public record UpcasterWitnessSpec(
            String slice,
            int fromVersion,
            JsonNode raw,
            ExpectationSpec expect) {}

    public record WitnessesSpec(
            String defaultActor,
            String isolationActor,
            Map<String, FlowWitnessSpec> flows,
            Map<String, GuardWitnessSpec> guards,
            Map<String, Map<String, FlowWitnessSpec>> decisions,
            Map<String, UpcasterWitnessSpec> upcasters,
            Map<String, List<FlowWitnessSpec>> errors) {

        public static WitnessesSpec empty() {
            return new WitnessesSpec(null, null, Map.of(), Map.of(), Map.of(), Map.of(), Map.of());
        }
    }

    public record InjectStepSpec(
            String channel,
            String eventType,
            String eventId,
            JsonNode payload) {}

    public record SeedDbStepSpec(
            String table,
            String collection,
            List<JsonNode> records) {}

    public record ScenarioStepSpec(
            String actor,
            Map<String, List<StubResponseSpec>> stubs,
            String call,
            String key,
            JsonNode input,
            String ifMatch,
            String saveAs,
            InjectStepSpec inject,
            Duration advanceClock,
            SeedDbStepSpec seedDb,
            ExpectationSpec expect) {}

    public record ReachSpec(
            String slice,
            String state,
            String saveAs) {}

    public record ScenarioSpec(
            String name,
            String description,
            String actor,
            Map<String, List<StubResponseSpec>> stubs,
            ReachSpec reach,
            List<ScenarioStepSpec> steps) {}
}
