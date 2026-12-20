package dev.portloom.e2e.parser;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fasterxml.jackson.dataformat.yaml.YAMLFactory;
import com.networknt.schema.JsonSchema;
import com.networknt.schema.JsonSchemaFactory;
import com.networknt.schema.SpecVersion;
import com.networknt.schema.ValidationMessage;
import dev.portloom.e2e.model.E2eManifest;
import dev.portloom.e2e.model.E2eManifest.ActorSpec;
import dev.portloom.e2e.model.E2eManifest.DbAssertionSpec;
import dev.portloom.e2e.model.E2eManifest.DlqEventSpec;
import dev.portloom.e2e.model.E2eManifest.EmittedEventSpec;
import dev.portloom.e2e.model.E2eManifest.ExpectationSpec;
import dev.portloom.e2e.model.E2eManifest.FlowWitnessSpec;
import dev.portloom.e2e.model.E2eManifest.GuardWitnessSpec;
import dev.portloom.e2e.model.E2eManifest.InjectStepSpec;
import dev.portloom.e2e.model.E2eManifest.ProblemExpectation;
import dev.portloom.e2e.model.E2eManifest.ReachSpec;
import dev.portloom.e2e.model.E2eManifest.ScenarioSpec;
import dev.portloom.e2e.model.E2eManifest.ScenarioStepSpec;
import dev.portloom.e2e.model.E2eManifest.SeedDbStepSpec;
import dev.portloom.e2e.model.E2eManifest.StubResponseSpec;
import dev.portloom.e2e.model.E2eManifest.UpcasterWitnessSpec;
import dev.portloom.e2e.model.E2eManifest.UpstreamCallExpectation;
import dev.portloom.e2e.model.E2eManifest.WitnessesSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.parser.PortloomSpecParser;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Loads and validates {@code e2e.portloom.yaml} manifests against Draft 2020-12
 * {@code schemas/v1/e2e-portloom.schema.json}, resolves {@code from:} fixture inheritance,
 * loads the governing {@link PortloomDocument}, and checks static witness completeness.
 */
public final class E2eManifestLoader {

    private static final String SCHEMA_RESOURCE = "schemas/v1/e2e-portloom.schema.json";

    private final ObjectMapper yamlMapper = new ObjectMapper(new YAMLFactory());
    private final ObjectMapper jsonMapper = new ObjectMapper();
    private final JsonSchema schema;

    public E2eManifestLoader() {
        this.schema = loadBundledSchema();
    }

    public E2eManifest loadFile(Path manifestFile) {
        Path normalized = manifestFile.toAbsolutePath().normalize();
        try {
            JsonNode root = readNode(Files.readString(normalized, StandardCharsets.UTF_8),
                    normalized.getFileName().toString());
            validateSchema(root, normalized.toString());
            String contractRel = root.get("contract").asText();
            Path contractPath = normalized.getParent().resolve(contractRel).normalize();
            PortloomDocument contract = new PortloomSpecParser().parseFile(contractPath);
            return buildManifest(root, contractRel, contract);
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to read E2E manifest: " + normalized, ex);
        }
    }

    public E2eManifest loadClasspath(String resourcePath) {
        String normalized = resourcePath.startsWith("/") ? resourcePath.substring(1) : resourcePath;
        int slash = normalized.lastIndexOf('/');
        String parentDir = slash >= 0 ? normalized.substring(0, slash) : "";
        try (InputStream in = Thread.currentThread().getContextClassLoader().getResourceAsStream(normalized)) {
            if (in == null) {
                throw new IllegalArgumentException("Classpath E2E manifest not found: " + resourcePath);
            }
            String content = new String(in.readAllBytes(), StandardCharsets.UTF_8);
            JsonNode root = readNode(content, normalized);
            validateSchema(root, resourcePath);
            String contractRel = root.get("contract").asText();
            String resolvedContractRes = resolveRelativeClasspath(parentDir, contractRel);
            PortloomDocument contract = new PortloomSpecParser().parseClasspath(resolvedContractRes);
            return buildManifest(root, contractRel, contract);
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to read classpath E2E manifest: " + resourcePath, ex);
        }
    }

    public List<String> verifyWitnessCoverage(E2eManifest manifest) {
        List<String> gaps = new ArrayList<>();
        WitnessesSpec witnesses = manifest.witnesses();
        for (SliceSpec slice : manifest.contract().extension().slices().values()) {
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                for (String guardId : flow.guards()) {
                    if (!witnesses.guards().containsKey(guardId)) {
                        gaps.add("Missing guard witness for '" + guardId + "' (used in " + slice.name() + "." + flow.name() + ")");
                    }
                }
                if (flow.isDecisionFlow()) {
                    String decideId = flow.decide();
                    Map<String, FlowWitnessSpec> branchWitnesses = witnesses.decisions().get(decideId);
                    for (String outcome : flow.on().keySet()) {
                        if (branchWitnesses == null || !branchWitnesses.containsKey(outcome)) {
                            gaps.add("Missing decision witness for '" + decideId + "#" + outcome + "'");
                        }
                    }
                }
            }
        }
        return gaps;
    }

    private void validateSchema(JsonNode root, String sourceLabel) {
        Set<ValidationMessage> errors = schema.validate(root);
        if (!errors.isEmpty()) {
            StringBuilder sb = new StringBuilder("Invalid e2e.portloom.yaml (" + sourceLabel + "):");
            for (ValidationMessage msg : errors) {
                sb.append(System.lineSeparator()).append("  - ").append(msg.getMessage());
            }
            throw new IllegalArgumentException(sb.toString());
        }
    }

    private E2eManifest buildManifest(JsonNode root, String contractRel, PortloomDocument contract) {
        String version = root.get("version").asText();
        Map<String, JsonNode> rawFixtures = new LinkedHashMap<>();
        JsonNode fixturesNode = root.path("fixtures");
        if (fixturesNode.isObject()) {
            fixturesNode.fields().forEachRemaining(e -> rawFixtures.put(e.getKey(), e.getValue()));
        }
        Map<String, JsonNode> resolvedFixtures = new LinkedHashMap<>();
        for (String name : rawFixtures.keySet()) {
            resolvedFixtures.put(name, resolveFixture(name, rawFixtures, new HashSet<>()));
        }

        Map<String, ActorSpec> actors = new LinkedHashMap<>();
        JsonNode actorsNode = root.path("actors");
        if (actorsNode.isObject()) {
            actorsNode.fields().forEachRemaining(e -> actors.put(e.getKey(), parseActor(e.getKey(), e.getValue())));
        }

        WitnessesSpec witnesses = root.has("witnesses")
                ? parseWitnesses(root.get("witnesses"), resolvedFixtures)
                : WitnessesSpec.empty();

        Map<String, ScenarioSpec> scenarios = new LinkedHashMap<>();
        JsonNode scenariosNode = root.path("scenarios");
        if (scenariosNode.isObject()) {
            scenariosNode.fields().forEachRemaining(
                    e -> scenarios.put(e.getKey(), parseScenario(e.getKey(), e.getValue(), resolvedFixtures)));
        }

        return new E2eManifest(version, contractRel, contract, actors, resolvedFixtures, witnesses, scenarios);
    }

    private JsonNode resolveFixture(String name, Map<String, JsonNode> rawFixtures, Set<String> visiting) {
        if (!visiting.add(name)) {
            throw new IllegalArgumentException("Cyclic 'from' fixture inheritance involving '" + name + "'");
        }
        JsonNode node = rawFixtures.get(name);
        if (node == null) {
            throw new IllegalArgumentException("Unknown fixture reference: '" + name + "'");
        }
        JsonNode resolved = resolvePayloadNode(node, rawFixtures, visiting);
        visiting.remove(name);
        return resolved;
    }

    private JsonNode resolvePayloadNode(JsonNode node, Map<String, JsonNode> fixtures, Set<String> visiting) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return null;
        }
        if (node.isTextual()) {
            String ref = node.asText();
            if (fixtures.containsKey(ref)) {
                return resolveFixture(ref, fixtures, visiting).deepCopy();
            }
            return node;
        }
        if (node.isObject() && node.has("from") && node.get("from").isTextual()) {
            String baseName = node.get("from").asText();
            JsonNode base = resolveFixture(baseName, fixtures, visiting);
            if (!base.isObject()) {
                throw new IllegalArgumentException("Fixture '" + baseName + "' inherited via 'from' must be an object");
            }
            ObjectNode merged = ((ObjectNode) base).deepCopy();
            node.fields().forEachRemaining(e -> {
                if (!"from".equals(e.getKey())) {
                    merged.set(e.getKey(), e.getValue().deepCopy());
                }
            });
            return merged;
        }
        return node.deepCopy();
    }

    private ActorSpec parseActor(String name, JsonNode node) {
        String userId = node.hasNonNull("userId")
                ? node.get("userId").asText()
                : UUID.nameUUIDFromBytes(("portloom-actor:" + name).getBytes(StandardCharsets.UTF_8)).toString();
        String tenantId = node.hasNonNull("tenantId") ? node.get("tenantId").asText() : null;
        List<String> roles = readStringList(node.get("roles"));
        List<String> scopes = readStringList(node.get("scopes"));
        @SuppressWarnings("unchecked")
        Map<String, Object> claims = node.has("claims") && node.get("claims").isObject()
                ? jsonMapper.convertValue(node.get("claims"), Map.class)
                : Map.of();
        Map<String, String> headers = new LinkedHashMap<>();
        if (node.has("headers") && node.get("headers").isObject()) {
            node.get("headers").fields().forEachRemaining(e -> headers.put(e.getKey(), e.getValue().asText()));
        }
        return new ActorSpec(name, userId, tenantId, roles, scopes, claims, headers);
    }

    private WitnessesSpec parseWitnesses(JsonNode node, Map<String, JsonNode> fixtures) {
        String defaultActor = textOrNull(node, "defaultActor");
        String isolationActor = textOrNull(node, "isolationActor");

        Map<String, FlowWitnessSpec> flows = new LinkedHashMap<>();
        if (node.has("flows") && node.get("flows").isObject()) {
            node.get("flows").fields().forEachRemaining(
                    e -> flows.put(e.getKey(), parseFlowWitness(e.getValue(), fixtures)));
        }

        Map<String, GuardWitnessSpec> guards = new LinkedHashMap<>();
        if (node.has("guards") && node.get("guards").isObject()) {
            node.get("guards").fields().forEachRemaining(e -> guards.put(
                    e.getKey(),
                    new GuardWitnessSpec(
                            parseFlowWitness(e.getValue().get("pass"), fixtures),
                            parseFlowWitness(e.getValue().get("fail"), fixtures))));
        }

        Map<String, Map<String, FlowWitnessSpec>> decisions = new LinkedHashMap<>();
        if (node.has("decisions") && node.get("decisions").isObject()) {
            node.get("decisions").fields().forEachRemaining(decEntry -> {
                Map<String, FlowWitnessSpec> branches = new LinkedHashMap<>();
                decEntry.getValue().fields().forEachRemaining(
                        b -> branches.put(b.getKey(), parseFlowWitness(b.getValue(), fixtures)));
                decisions.put(decEntry.getKey(), branches);
            });
        }

        Map<String, UpcasterWitnessSpec> upcasters = new LinkedHashMap<>();
        if (node.has("upcasters") && node.get("upcasters").isObject()) {
            node.get("upcasters").fields().forEachRemaining(e -> {
                JsonNode u = e.getValue();
                upcasters.put(e.getKey(), new UpcasterWitnessSpec(
                        u.get("slice").asText(),
                        u.get("fromVersion").asInt(),
                        resolvePayloadNode(u.get("raw"), fixtures, new HashSet<>()),
                        u.has("expect") ? parseExpectation(u.get("expect"), fixtures) : null));
            });
        }

        Map<String, List<FlowWitnessSpec>> errors = new LinkedHashMap<>();
        if (node.has("errors") && node.get("errors").isObject()) {
            node.get("errors").fields().forEachRemaining(e -> {
                List<FlowWitnessSpec> list = new ArrayList<>();
                for (JsonNode item : e.getValue()) {
                    list.add(parseFlowWitness(item, fixtures));
                }
                errors.put(e.getKey(), list);
            });
        }

        return new WitnessesSpec(defaultActor, isolationActor, flows, guards, decisions, upcasters, errors);
    }

    private FlowWitnessSpec parseFlowWitness(JsonNode node, Map<String, JsonNode> fixtures) {
        if (node == null || node.isNull()) {
            return new FlowWitnessSpec(null, null, Map.of(), null);
        }
        return new FlowWitnessSpec(
                textOrNull(node, "actor"),
                node.has("input") ? resolvePayloadNode(node.get("input"), fixtures, new HashSet<>()) : null,
                parseStubMap(node.get("stubs"), fixtures),
                node.has("expect") ? parseExpectation(node.get("expect"), fixtures) : null);
    }

    private Map<String, List<StubResponseSpec>> parseStubMap(JsonNode node, Map<String, JsonNode> fixtures) {
        if (node == null || !node.isObject()) {
            return Map.of();
        }
        Map<String, List<StubResponseSpec>> result = new LinkedHashMap<>();
        node.fields().forEachRemaining(e -> {
            List<StubResponseSpec> responses = new ArrayList<>();
            if (e.getValue().isArray()) {
                for (JsonNode item : e.getValue()) {
                    responses.add(parseStubResponse(item, fixtures));
                }
            } else {
                responses.add(parseStubResponse(e.getValue(), fixtures));
            }
            result.put(e.getKey(), responses);
        });
        return result;
    }

    private StubResponseSpec parseStubResponse(JsonNode node, Map<String, JsonNode> fixtures) {
        int status = node.has("status") ? node.get("status").asInt(200) : 200;
        JsonNode body = node.has("body") ? resolvePayloadNode(node.get("body"), fixtures, new HashSet<>()) : null;
        Map<String, String> headers = new LinkedHashMap<>();
        if (node.has("headers") && node.get("headers").isObject()) {
            node.get("headers").fields().forEachRemaining(h -> headers.put(h.getKey(), h.getValue().asText()));
        }
        Duration delay = node.hasNonNull("delay") ? Duration.parse(node.get("delay").asText()) : null;
        String fault = textOrNull(node, "fault");
        return new StubResponseSpec(status, body, headers, delay, fault);
    }

    private ExpectationSpec parseExpectation(JsonNode node, Map<String, JsonNode> fixtures) {
        List<Integer> statuses = new ArrayList<>();
        if (node.has("status")) {
            JsonNode st = node.get("status");
            if (st.isArray()) {
                st.forEach(s -> statuses.add(s.asInt()));
            } else {
                statuses.add(st.asInt());
            }
        }
        ProblemExpectation problem = null;
        if (node.has("problem") && node.get("problem").isObject()) {
            JsonNode p = node.get("problem");
            problem = new ProblemExpectation(
                    textOrNull(p, "type"),
                    textOrNull(p, "code"),
                    p.hasNonNull("status") ? p.get("status").asInt() : null,
                    textOrNull(p, "detailContains"));
        }
        String state = textOrNull(node, "state");
        List<String> allowedFlows = node.has("allowedFlows") ? readStringList(node.get("allowedFlows")) : null;
        JsonNode body = node.has("body") ? resolvePayloadNode(node.get("body"), fixtures, new HashSet<>()) : null;

        List<EmittedEventSpec> emitted = null;
        if (node.has("emitted") && node.get("emitted").isArray()) {
            emitted = new ArrayList<>();
            for (JsonNode em : node.get("emitted")) {
                emitted.add(new EmittedEventSpec(
                        em.get("channel").asText(),
                        em.get("eventType").asText(),
                        em.has("count") ? em.get("count").asInt(1) : 1,
                        em.has("payload") ? resolvePayloadNode(em.get("payload"), fixtures, new HashSet<>()) : null));
            }
        }

        List<DlqEventSpec> dlq = null;
        if (node.has("dlq") && node.get("dlq").isArray()) {
            dlq = new ArrayList<>();
            for (JsonNode d : node.get("dlq")) {
                dlq.add(new DlqEventSpec(
                        d.get("channel").asText(),
                        textOrNull(d, "eventType"),
                        d.has("count") ? d.get("count").asInt(1) : 1));
            }
        }

        Map<String, UpstreamCallExpectation> upstreamCalls = new LinkedHashMap<>();
        if (node.has("upstreamCalls") && node.get("upstreamCalls").isObject()) {
            node.get("upstreamCalls").fields().forEachRemaining(e -> {
                JsonNode u = e.getValue();
                upstreamCalls.put(e.getKey(), new UpstreamCallExpectation(
                        u.hasNonNull("count") ? u.get("count").asInt() : null,
                        u.hasNonNull("sameIdempotencyKey") ? u.get("sameIdempotencyKey").asBoolean() : null,
                        u.has("lastRequest") ? resolvePayloadNode(u.get("lastRequest"), fixtures, new HashSet<>()) : null));
            });
        }

        List<DbAssertionSpec> db = new ArrayList<>();
        if (node.has("db")) {
            JsonNode dbNode = node.get("db");
            if (dbNode.isArray()) {
                dbNode.forEach(d -> db.add(parseDbAssertion(d)));
            } else if (dbNode.isObject()) {
                db.add(parseDbAssertion(dbNode));
            }
        }

        return new ExpectationSpec(statuses, problem, state, allowedFlows, body, emitted, dlq, upstreamCalls, db);
    }

    @SuppressWarnings("unchecked")
    private DbAssertionSpec parseDbAssertion(JsonNode node) {
        Map<String, Object> where = jsonMapper.convertValue(node.get("where"), Map.class);
        Map<String, Object> expect = node.has("expect") && node.get("expect").isObject()
                ? jsonMapper.convertValue(node.get("expect"), Map.class)
                : Map.of();
        return new DbAssertionSpec(
                textOrNull(node, "table"),
                textOrNull(node, "collection"),
                where,
                node.hasNonNull("count") ? node.get("count").asInt() : null,
                expect);
    }

    private ScenarioSpec parseScenario(String name, JsonNode node, Map<String, JsonNode> fixtures) {
        ReachSpec reach = null;
        if (node.has("reach") && node.get("reach").isObject()) {
            JsonNode r = node.get("reach");
            reach = new ReachSpec(
                    r.get("slice").asText(),
                    r.get("state").asText(),
                    r.hasNonNull("saveAs") ? r.get("saveAs").asText() : "current");
        }
        List<ScenarioStepSpec> steps = new ArrayList<>();
        for (JsonNode stepNode : node.get("steps")) {
            steps.add(parseScenarioStep(stepNode, fixtures));
        }
        return new ScenarioSpec(
                name,
                textOrNull(node, "description"),
                textOrNull(node, "actor"),
                parseStubMap(node.get("stubs"), fixtures),
                reach,
                steps);
    }

    private ScenarioStepSpec parseScenarioStep(JsonNode node, Map<String, JsonNode> fixtures) {
        InjectStepSpec inject = null;
        if (node.has("inject") && node.get("inject").isObject()) {
            JsonNode inj = node.get("inject");
            inject = new InjectStepSpec(
                    inj.get("channel").asText(),
                    inj.get("eventType").asText(),
                    textOrNull(inj, "eventId"),
                    resolvePayloadNode(inj.get("payload"), fixtures, new HashSet<>()));
        }
        SeedDbStepSpec seedDb = null;
        if (node.has("seedDb") && node.get("seedDb").isObject()) {
            JsonNode sd = node.get("seedDb");
            List<JsonNode> records = new ArrayList<>();
            for (JsonNode rec : sd.get("records")) {
                records.add(resolvePayloadNode(rec, fixtures, new HashSet<>()));
            }
            seedDb = new SeedDbStepSpec(textOrNull(sd, "table"), textOrNull(sd, "collection"), records);
        }
        return new ScenarioStepSpec(
                textOrNull(node, "actor"),
                parseStubMap(node.get("stubs"), fixtures),
                textOrNull(node, "call"),
                textOrNull(node, "key"),
                node.has("input") ? resolvePayloadNode(node.get("input"), fixtures, new HashSet<>()) : null,
                textOrNull(node, "ifMatch"),
                textOrNull(node, "saveAs"),
                inject,
                node.hasNonNull("advanceClock") ? Duration.parse(node.get("advanceClock").asText()) : null,
                seedDb,
                node.has("expect") ? parseExpectation(node.get("expect"), fixtures) : null);
    }

    private JsonNode readNode(String content, String filename) throws IOException {
        return filename.endsWith(".json") ? jsonMapper.readTree(content) : yamlMapper.readTree(content);
    }

    private JsonSchema loadBundledSchema() {
        try (InputStream in = Thread.currentThread().getContextClassLoader().getResourceAsStream(SCHEMA_RESOURCE)) {
            if (in != null) {
                JsonNode node = jsonMapper.readTree(in);
                return JsonSchemaFactory.getInstance(SpecVersion.VersionFlag.V202012).getSchema(node);
            }
            Path fallback = Path.of("../schemas/v1/e2e-portloom.schema.json");
            if (Files.exists(fallback)) {
                JsonNode node = jsonMapper.readTree(Files.readString(fallback, StandardCharsets.UTF_8));
                return JsonSchemaFactory.getInstance(SpecVersion.VersionFlag.V202012).getSchema(node);
            }
            throw new IllegalStateException("Bundled schema resource not found: " + SCHEMA_RESOURCE);
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to load " + SCHEMA_RESOURCE, ex);
        }
    }

    private static String resolveRelativeClasspath(String parentDir, String rel) {
        String clean = rel.startsWith("./") ? rel.substring(2) : rel;
        if (parentDir == null || parentDir.isEmpty()) {
            return clean;
        }
        return Path.of(parentDir).resolve(clean).normalize().toString().replace('\\', '/');
    }

    private static String textOrNull(JsonNode node, String field) {
        return (node != null && node.hasNonNull(field)) ? node.get(field).asText() : null;
    }

    private static List<String> readStringList(JsonNode arr) {
        if (arr == null || !arr.isArray()) {
            return List.of();
        }
        List<String> out = new ArrayList<>();
        arr.forEach(item -> out.add(item.asText()));
        return List.copyOf(out);
    }
}
