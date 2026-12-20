package dev.portloom.e2e.engine;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.portloom.e2e.harness.JdbcStorageProbe;
import dev.portloom.e2e.harness.TestOidcJwtIssuer;
import dev.portloom.e2e.harness.UpstreamHttpStubServer;
import dev.portloom.e2e.harness.UpstreamHttpStubServer.RecordedUpstreamCall;
import dev.portloom.e2e.model.E2eManifest;
import dev.portloom.e2e.model.E2eManifest.ActorSpec;
import dev.portloom.e2e.model.E2eManifest.DbAssertionSpec;
import dev.portloom.e2e.model.E2eManifest.DlqEventSpec;
import dev.portloom.e2e.model.E2eManifest.EmittedEventSpec;
import dev.portloom.e2e.model.E2eManifest.ExpectationSpec;
import dev.portloom.e2e.model.E2eManifest.FlowWitnessSpec;
import dev.portloom.e2e.model.E2eManifest.GuardWitnessSpec;
import dev.portloom.e2e.model.E2eManifest.ProblemExpectation;
import dev.portloom.e2e.model.E2eManifest.ReachSpec;
import dev.portloom.e2e.model.E2eManifest.ScenarioSpec;
import dev.portloom.e2e.model.E2eManifest.ScenarioStepSpec;
import dev.portloom.e2e.model.E2eManifest.StubResponseSpec;
import dev.portloom.e2e.model.E2eManifest.UpstreamCallExpectation;
import dev.portloom.spec.model.CommitMode;
import dev.portloom.spec.model.EmitStepSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.MessageTriggerSpec;
import dev.portloom.spec.model.PathOperationSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.model.SliceStateSpec;
import dev.portloom.spec.model.TimerTriggerSpec;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

/**
 * Language-neutral Black-Box API E2E synthesis and execution engine for {@code e2e.portloom.yaml} v1.0.
 */
public final class PortloomE2eEngine {

    private record WireResponse(int status, String contentType, String etag, String rawBody, JsonNode json) {}

    private record DrainedChannels(List<JsonNode> messages, List<JsonNode> deadLetters) {
        static DrainedChannels empty() {
            return new DrainedChannels(List.of(), List.of());
        }
    }

    private sealed interface PlanAction permits HttpTransitionAction, AsyncDecisionAction, TimerTransitionAction {}

    private record HttpTransitionAction(String flowCanonical, FlowWitnessSpec witness, String toState)
            implements PlanAction {}

    private record AsyncDecisionAction(String decideId, String outcomeBranch, FlowWitnessSpec witness, String toState)
            implements PlanAction {}

    private record TimerTransitionAction(Duration advanceBy, String timerId, String toState)
            implements PlanAction {}

    private record ReachPlan(
            String creationFlowCanonical,
            JsonNode creationInput,
            Map<String, List<StubResponseSpec>> initialStubs,
            List<PlanAction> actions,
            boolean drainAfterLastHttp) {}

    private record ReachedInstance(String id, String etag, String state, long expectedVersion, JsonNode lastBody) {}

    private final PortloomE2eConfig config;
    private final E2eManifest manifest;
    private final PortloomDocument contract;
    private final ObjectMapper objectMapper = new ObjectMapper();
    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final JdbcStorageProbe jdbcProbe;
    private final Map<String, PathOperationSpec> routesByFlow = new LinkedHashMap<>();

    public PortloomE2eEngine(PortloomE2eConfig config) {
        this.config = Objects.requireNonNull(config, "config");
        this.manifest = config.manifest();
        this.contract = manifest.contract();
        this.jdbcProbe = (config.dbUrl() != null && !config.dbUrl().isBlank())
                ? new JdbcStorageProbe(config.dbUrl(), config.dbUser(), config.dbPassword())
                : null;
        for (PathOperationSpec op : contract.pathOperations()) {
            if (op.binding() != null && op.binding().flow() != null) {
                routesByFlow.put(op.binding().flow().slice() + "." + op.binding().flow().flow(), op);
            }
        }
    }

    public List<E2eCase> buildSuite() {
        List<E2eCase> cases = new ArrayList<>();

        // 1. Layer-0: Public OpenAPI Sanitization & No-Internal-Leak
        cases.add(new E2eCase("Layer-0", "Public OpenAPI spec strips x-portloom and internal bindings",
                this::verifyPublicOpenApiNoLeak));

        // 2. Layer-0: Schema Boundary & Wire Validation Fuzzing
        cases.addAll(synthesizeSchemaBoundaryCases());

        // 3. Layer-0: AuthN, Scope Enforcement & Cross-Tenant Isolation
        if (config.securityEnabled() && config.jwtIssuer() != null && !manifest.actors().isEmpty()) {
            cases.addAll(synthesizeSecurityAndTenantCases());
        }

        // 4. Layer-0: Optimistic Locking (ETag / If-Match) & Search / Pagination / Sort Hardening
        for (SliceSpec slice : contract.extension().slices().values()) {
            if (slice.httpBinding() != null) {
                continue;
            }
            if (hasOptimisticLock(slice) && findCreationFlow(slice) != null) {
                cases.add(new E2eCase("Layer-0",
                        "Slice '" + slice.name() + "' enforces ETag / If-Match optimistic locking (409 on stale version)",
                        () -> verifyOptimisticLocking(slice)));
            }
            if (routesByFlow.containsKey(slice.name() + ".search") && findCreationFlow(slice) != null) {
                cases.add(new E2eCase("Layer-0",
                        "Slice '" + slice.name() + "' search enforces filter operators, maxPageSize clamping, and SQL-sort whitelist",
                        () -> verifySearchPaginationAndSortHardening(slice)));
            }
        }

        // 5. Witness-Synthesis: Guard Pass & Fail Atomicity (Rollback + No-Outbox + No-Orphan-Rows)
        cases.addAll(synthesizeGuardCases());

        // 6. Witness-Synthesis: Full FSM State/Branch Reachability, AllowedFlows, Storage Invariants & Forbidden Transitions (409)
        cases.addAll(synthesizeFsmAndForbiddenTransitionCases());

        // 7. Witness-Synthesis: Transactional State Timers (commit:none version stability, maxOccurrences, SLA expiry)
        if (config.controlUrl() != null) {
            cases.addAll(synthesizeTimerCases());
            cases.addAll(synthesizeMessageIdempotencyAndDlqCases());
        }

        // 8. Opt-in Domain Scenarios (Primitive 4)
        for (ScenarioSpec scenario : manifest.scenarios().values()) {
            cases.add(new E2eCase("Scenario", scenario.name()
                    + (scenario.description() != null ? " — " + scenario.description() : ""),
                    () -> executeScenario(scenario)));
        }

        return List.copyOf(cases);
    }

    // =========================================================================
    // Layer-0 Verifiers
    // =========================================================================

    private void verifyPublicOpenApiNoLeak() throws Exception {
        WireResponse res = sendHttp("GET", config.openApiPath(), null, null, Map.of());
        assertStatus("GET " + config.openApiPath(), List.of(200), res);
        if (res.rawBody().contains("x-portloom")) {
            throw new AssertionError("Public OpenAPI leaked 'x-portloom' metadata");
        }
        for (SliceSpec slice : contract.extension().slices().values()) {
            if (slice.binding() instanceof RelationalBindingSpec rel) {
                for (String internalField : slice.model().addFields().keySet()) {
                    JsonNode dtoProps = res.json().path("components")
                            .path("schemas")
                            .path(slice.model().fromSchema())
                            .path("properties");
                    if (dtoProps.has(internalField)) {
                        throw new AssertionError("Public OpenAPI leaked internal addField '" + internalField
                                + "' on schema '" + slice.model().fromSchema() + "'");
                    }
                }
                if (res.rawBody().contains("\"" + rel.table() + "\"") && !slice.name().equals(rel.table())) {
                    // Check root keys don't expose relational table definitions
                    if (res.json().has("tables")) {
                        throw new AssertionError("Public OpenAPI leaked relational table bindings");
                    }
                }
            }
        }
    }

    private List<E2eCase> synthesizeSchemaBoundaryCases() {
        List<E2eCase> cases = new ArrayList<>();
        ActorSpec defaultActor = resolveDefaultActor();

        for (SliceSpec slice : contract.extension().slices().values()) {
            if (slice.httpBinding() != null) {
                continue;
            }
            String createFlow = findCreationFlow(slice);
            if (createFlow != null && routesByFlow.containsKey(createFlow)) {
                PathOperationSpec createOp = routesByFlow.get(createFlow);
                JsonNode validInput = resolveValidCreationInput(slice, createFlow);
                if (validInput != null && validInput.isObject() && createOp.requestSchemaRef() != null) {
                    String schemaName = PortloomDocument.extractSchemaName(createOp.requestSchemaRef());
                    JsonNode reqSchema = contract.rawTree().path("components").path("schemas").path(schemaName);

                    // Missing required fields -> 400 ProblemDetail
                    JsonNode reqArr = reqSchema.get("required");
                    if (reqArr != null && reqArr.isArray() && !reqArr.isEmpty()) {
                        String firstReqField = reqArr.get(0).asText();
                        cases.add(new E2eCase("Layer-0",
                                createOp.operationId() + " rejects missing required field '" + firstReqField + "' with RFC 9457 400",
                                () -> {
                                    resetEnvironment();
                                    ObjectNode mutated = ((ObjectNode) validInput).deepCopy();
                                    mutated.remove(firstReqField);
                                    WireResponse res = callRoute(createOp, null, mutated, defaultActor, null);
                                    assertProblemDetail(res, List.of(400, 422), "DOMAIN_VALIDATION_FAILED");
                                }));
                    }

                    // Format / length / minimum boundary mutations
                    JsonNode props = reqSchema.path("properties");
                    props.fields().forEachRemaining(propEntry -> {
                        String field = propEntry.getKey();
                        JsonNode propSchema = propEntry.getValue();
                        if ("uuid".equals(propSchema.path("format").asText())) {
                            cases.add(new E2eCase("Layer-0",
                                    createOp.operationId() + " rejects malformed UUID on '" + field + "' with RFC 9457 400",
                                    () -> {
                                        resetEnvironment();
                                        ObjectNode mutated = ((ObjectNode) validInput).deepCopy();
                                        mutated.put(field, "not-a-valid-uuid");
                                        WireResponse res = callRoute(createOp, null, mutated, defaultActor, null);
                                        assertProblemDetail(res, List.of(400, 422), "DOMAIN_VALIDATION_FAILED");
                                    }));
                        } else if (propSchema.has("maxLength")) {
                            int maxLen = propSchema.get("maxLength").asInt();
                            cases.add(new E2eCase("Layer-0",
                                    createOp.operationId() + " rejects maxLength(" + maxLen + ") overflow on '" + field + "'",
                                    () -> {
                                        resetEnvironment();
                                        ObjectNode mutated = ((ObjectNode) validInput).deepCopy();
                                        mutated.put(field, "X".repeat(maxLen + 2));
                                        WireResponse res = callRoute(createOp, null, mutated, defaultActor, null);
                                        assertProblemDetail(res, List.of(400, 422), "DOMAIN_VALIDATION_FAILED");
                                    }));
                        }
                    });
                }
            }

            // Malformed UUID path parameter on read route
            PathOperationSpec readOp = routesByFlow.get(slice.name() + ".read");
            if (readOp != null) {
                cases.add(new E2eCase("Layer-0",
                        readOp.operationId() + " rejects non-UUID path parameter with RFC 9457 400",
                        () -> {
                            WireResponse res = callRoute(readOp, "invalid-uuid-key", null, defaultActor, null);
                            assertProblemDetail(res, List.of(400), "DOMAIN_VALIDATION_FAILED");
                        }));
            }
        }
        return cases;
    }

    private record SecuredRawOperation(
            String method,
            String pathTemplate,
            String operationId,
            List<String> requiredScopes) {}

    private List<E2eCase> synthesizeSecurityAndTenantCases() {
        List<E2eCase> cases = new ArrayList<>();
        ActorSpec defaultActor = resolveDefaultActor();
        TestOidcJwtIssuer issuer = config.jwtIssuer();

        List<SecuredRawOperation> securedOps = extractAllSecuredOperations();
        if (!securedOps.isEmpty()) {
            cases.add(new E2eCase("Layer-0",
                    "All secured routes reject missing and tampered JWTs with 401 and missing scopes with 403",
                    () -> {
                        String sampleKey = UUID.randomUUID().toString();
                        String tamperedJwt = defaultActor == null ? null : issuer.issueTamperedToken(defaultActor);
                        String zeroScopeJwt = defaultActor == null
                                ? null
                                : issuer.signForActorWithScopes(
                                        defaultActor,
                                        List.of("unrelated:scope"),
                                        List.of(),
                                        java.time.Instant.now().plusSeconds(300));

                        for (SecuredRawOperation targetOp : securedOps) {
                            String path = targetOp.pathTemplate().replaceAll("\\{[^}]+}", sampleKey);
                            boolean sendEmptyJson = "POST".equals(targetOp.method())
                                    || "PUT".equals(targetOp.method())
                                    || "PATCH".equals(targetOp.method());
                            JsonNode body = sendEmptyJson ? objectMapper.createObjectNode() : null;

                            // 1. Missing token -> 401
                            WireResponse noAuth = sendHttp(targetOp.method(), path, body, null, Map.of());
                            assertProblemDetailForRoute(targetOp.operationId() + " (missing token)",
                                    noAuth, List.of(401), "AUTHENTICATION_REQUIRED");

                            if (defaultActor != null) {
                                // 2. Tampered signature -> 401
                                WireResponse badSig = sendHttp(targetOp.method(), path, body, tamperedJwt, Map.of());
                                assertProblemDetailForRoute(targetOp.operationId() + " (tampered JWT)",
                                        badSig, List.of(401), "AUTHENTICATION_REQUIRED");

                                // 3. Valid signature but stripped scopes -> 403
                                WireResponse forbidden = sendHttp(targetOp.method(), path, body, zeroScopeJwt, Map.of());
                                assertProblemDetailForRoute(targetOp.operationId() + " (missing scopes)",
                                        forbidden, List.of(403), "INSUFFICIENT_SCOPE");
                            }
                        }
                    }));
        }

        // Cross-tenant isolation, cross-tenant mutation denial, mass-assignment spoofing, and missing tenantId claim check
        String isoName = manifest.witnesses().isolationActor();
        ActorSpec isoActor = isoName == null ? null : manifest.actors().get(isoName);
        if (defaultActor != null && isoActor != null
                && defaultActor.tenantId() != null && isoActor.tenantId() != null
                && !defaultActor.tenantId().equalsIgnoreCase(isoActor.tenantId())) {
            for (SliceSpec slice : contract.extension().slices().values()) {
                String createFlow = findCreationFlow(slice);
                PathOperationSpec readOp = routesByFlow.get(slice.name() + ".read");
                PathOperationSpec searchOp = routesByFlow.get(slice.name() + ".search");
                if (createFlow != null && readOp != null && slice.model().addFields().containsKey("tenantId")) {
                    cases.add(new E2eCase("Layer-0",
                            "Slice '" + slice.name() + "' enforces strict tenant isolation across read, search, and mutation",
                            () -> {
                                resetEnvironment();
                                JsonNode input = resolveValidCreationInput(slice, createFlow);
                                PathOperationSpec createOp = routesByFlow.get(createFlow);
                                WireResponse created = callRoute(createOp, null, input, defaultActor, null);
                                assertStatus("createDraft", List.of(200, 201), created);
                                String id = created.json().get(slice.key()).asText();
                                String initialState = slice.state() != null
                                        ? created.json().path(slice.state().field()).asText()
                                        : null;
                                String initialEtag = created.etag();

                                // Internal tenantId must NOT leak on wire DTO
                                if (created.json().has("tenantId")) {
                                    throw new AssertionError("Wire response leaked internal 'tenantId' field");
                                }

                                // 1. Other tenant cannot read -> 403/404
                                WireResponse foreignRead = callRoute(readOp, id, null, isoActor, null);
                                assertStatus("cross-tenant read", List.of(403, 404), foreignRead);

                                // 2. Other tenant sees 0 records in search
                                if (searchOp != null) {
                                    WireResponse foreignSearch = callRoute(
                                            searchOp, null, objectMapper.createObjectNode(), isoActor, null);
                                    assertStatus("cross-tenant search", List.of(200), foreignSearch);
                                    if (foreignSearch.json().path("totalElements").asInt(-1) != 0) {
                                        throw new AssertionError("Cross-tenant search leaked records to isolationActor");
                                    }
                                }

                                // 3. Other tenant cannot execute state-transition mutation, leaving state & ETag unchanged
                                PathOperationSpec transitionOp = findFirstAllowedHttpTransition(slice, initialState);
                                if (transitionOp != null) {
                                    WireResponse foreignMutate = callRoute(transitionOp, id, null, isoActor, null);
                                    assertStatus("cross-tenant mutation " + transitionOp.operationId(),
                                            List.of(403, 404), foreignMutate);

                                    WireResponse verifyUnchanged = callRoute(readOp, id, null, defaultActor, null);
                                    assertStatus("owner re-read after cross-tenant mutation attempt",
                                            List.of(200), verifyUnchanged);
                                    if (initialState != null && slice.state() != null) {
                                        String afterState = verifyUnchanged.json().path(slice.state().field()).asText();
                                        if (!initialState.equals(afterState)) {
                                            throw new AssertionError("Cross-tenant mutation altered state from '"
                                                    + initialState + "' to '" + afterState + "'");
                                        }
                                    }
                                    if (initialEtag != null && !Objects.equals(initialEtag, verifyUnchanged.etag())) {
                                        throw new AssertionError("Cross-tenant mutation altered ETag from "
                                                + initialEtag + " to " + verifyUnchanged.etag());
                                    }
                                }

                                // 4. Mass-assignment tenantId / primary-key spoofing protection
                                if (input != null && input.isObject()) {
                                    String chosenUuid = UUID.randomUUID().toString();
                                    ObjectNode spoofedInput = ((ObjectNode) input).deepCopy();
                                    spoofedInput.put("tenantId", isoActor.tenantId());
                                    spoofedInput.put(slice.key(), chosenUuid);

                                    WireResponse spoofCreated = callRoute(createOp, null, spoofedInput, defaultActor, null);
                                    assertStatus("create with spoofed tenantId and key", List.of(200, 201), spoofCreated);
                                    String returnedId = spoofCreated.json().get(slice.key()).asText();
                                    if (chosenUuid.equalsIgnoreCase(returnedId)) {
                                        throw new AssertionError("Mass-assignment vulnerability: client-supplied '"
                                                + slice.key() + "' overwrote server-generated key");
                                    }
                                    WireResponse isoReadSpoofed = callRoute(readOp, returnedId, null, isoActor, null);
                                    assertStatus("isolationActor read after tenantId spoofing attempt",
                                            List.of(403, 404), isoReadSpoofed);
                                    WireResponse ownerReadSpoofed = callRoute(readOp, returnedId, null, defaultActor, null);
                                    assertStatus("defaultActor read after tenantId spoofing attempt",
                                            List.of(200), ownerReadSpoofed);
                                }

                                // 5. Missing tenantId claim -> 403 TENANT_CLAIM_REQUIRED
                                String noTenantJwt = issuer.signWithoutTenant(defaultActor);
                                WireResponse noTenantRead = sendHttp(
                                        readOp.method(), substituteKey(readOp, id), null, noTenantJwt, Map.of());
                                assertProblemDetailForRoute(readOp.operationId() + " (missing tenantId claim)",
                                        noTenantRead, List.of(403), "TENANT_CLAIM_REQUIRED");
                                if (searchOp != null) {
                                    WireResponse noTenantSearch = sendHttp(
                                            searchOp.method(), searchOp.path(), objectMapper.createObjectNode(),
                                            noTenantJwt, Map.of());
                                    assertProblemDetailForRoute(searchOp.operationId() + " (missing tenantId claim)",
                                            noTenantSearch, List.of(403), "TENANT_CLAIM_REQUIRED");
                                }
                            }));
                }
            }
        }
        return cases;
    }

    private void verifyOptimisticLocking(SliceSpec slice) throws Exception {
        resetEnvironment();
        ActorSpec actor = resolveDefaultActor();
        String createFlow = findCreationFlow(slice);
        JsonNode input = resolveValidCreationInput(slice, createFlow);
        WireResponse created = callRoute(routesByFlow.get(createFlow), null, input, actor, null);
        assertStatus("create for optimistic lock test", List.of(200, 201), created);
        String id = created.json().get(slice.key()).asText();
        if (created.etag() == null || created.etag().isBlank()) {
            throw new AssertionError("Expected ETag header on optimistic-locked slice '" + slice.name() + "'");
        }

        // Find an allowed HTTP transition from initial state
        PathOperationSpec nextOp = findFirstAllowedHttpTransition(slice, slice.state() != null ? slice.state().initial() : null);
        if (nextOp == null) {
            return;
        }
        // Stale If-Match -> 409/412
        WireResponse stale = callRoute(nextOp, id, null, actor, "\"999\"");
        assertProblemDetail(stale, List.of(409, 412), "OPTIMISTIC_LOCK_CONFLICT");

        // Matching If-Match -> 200 and incremented ETag
        WireResponse fresh = callRoute(nextOp, id, null, actor, created.etag());
        assertStatus("update with valid If-Match", List.of(200), fresh);
        if (Objects.equals(created.etag(), fresh.etag())) {
            throw new AssertionError("Expected ETag to advance after mutation, remained " + fresh.etag());
        }
    }

    private void verifySearchPaginationAndSortHardening(SliceSpec slice) throws Exception {
        resetEnvironment();
        ActorSpec actor = resolveDefaultActor();
        String createFlow = findCreationFlow(slice);
        JsonNode input = resolveValidCreationInput(slice, createFlow);
        WireResponse created = callRoute(routesByFlow.get(createFlow), null, input, actor, null);
        assertStatus("seed for search test", List.of(200, 201), created);

        PathOperationSpec searchOp = routesByFlow.get(slice.name() + ".search");

        // 1. Undeclared filter property -> 400
        ObjectNode unknownFilter = objectMapper.createObjectNode();
        unknownFilter.put("__undeclaredFilterField__", "boom");
        WireResponse badFilter = callRoute(searchOp, null, unknownFilter, actor, null);
        assertProblemDetail(badFilter, List.of(400, 422), "DOMAIN_VALIDATION_FAILED");

        // 2. SQL-injection / unwhitelisted sortField -> 400
        String badSortPath = searchOp.path() + "?sortField="
                + URLEncoder.encode("id; DROP TABLE orders--", StandardCharsets.UTF_8);
        WireResponse badSort = sendHttp(searchOp.method(), badSortPath, objectMapper.createObjectNode(),
                tokenFor(actor), Map.of());
        assertProblemDetail(badSort, List.of(400), "DOMAIN_VALIDATION_FAILED");

        // 3. Oversized page size clamped to maxPageSize
        int maxPageSize = searchOp.binding().maxPageSize();
        String overSizePath = searchOp.path() + "?page=0&size=" + (maxPageSize + 500);
        WireResponse clamped = sendHttp(searchOp.method(), overSizePath, objectMapper.createObjectNode(),
                tokenFor(actor), Map.of());
        assertStatus("search maxPageSize clamping", List.of(200), clamped);
        int returnedSize = clamped.json().path("size").asInt();
        if (returnedSize > maxPageSize) {
            throw new AssertionError("Search size " + returnedSize + " exceeded maxPageSize " + maxPageSize);
        }
        if (clamped.json().path("totalElements").asInt() < 1) {
            throw new AssertionError("Expected seeded record in search results");
        }
    }

    // =========================================================================
    // Witness-Synthesis Verifiers
    // =========================================================================

    private List<E2eCase> synthesizeGuardCases() {
        List<E2eCase> cases = new ArrayList<>();
        for (SliceSpec slice : contract.extension().slices().values()) {
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                String canonical = slice.name() + "." + flow.name();
                PathOperationSpec route = routesByFlow.get(canonical);
                if (route == null) {
                    continue;
                }
                for (String guardId : flow.guards()) {
                    GuardWitnessSpec gw = manifest.witnesses().guards().get(guardId);
                    if (gw == null) {
                        continue;
                    }
                    cases.add(new E2eCase("Witness-Guard",
                            "Guard '" + guardId + "' on " + canonical + " rejects fail-witness atomically (0 DB rows, 0 outbox events) and commits pass-witness",
                            () -> {
                                resetEnvironment();
                                ActorSpec failActor = resolveActor(gw.fail().actor());
                                if (config.stubServer() != null) {
                                    config.stubServer().applyStubs(gw.fail().stubs());
                                }
                                WireResponse failRes = callRoute(route, null, gw.fail().input(), failActor, null);
                                List<Integer> expectedFailStatuses = (gw.fail().expect() != null && !gw.fail().expect().statuses().isEmpty())
                                        ? gw.fail().expect().statuses()
                                        : List.of(400, 409, 422);
                                String expectedCode = (gw.fail().expect() != null && gw.fail().expect().problem() != null)
                                        ? gw.fail().expect().problem().code()
                                        : null;
                                assertProblemDetail(failRes, expectedFailStatuses, expectedCode);

                                // Rollback atomicity: 0 DB rows + 0 outbox events!
                                if (jdbcProbe != null) {
                                    jdbcProbe.assertNoOrphanRowsAfterRollback(slice, 0);
                                }
                                if (config.controlUrl() != null) {
                                    DrainedChannels drained = drainChannels(null);
                                    if (!drained.messages().isEmpty()) {
                                        throw new AssertionError("Guard failure leaked " + drained.messages().size()
                                                + " outbox event(s)");
                                    }
                                }

                                // Pass witness commits cleanly
                                ActorSpec passActor = resolveActor(gw.pass().actor());
                                if (config.stubServer() != null) {
                                    config.stubServer().applyStubs(gw.pass().stubs());
                                }
                                WireResponse passRes = callRoute(route, null, gw.pass().input(), passActor, null);
                                assertStatus("guard pass " + guardId, List.of(200, 201), passRes);
                                if (jdbcProbe != null) {
                                    String id = passRes.json().get(slice.key()).asText();
                                    jdbcProbe.assertRelationalAggregateInvariants(
                                            slice, id,
                                            slice.state() != null ? slice.state().initial() : null,
                                            0L,
                                            passActor != null ? passActor.tenantId() : null,
                                            countInputLines(gw.pass().input()));
                                }
                            }));
                }
            }
        }
        return cases;
    }

    private List<E2eCase> synthesizeFsmAndForbiddenTransitionCases() {
        List<E2eCase> cases = new ArrayList<>();
        for (SliceSpec slice : contract.extension().slices().values()) {
            SliceStateSpec stateSpec = slice.state();
            if (stateSpec == null || slice.httpBinding() != null) {
                continue;
            }
            Map<String, ReachPlan> plans = computeStateReachPlans(slice);
            for (Map.Entry<String, ReachPlan> entry : plans.entrySet()) {
                String targetState = entry.getKey();
                ReachPlan plan = entry.getValue();
                cases.add(new E2eCase("Witness-FSM",
                        "Slice '" + slice.name() + "' reaches state '" + targetState
                                + "' with valid _allowedFlows, DB invariants, and rejects forbidden transitions with 409",
                        () -> {
                            resetEnvironment();
                            ActorSpec actor = resolveDefaultActor();
                            ReachedInstance reached = executeReachPlan(slice, plan, actor);
                            if (!targetState.equals(reached.state())) {
                                throw new AssertionError("Expected state '" + targetState + "', got '" + reached.state() + "'");
                            }

                            // Verify GET read matches state, _allowedFlows, and DB invariants
                            PathOperationSpec readOp = routesByFlow.get(slice.name() + ".read");
                            if (readOp != null) {
                                WireResponse readRes = callRoute(readOp, reached.id(), null, actor, null);
                                assertStatus("read in state " + targetState, List.of(200), readRes);
                                if (!targetState.equals(readRes.json().path(stateSpec.field()).asText())) {
                                    throw new AssertionError("Read state mismatch in " + targetState);
                                }
                                if (readOp.binding().includeAllowedFlows()) {
                                    verifyAllowedFlowsOnWire(slice, targetState, readRes.json());
                                }
                            }

                            if (jdbcProbe != null) {
                                jdbcProbe.assertRelationalAggregateInvariants(
                                        slice, reached.id(), targetState, reached.expectedVersion(),
                                        actor != null ? actor.tenantId() : null, null);
                            }

                            // Every HTTP transition flow where targetState NOT in when.stateIn MUST return 409 Conflict!
                            for (FlowDefinitionSpec candidateFlow : slice.flows().values()) {
                                if (!candidateFlow.hasStateIn() || candidateFlow.when().stateIn().contains(targetState)) {
                                    continue;
                                }
                                PathOperationSpec forbiddenOp = routesByFlow.get(slice.name() + "." + candidateFlow.name());
                                if (forbiddenOp == null) {
                                    continue;
                                }
                                WireResponse forbiddenRes = callRoute(forbiddenOp, reached.id(), null, actor, null);
                                assertProblemDetail(forbiddenRes, List.of(409), null);
                            }
                        }));
            }
        }
        return cases;
    }

    private List<E2eCase> synthesizeTimerCases() {
        List<E2eCase> cases = new ArrayList<>();
        if (contract.extension().triggers() == null || contract.extension().triggers().timers().isEmpty()) {
            return cases;
        }

        // Group timers by (slice, inState) ordered by duration
        Map<String, List<TimerTriggerSpec>> timersBySliceAndState = new LinkedHashMap<>();
        for (TimerTriggerSpec timer : contract.extension().triggers().timers()) {
            if (timer.after() == null) {
                continue;
            }
            String sliceName = timer.target().flow().slice();
            for (String st : timer.inStates()) {
                timersBySliceAndState
                        .computeIfAbsent(sliceName + "::" + st, k -> new ArrayList<>())
                        .add(timer);
            }
        }

        for (Map.Entry<String, List<TimerTriggerSpec>> entry : timersBySliceAndState.entrySet()) {
            String[] parts = entry.getKey().split("::");
            SliceSpec slice = contract.extension().slices().get(parts[0]);
            String armedState = parts[1];
            if (slice == null) {
                continue;
            }
            Map<String, ReachPlan> plans = computeStateReachPlans(slice);
            ReachPlan plan = plans.get(armedState);
            if (plan == null) {
                continue;
            }
            List<TimerTriggerSpec> timers = new ArrayList<>(entry.getValue());
            timers.sort(Comparator.comparing(TimerTriggerSpec::after));

            cases.add(new E2eCase("Witness-Timers",
                    "Slice '" + slice.name() + "' in '" + armedState + "' fires timers chronologically ("
                            + String.join(" -> ", timers.stream().map(t -> t.id() + "@" + t.after()).toList()) + ")",
                    () -> {
                        resetEnvironment();
                        ActorSpec actor = resolveDefaultActor();
                        ReachedInstance reached = executeReachPlan(slice, plan, actor);
                        drainChannels(null); // clear initial setup events

                        Duration elapsed = Duration.ZERO;
                        long currentVersion = reached.expectedVersion();
                        String currentState = armedState;

                        for (TimerTriggerSpec timer : timers) {
                            Duration stepDelta = timer.after().minus(elapsed);
                            if (stepDelta.isNegative() || stepDelta.isZero()) {
                                continue;
                            }
                            advanceClock(stepDelta);
                            elapsed = timer.after();

                            FlowDefinitionSpec targetFlow = slice.flows().get(timer.target().flow().flow());
                            FlowOutcomeSpec outcome = targetFlow.effectiveOutcome();
                            if (outcome.toState() != null) {
                                currentState = outcome.toState();
                            }
                            if (outcome.commit() != CommitMode.NONE) {
                                currentVersion++;
                            }

                            DrainedChannels drained = drainChannels(null);
                            for (EmitStepSpec emit : outcome.emit()) {
                                assertEventPresent(drained.messages(), emit.channel(), emit.eventType());
                            }

                            // Verify commit:none preserved optimistic-lock version in DB!
                            if (jdbcProbe != null) {
                                jdbcProbe.assertRelationalAggregateInvariants(
                                        slice, reached.id(), currentState, currentVersion,
                                        actor != null ? actor.tenantId() : null, null);
                            }
                        }
                    }));
        }
        return cases;
    }

    private List<E2eCase> synthesizeMessageIdempotencyAndDlqCases() {
        List<E2eCase> cases = new ArrayList<>();
        if (contract.extension().triggers() == null) {
            return cases;
        }
        for (MessageTriggerSpec msgTrigger : contract.extension().triggers().messages()) {
            SliceSpec slice = contract.extension().slices().get(msgTrigger.target().flow().slice());
            if (slice == null) {
                continue;
            }
            cases.add(new E2eCase("Witness-Messaging",
                    "Message trigger '" + msgTrigger.id() + "' deduplicates duplicate '"
                            + msgTrigger.idempotentBy() + "' deliveries and routes poison messages to '"
                            + msgTrigger.deadLetterChannel() + "'",
                    () -> {
                        resetEnvironment();
                        // 1. Duplicate eventId injection is idempotently ignored
                        String keyField = msgTrigger.target().keyFrom() == null ? "id" : msgTrigger.target().keyFrom();
                        ObjectNode poisonPayload = objectMapper.createObjectNode();
                        poisonPayload.put(keyField, UUID.randomUUID().toString());
                        String fixedEventId = "dup-test-" + UUID.randomUUID();

                        JsonNode firstInject = injectChannelMessage(
                                msgTrigger.channel(), msgTrigger.eventType(), fixedEventId, poisonPayload);
                        if (firstInject.path("deduplicated").asBoolean(true)) {
                            throw new AssertionError("First message delivery must not be marked deduplicated");
                        }

                        // Poison message targeting missing aggregate routes to deadLetterChannel
                        if (msgTrigger.deadLetterChannel() != null) {
                            DrainedChannels afterFirst = drainChannels(null);
                            long dlqCount = afterFirst.deadLetters().stream()
                                    .filter(d -> msgTrigger.deadLetterChannel().equals(d.path("channel").asText()))
                                    .count();
                            if (dlqCount < 1) {
                                throw new AssertionError("Expected failed message to route to deadLetterChannel '"
                                        + msgTrigger.deadLetterChannel() + "'");
                            }
                        }

                        // Second delivery with identical eventId -> deduplicated, 0 additional DLQ messages!
                        JsonNode secondInject = injectChannelMessage(
                                msgTrigger.channel(), msgTrigger.eventType(), fixedEventId, poisonPayload);
                        if (!secondInject.path("deduplicated").asBoolean(false)) {
                            throw new AssertionError("Duplicate message delivery with same eventId was not deduplicated");
                        }
                        DrainedChannels afterSecond = drainChannels(null);
                        if (!afterSecond.deadLetters().isEmpty() || !afterSecond.messages().isEmpty()) {
                            throw new AssertionError("Duplicate message delivery produced side effects");
                        }
                    }));
        }
        return cases;
    }

    // =========================================================================
    // Scenario Execution (Primitive 4)
    // =========================================================================

    private void executeScenario(ScenarioSpec scenario) throws Exception {
        resetEnvironment();
        if (config.stubServer() != null) {
            config.stubServer().applyStubs(scenario.stubs());
            config.stubServer().clearRecordedCalls();
        }

        ActorSpec currentActor = scenario.actor() != null
                ? manifest.actors().get(scenario.actor())
                : resolveDefaultActor();
        Map<String, String> variables = new LinkedHashMap<>();
        String activeSliceName = null;
        String activeKey = null;

        if (scenario.reach() != null) {
            ReachSpec reach = scenario.reach();
            SliceSpec slice = contract.extension().slices().get(reach.slice());
            if (slice == null) {
                throw new IllegalArgumentException("Unknown slice in reach: " + reach.slice());
            }
            ReachPlan plan = computeStateReachPlans(slice).get(reach.state());
            if (plan == null) {
                throw new IllegalStateException("Cannot synthesize reach path to " + reach.slice() + ":" + reach.state());
            }
            ReachedInstance reached = executeReachPlan(slice, plan, currentActor);
            drainChannels(null); // start scenario steps with clean channel drain buffer
            if (config.stubServer() != null) {
                // Re-apply scenario-level stubs if any
                config.stubServer().applyStubs(scenario.stubs());
                config.stubServer().clearRecordedCalls();
            }
            activeSliceName = slice.name();
            activeKey = reached.id();
            variables.put("key", reached.id());
            variables.put(reach.saveAs() + ".id", reached.id());
            if (reached.etag() != null) {
                variables.put(reach.saveAs() + ".etag", reached.etag());
            }
        }

        WireResponse lastHttpResponse = null;
        for (ScenarioStepSpec step : scenario.steps()) {
            ActorSpec stepActor = step.actor() != null ? manifest.actors().get(step.actor()) : currentActor;
            if (config.stubServer() != null && !step.stubs().isEmpty()) {
                config.stubServer().applyStubs(step.stubs());
            }

            if (step.call() != null) {
                PathOperationSpec op = routesByFlow.get(step.call());
                if (op == null) {
                    throw new IllegalArgumentException("Flow '" + step.call() + "' has no HTTP path binding");
                }
                activeSliceName = op.binding().flow().slice();
                String resolvedKey = resolveVarString(step.key(), variables);
                if (resolvedKey == null && activeKey != null && op.path().contains("{")) {
                    resolvedKey = activeKey;
                }
                String resolvedIfMatch = resolveVarString(step.ifMatch(), variables);
                JsonNode resolvedInput = substituteJsonVars(step.input(), variables);

                lastHttpResponse = callRoute(op, resolvedKey, resolvedInput, stepActor, resolvedIfMatch);
                SliceSpec slice = contract.extension().slices().get(activeSliceName);
                if (slice != null && lastHttpResponse.json() != null && lastHttpResponse.json().hasNonNull(slice.key())) {
                    activeKey = lastHttpResponse.json().get(slice.key()).asText();
                    variables.put("key", activeKey);
                    if (step.saveAs() != null) {
                        variables.put(step.saveAs() + ".id", activeKey);
                        if (lastHttpResponse.etag() != null) {
                            variables.put(step.saveAs() + ".etag", lastHttpResponse.etag());
                        }
                    }
                }
            } else if (step.inject() != null) {
                JsonNode payload = substituteJsonVars(step.inject().payload(), variables);
                injectChannelMessage(step.inject().channel(), step.inject().eventType(), step.inject().eventId(), payload);
            } else if (step.advanceClock() != null) {
                advanceClock(step.advanceClock());
            } else if (step.seedDb() != null && jdbcProbe != null) {
                List<JsonNode> records = step.seedDb().records().stream()
                        .map(r -> substituteJsonVars(r, variables))
                        .toList();
                jdbcProbe.seedRecords(step.seedDb().table(), records);
            }

            if (step.expect() != null) {
                evaluateExpectation(step.expect(), lastHttpResponse, activeSliceName, activeKey, stepActor, variables);
            }
        }
    }

    private void evaluateExpectation(
            ExpectationSpec exp,
            WireResponse lastHttp,
            String activeSliceName,
            String activeKey,
            ActorSpec actor,
            Map<String, String> variables) throws Exception {
        // Always drain channels first when control port is active so pending outbox subscriptions settle
        DrainedChannels drained = config.controlUrl() != null ? drainChannels(null) : DrainedChannels.empty();

        if (!exp.statuses().isEmpty() && lastHttp != null) {
            assertStatus("scenario HTTP status", exp.statuses(), lastHttp);
        }
        if (exp.problem() != null && lastHttp != null) {
            List<Integer> st = exp.problem().status() != null
                    ? List.of(exp.problem().status())
                    : (!exp.statuses().isEmpty() ? exp.statuses() : List.of(400, 401, 403, 404, 409, 412, 422, 503));
            assertProblemDetail(lastHttp, st, exp.problem().code());
        }

        if (exp.state() != null && activeSliceName != null && activeKey != null) {
            SliceSpec slice = contract.extension().slices().get(activeSliceName);
            PathOperationSpec readOp = routesByFlow.get(activeSliceName + ".read");
            if (slice != null && slice.state() != null && readOp != null) {
                WireResponse readRes = callRoute(readOp, activeKey, null, actor, null);
                assertStatus("read for expect.state", List.of(200), readRes);
                String actualState = readRes.json().path(slice.state().field()).asText();
                if (!exp.state().equals(actualState)) {
                    throw new AssertionError("Expected state '" + exp.state() + "', actual '" + actualState + "'");
                }
            }
        }

        if (exp.emitted() != null) {
            if (exp.emitted().isEmpty()) {
                if (!drained.messages().isEmpty()) {
                    throw new AssertionError("Expected 0 emitted events, but drained " + drained.messages());
                }
            } else {
                for (EmittedEventSpec expectedEmit : exp.emitted()) {
                    long matched = drained.messages().stream()
                            .filter(m -> expectedEmit.channel().equals(m.path("channel").asText())
                                    && expectedEmit.eventType().equals(m.path("eventType").asText()))
                            .count();
                    if (matched != expectedEmit.count()) {
                        throw new AssertionError("Expected " + expectedEmit.count() + " event(s) of "
                                + expectedEmit.channel() + "/" + expectedEmit.eventType() + ", got " + matched);
                    }
                }
            }
        }

        if (exp.dlq() != null) {
            for (DlqEventSpec d : exp.dlq()) {
                long matched = drained.deadLetters().stream()
                        .filter(m -> d.channel().equals(m.path("channel").asText())
                                && (d.eventType() == null || d.eventType().equals(m.path("eventType").asText())))
                        .count();
                if (matched != d.count()) {
                    throw new AssertionError("Expected " + d.count() + " DLQ message(s) on " + d.channel()
                            + ", got " + matched);
                }
            }
        }

        if (config.stubServer() != null && !exp.upstreamCalls().isEmpty()) {
            for (Map.Entry<String, UpstreamCallExpectation> entry : exp.upstreamCalls().entrySet()) {
                List<RecordedUpstreamCall> calls = config.stubServer().callsFor(entry.getKey());
                UpstreamCallExpectation uExp = entry.getValue();
                if (uExp.count() != null && calls.size() != uExp.count()) {
                    throw new AssertionError("Expected " + uExp.count() + " upstream call(s) to "
                            + entry.getKey() + ", actual " + calls.size());
                }
                if (Boolean.TRUE.equals(uExp.sameIdempotencyKey()) && !calls.isEmpty()) {
                    Set<String> keys = new LinkedHashSet<>();
                    for (RecordedUpstreamCall c : calls) {
                        if (c.idempotencyKey() == null || c.idempotencyKey().isBlank()) {
                            throw new AssertionError("Missing Idempotency-Key header on upstream call to " + entry.getKey());
                        }
                        keys.add(c.idempotencyKey());
                    }
                    if (keys.size() != 1) {
                        throw new AssertionError("Expected identical Idempotency-Key across all "
                                + calls.size() + " attempts to " + entry.getKey() + ", got " + keys);
                    }
                }
            }
        }

        if (jdbcProbe != null && !exp.db().isEmpty()) {
            for (DbAssertionSpec dbAssertion : exp.db()) {
                jdbcProbe.evaluateAssertion(dbAssertion, variables);
            }
        }
    }

    // =========================================================================
    // Generic BFS State Reachability Planner
    // =========================================================================

    private Map<String, ReachPlan> computeStateReachPlans(SliceSpec slice) {
        Map<String, ReachPlan> plans = new LinkedHashMap<>();
        SliceStateSpec stateSpec = slice.state();
        String createFlow = findCreationFlow(slice);
        if (stateSpec == null || createFlow == null || !routesByFlow.containsKey(createFlow)) {
            return plans;
        }

        JsonNode baseCreateInput = resolveValidCreationInput(slice, createFlow);
        String initialState = stateSpec.initial();
        plans.put(initialState, new ReachPlan(createFlow, baseCreateInput, Map.of(), List.of(), true));

        // Map message-triggered flows on this slice
        Map<String, FlowDefinitionSpec> asyncMessageFlowsByEvent = new LinkedHashMap<>();
        if (contract.extension().triggers() != null) {
            for (MessageTriggerSpec mt : contract.extension().triggers().messages()) {
                if (slice.name().equals(mt.target().flow().slice())) {
                    FlowDefinitionSpec targetFlow = slice.flows().get(mt.target().flow().flow());
                    if (targetFlow != null) {
                        asyncMessageFlowsByEvent.put(mt.channel() + "::" + mt.eventType(), targetFlow);
                    }
                }
            }
        }

        Deque<String> queue = new ArrayDeque<>();
        queue.add(initialState);

        while (!queue.isEmpty()) {
            String current = queue.poll();
            ReachPlan prefix = plans.get(current);

            // 1. HTTP-reachable direct transitions from 'current'
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                String canonical = slice.name() + "." + flow.name();
                if (!routesByFlow.containsKey(canonical) || !flow.hasStateIn() || !flow.when().stateIn().contains(current)) {
                    continue;
                }
                FlowWitnessSpec fw = manifest.witnesses().flows().get(canonical);
                String nextState = flow.effectiveOutcome().toState();
                if (nextState == null) {
                    continue;
                }

                // Check if this HTTP flow emits an event subscribed by an async flow on the same slice
                FlowDefinitionSpec chainedAsync = null;
                for (EmitStepSpec emit : flow.effectiveOutcome().emit()) {
                    FlowDefinitionSpec candidate = asyncMessageFlowsByEvent.get(emit.channel() + "::" + emit.eventType());
                    if (candidate != null && candidate.hasStateIn() && candidate.when().stateIn().contains(nextState)) {
                        chainedAsync = candidate;
                        break;
                    }
                }

                // (a) Immediate post-HTTP state (before outbox relay)
                if (!plans.containsKey(nextState)) {
                    List<PlanAction> nextActions = new ArrayList<>(prefix.actions());
                    nextActions.add(new HttpTransitionAction(canonical, fw, nextState));
                    plans.put(nextState, new ReachPlan(
                            prefix.creationFlowCanonical(),
                            prefix.creationInput(),
                            prefix.initialStubs(),
                            List.copyOf(nextActions),
                            chainedAsync == null));
                    if (chainedAsync == null) {
                        queue.add(nextState);
                    }
                }

                // (b) Chained async decision / direct outcome states (when controlUrl relays outbox)
                if (chainedAsync != null && config.controlUrl() != null && chainedAsync.isDecisionFlow()) {
                    String decideId = chainedAsync.decide();
                    Map<String, FlowWitnessSpec> branches = manifest.witnesses().decisions().getOrDefault(decideId, Map.of());
                    for (Map.Entry<String, FlowOutcomeSpec> branchEntry : chainedAsync.on().entrySet()) {
                        String outcomeName = branchEntry.getKey();
                        String branchTargetState = branchEntry.getValue().toState();
                        FlowWitnessSpec bw = branches.get(outcomeName);
                        if (branchTargetState == null || bw == null || plans.containsKey(branchTargetState)) {
                            continue;
                        }
                        JsonNode effectiveCreateInput = bw.input() != null ? bw.input() : prefix.creationInput();
                        List<PlanAction> branchActions = new ArrayList<>(prefix.actions());
                        branchActions.add(new HttpTransitionAction(canonical, fw, nextState));
                        branchActions.add(new AsyncDecisionAction(decideId, outcomeName, bw, branchTargetState));
                        plans.put(branchTargetState, new ReachPlan(
                                prefix.creationFlowCanonical(),
                                effectiveCreateInput,
                                bw.stubs(),
                                List.copyOf(branchActions),
                                true));
                        queue.add(branchTargetState);
                    }
                }
            }

            // 2. State-timer transitions from 'current' (when controlUrl is available)
            if (config.controlUrl() != null && contract.extension().triggers() != null) {
                for (TimerTriggerSpec timer : contract.extension().triggers().timers()) {
                    if (timer.after() == null
                            || !slice.name().equals(timer.target().flow().slice())
                            || !timer.inStates().contains(current)) {
                        continue;
                    }
                    FlowDefinitionSpec timerFlow = slice.flows().get(timer.target().flow().flow());
                    if (timerFlow == null || timerFlow.effectiveOutcome().toState() == null) {
                        continue;
                    }
                    String timerTarget = timerFlow.effectiveOutcome().toState();
                    if (!plans.containsKey(timerTarget)) {
                        List<PlanAction> timerActions = new ArrayList<>(prefix.actions());
                        timerActions.add(new TimerTransitionAction(timer.after(), timer.id(), timerTarget));
                        plans.put(timerTarget, new ReachPlan(
                                prefix.creationFlowCanonical(),
                                prefix.creationInput(),
                                prefix.initialStubs(),
                                List.copyOf(timerActions),
                                true));
                        queue.add(timerTarget);
                    }
                }
            }
        }
        return plans;
    }

    private ReachedInstance executeReachPlan(SliceSpec slice, ReachPlan plan, ActorSpec actor) throws Exception {
        if (config.stubServer() != null) {
            config.stubServer().applyStubs(plan.initialStubs());
        }
        PathOperationSpec createOp = routesByFlow.get(plan.creationFlowCanonical());
        WireResponse created = callRoute(createOp, null, plan.creationInput(), actor, null);
        assertStatus("create in reachPlan", List.of(200, 201), created);

        String id = created.json().get(slice.key()).asText();
        String etag = created.etag();
        String currentState = slice.state() != null ? created.json().path(slice.state().field()).asText() : null;
        long expectedVersion = 0L;
        JsonNode lastBody = created.json();

        for (int i = 0; i < plan.actions().size(); i++) {
            PlanAction action = plan.actions().get(i);
            boolean isLast = (i == plan.actions().size() - 1);

            switch (action) {
                case HttpTransitionAction httpAct -> {
                    if (config.stubServer() != null && httpAct.witness() != null) {
                        config.stubServer().applyStubs(httpAct.witness().stubs());
                    }
                    PathOperationSpec op = routesByFlow.get(httpAct.flowCanonical());
                    JsonNode stepInput = httpAct.witness() != null ? httpAct.witness().input() : null;
                    WireResponse res = callRoute(op, id, stepInput, actor, null);
                    assertStatus("transition " + httpAct.flowCanonical(), List.of(200), res);
                    etag = res.etag();
                    lastBody = res.json();
                    currentState = slice.state() != null ? res.json().path(slice.state().field()).asText() : httpAct.toState();
                    expectedVersion++;
                    if (!isLast || plan.drainAfterLastHttp()) {
                        if (config.controlUrl() != null && !(i + 1 < plan.actions().size()
                                && plan.actions().get(i + 1) instanceof AsyncDecisionAction)) {
                            drainChannels(null);
                        }
                    }
                }
                case AsyncDecisionAction asyncAct -> {
                    if (config.stubServer() != null && asyncAct.witness() != null) {
                        config.stubServer().applyStubs(asyncAct.witness().stubs());
                    }
                    drainChannels(null);
                    currentState = asyncAct.toState();
                    expectedVersion++;
                }
                case TimerTransitionAction timerAct -> {
                    // Notice: intermediate reminder timers with commit:none may fire before timerAct without bumping version;
                    // compute version bumps accurately from all timers <= timerAct.advanceBy()
                    for (TimerTriggerSpec t : contract.extension().triggers().timers()) {
                        if (t.after() != null
                                && slice.name().equals(t.target().flow().slice())
                                && t.inStates().contains(currentState)
                                && t.after().compareTo(timerAct.advanceBy()) <= 0) {
                            FlowDefinitionSpec tf = slice.flows().get(t.target().flow().flow());
                            if (tf != null && tf.effectiveOutcome().commit() != CommitMode.NONE) {
                                expectedVersion++;
                            }
                        }
                    }
                    advanceClock(timerAct.advanceBy());
                    drainChannels(null);
                    currentState = timerAct.toState();
                }
            }
        }
        return new ReachedInstance(id, etag, currentState, expectedVersion, lastBody);
    }

    // =========================================================================
    // HTTP, Control-Port & Assertion Helpers
    // =========================================================================

    private void resetEnvironment() throws Exception {
        if (config.stubServer() != null) {
            config.stubServer().reset();
        }
        if (config.controlUrl() != null) {
            sendControlPost("/__portloom/reset", objectMapper.createObjectNode());
        }
    }

    private void advanceClock(Duration duration) throws Exception {
        if (config.controlUrl() == null) {
            throw new IllegalStateException("Clock advance requires --control-url");
        }
        ObjectNode req = objectMapper.createObjectNode();
        req.put("duration", duration.toString());
        sendControlPost("/__portloom/clock/advance", req);
    }

    private JsonNode injectChannelMessage(String channel, String eventType, String eventId, JsonNode payload)
            throws Exception {
        if (config.controlUrl() == null) {
            throw new IllegalStateException("Channel injection requires --control-url");
        }
        ObjectNode req = objectMapper.createObjectNode();
        req.put("channel", channel);
        req.put("eventType", eventType);
        if (eventId != null) {
            req.put("eventId", eventId);
        }
        req.set("payload", payload == null ? objectMapper.createObjectNode() : payload);
        return sendControlPost("/__portloom/channels/inject", req);
    }

    private DrainedChannels drainChannels(String channelOrNull) throws Exception {
        if (config.controlUrl() == null) {
            return DrainedChannels.empty();
        }
        ObjectNode req = objectMapper.createObjectNode();
        if (channelOrNull != null && !channelOrNull.isBlank()) {
            req.put("channel", channelOrNull);
        }
        JsonNode res = sendControlPost("/__portloom/channels/drain", req);
        List<JsonNode> msgs = new ArrayList<>();
        res.path("messages").forEach(msgs::add);
        List<JsonNode> dlqs = new ArrayList<>();
        res.path("deadLetters").forEach(dlqs::add);
        return new DrainedChannels(msgs, dlqs);
    }

    private JsonNode sendControlPost(String path, JsonNode body) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(config.controlUrl() + path))
                .timeout(Duration.ofSeconds(10))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(body), StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() != 200) {
            throw new IllegalStateException("Control-Port " + path + " returned HTTP " + res.statusCode() + ": " + res.body());
        }
        return objectMapper.readTree(res.body());
    }

    private WireResponse callRoute(
            PathOperationSpec route,
            String keyOrNull,
            JsonNode bodyOrNull,
            ActorSpec actor,
            String ifMatchOrNull) throws Exception {
        String path = substituteKey(route, keyOrNull);
        Map<String, String> headers = new LinkedHashMap<>();
        if (actor != null && actor.headers() != null) {
            headers.putAll(actor.headers());
        }
        if (ifMatchOrNull != null && !ifMatchOrNull.isBlank()) {
            headers.put("If-Match", ifMatchOrNull);
        }
        JsonNode effectiveBody = bodyOrNull;
        if (effectiveBody == null && "POST".equalsIgnoreCase(route.method()) && route.requestSchemaRef() != null) {
            effectiveBody = objectMapper.createObjectNode();
        }
        return sendHttp(route.method(), path, effectiveBody, tokenFor(actor), headers);
    }

    private WireResponse sendHttp(
            String method,
            String pathAndQuery,
            JsonNode bodyOrNull,
            String bearerTokenOrNull,
            Map<String, String> extraHeaders) throws IOException, InterruptedException {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(config.baseUrl() + pathAndQuery))
                .timeout(Duration.ofSeconds(10))
                .header("Accept", "application/json, application/problem+json");
        if (bearerTokenOrNull != null && !bearerTokenOrNull.isBlank()) {
            builder.header("Authorization", "Bearer " + bearerTokenOrNull);
        }
        if (extraHeaders != null) {
            extraHeaders.forEach(builder::header);
        }
        String upper = method.toUpperCase(Locale.ROOT);
        if (bodyOrNull != null && !("GET".equals(upper) || "DELETE".equals(upper))) {
            builder.header("Content-Type", "application/json");
            builder.method(upper, HttpRequest.BodyPublishers.ofString(
                    objectMapper.writeValueAsString(bodyOrNull), StandardCharsets.UTF_8));
        } else {
            builder.method(upper, HttpRequest.BodyPublishers.noBody());
        }

        HttpResponse<String> res = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        String contentType = res.headers().firstValue("Content-Type").orElse("");
        String etag = res.headers().firstValue("ETag").orElse(null);
        JsonNode json = null;
        if (res.body() != null && !res.body().isBlank() && res.body().stripLeading().startsWith("{")) {
            try {
                json = objectMapper.readTree(res.body());
            } catch (IOException ignored) {
                json = null;
            }
        }
        return new WireResponse(res.statusCode(), contentType, etag, res.body(), json);
    }

    private void verifyAllowedFlowsOnWire(SliceSpec slice, String currentState, JsonNode wireJson) {
        Set<String> expectedOpIds = new LinkedHashSet<>();
        for (FlowDefinitionSpec flow : slice.flows().values()) {
            if (flow.hasStateIn() && flow.when().stateIn().contains(currentState)) {
                PathOperationSpec route = routesByFlow.get(slice.name() + "." + flow.name());
                if (route != null && route.operationId() != null) {
                    expectedOpIds.add(route.operationId());
                }
            }
        }
        Set<String> actualOpIds = new LinkedHashSet<>();
        JsonNode arr = wireJson.get("_allowedFlows");
        if (arr == null || !arr.isArray()) {
            throw new AssertionError("Expected '_allowedFlows' array on response in state " + currentState);
        }
        arr.forEach(n -> actualOpIds.add(n.asText()));
        if (!expectedOpIds.equals(actualOpIds)) {
            throw new AssertionError("_allowedFlows mismatch in state '" + currentState
                    + "': expected=" + expectedOpIds + ", actual=" + actualOpIds);
        }
    }

    private static void assertStatus(String label, List<Integer> allowedStatuses, WireResponse res) {
        if (!allowedStatuses.contains(res.status())) {
            throw new AssertionError(label + " returned HTTP " + res.status()
                    + " (expected " + allowedStatuses + "): " + res.rawBody());
        }
    }

    private static void assertProblemDetail(WireResponse res, List<Integer> allowedStatuses, String expectedCode) {
        assertProblemDetailForRoute("ProblemDetail response", res, allowedStatuses, expectedCode);
    }

    private static void assertProblemDetailForRoute(
            String label,
            WireResponse res,
            List<Integer> allowedStatuses,
            String expectedCode) {
        assertStatus(label, allowedStatuses, res);
        if (!res.contentType().toLowerCase(Locale.ROOT).contains("application/problem+json")) {
            throw new AssertionError(label + ": expected Content-Type application/problem+json, got '"
                    + res.contentType() + "'");
        }
        if (res.json() == null || !res.json().has("title") || !res.json().has("status")) {
            throw new AssertionError(label + ": invalid RFC 9457 ProblemDetail payload: " + res.rawBody());
        }
        if (expectedCode != null && !expectedCode.isBlank()) {
            String actualCode = res.json().path("errorCode").asText("");
            String actualType = res.json().path("type").asText("");
            String normalizedSlug = expectedCode.toLowerCase(Locale.ROOT).replace('_', '-');
            if (!expectedCode.equalsIgnoreCase(actualCode)
                    && !actualType.toLowerCase(Locale.ROOT).endsWith(expectedCode.toLowerCase(Locale.ROOT))
                    && !actualType.toLowerCase(Locale.ROOT).endsWith(normalizedSlug)) {
                throw new AssertionError(label + ": expected ProblemDetail code '" + expectedCode
                        + "', got errorCode='" + actualCode + "', type='" + actualType + "'");
            }
        }
    }

    private static void assertEventPresent(List<JsonNode> messages, String channel, String eventType) {
        for (JsonNode msg : messages) {
            if (channel.equals(msg.path("channel").asText()) && eventType.equals(msg.path("eventType").asText())) {
                JsonNode env = msg.path("envelope");
                if (env.isObject() && !env.isEmpty() && !"1.0".equals(env.path("specversion").asText())) {
                    throw new AssertionError("Invalid CloudEvents 1.0 envelope on " + channel + "/" + eventType);
                }
                return;
            }
        }
        throw new AssertionError("Expected emitted event '" + eventType + "' on channel '" + channel
                + "', drained: " + messages);
    }

    private String findCreationFlow(SliceSpec slice) {
        for (FlowDefinitionSpec flow : slice.flows().values()) {
            String canonical = slice.name() + "." + flow.name();
            if (routesByFlow.containsKey(canonical)
                    && (flow.isCreationFlow(slice.state()) || flow.effectiveOutcome().commit() == CommitMode.INSERT)) {
                return canonical;
            }
        }
        return null;
    }

    private PathOperationSpec findFirstAllowedHttpTransition(SliceSpec slice, String fromState) {
        for (FlowDefinitionSpec flow : slice.flows().values()) {
            if (fromState != null && flow.hasStateIn() && flow.when().stateIn().contains(fromState)) {
                PathOperationSpec op = routesByFlow.get(slice.name() + "." + flow.name());
                if (op != null) {
                    return op;
                }
            }
        }
        return null;
    }

    private JsonNode resolveValidCreationInput(SliceSpec slice, String createFlowCanonical) {
        FlowWitnessSpec fw = manifest.witnesses().flows().get(createFlowCanonical);
        if (fw != null && fw.input() != null) {
            return fw.input();
        }
        FlowDefinitionSpec flow = slice.flows().get(createFlowCanonical.substring(slice.name().length() + 1));
        if (flow != null) {
            for (String g : flow.guards()) {
                GuardWitnessSpec gw = manifest.witnesses().guards().get(g);
                if (gw != null && gw.pass().input() != null) {
                    return gw.pass().input();
                }
            }
        }
        return manifest.fixtures().values().stream().findFirst().orElse(null);
    }

    private ActorSpec resolveDefaultActor() {
        String name = manifest.witnesses().defaultActor();
        if (name != null && manifest.actors().containsKey(name)) {
            return manifest.actors().get(name);
        }
        return manifest.actors().values().stream().findFirst().orElse(null);
    }

    private ActorSpec resolveActor(String actorNameOrNull) {
        if (actorNameOrNull != null && manifest.actors().containsKey(actorNameOrNull)) {
            return manifest.actors().get(actorNameOrNull);
        }
        return resolveDefaultActor();
    }

    private String tokenFor(ActorSpec actor) {
        if (actor == null || config.jwtIssuer() == null) {
            return null;
        }
        return config.jwtIssuer().signForActor(actor);
    }

    private List<SecuredRawOperation> extractAllSecuredOperations() {
        List<SecuredRawOperation> result = new ArrayList<>();
        Set<String> httpMethods = Set.of("get", "post", "put", "patch", "delete");
        JsonNode pathsNode = contract.rawTree().path("paths");
        if (!pathsNode.isObject()) {
            return result;
        }
        pathsNode.fields().forEachRemaining(pathEntry -> {
            String pathTemplate = pathEntry.getKey();
            JsonNode pathItem = pathEntry.getValue();
            if (!pathItem.isObject()) {
                return;
            }
            pathItem.fields().forEachRemaining(methodEntry -> {
                String lowerMethod = methodEntry.getKey().toLowerCase(Locale.ROOT);
                JsonNode opNode = methodEntry.getValue();
                if (!httpMethods.contains(lowerMethod) || !opNode.isObject()) {
                    return;
                }
                JsonNode sec = opNode.has("security") ? opNode.get("security") : contract.rawTree().get("security");
                if (sec == null || !sec.isArray() || sec.isEmpty()) {
                    return;
                }
                List<String> scopes = new ArrayList<>();
                sec.forEach(req -> {
                    if (req.isObject()) {
                        req.fields().forEachRemaining(e -> {
                            if (e.getValue().isArray()) {
                                e.getValue().forEach(s -> scopes.add(s.asText()));
                            }
                        });
                    }
                });
                if (!scopes.isEmpty()) {
                    String opId = opNode.hasNonNull("operationId")
                            ? opNode.get("operationId").asText()
                            : (lowerMethod.toUpperCase(Locale.ROOT) + " " + pathTemplate);
                    result.add(new SecuredRawOperation(
                            lowerMethod.toUpperCase(Locale.ROOT),
                            pathTemplate,
                            opId,
                            List.copyOf(scopes)));
                }
            });
        });
        return result;
    }

    private static boolean hasOptimisticLock(SliceSpec slice) {
        return (slice.binding() instanceof RelationalBindingSpec rel) && rel.optimisticLockEnabled();
    }

    private static Integer countInputLines(JsonNode input) {
        if (input != null && input.isObject() && input.has("lines") && input.get("lines").isArray()) {
            return input.get("lines").size();
        }
        return null;
    }

    private static String substituteKey(PathOperationSpec route, String keyOrNull) {
        if (keyOrNull == null) {
            return route.path();
        }
        String keyParam = route.binding() != null ? route.binding().keyParam() : "id";
        return route.path().replace("{" + keyParam + "}", URLEncoder.encode(keyOrNull, StandardCharsets.UTF_8));
    }

    private static String resolveVarString(String raw, Map<String, String> vars) {
        if (raw == null) {
            return null;
        }
        if (raw.startsWith("$")) {
            String val = vars.get(raw.substring(1));
            if (val != null) {
                return val;
            }
        }
        return raw;
    }

    private JsonNode substituteJsonVars(JsonNode node, Map<String, String> vars) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (node.isTextual()) {
            String text = node.asText();
            if (text.startsWith("$") && vars.containsKey(text.substring(1))) {
                return objectMapper.getNodeFactory().textNode(vars.get(text.substring(1)));
            }
            return node;
        }
        if (node.isObject()) {
            ObjectNode copy = objectMapper.createObjectNode();
            node.fields().forEachRemaining(e -> copy.set(e.getKey(), substituteJsonVars(e.getValue(), vars)));
            return copy;
        }
        if (node.isArray()) {
            var arr = objectMapper.createArrayNode();
            node.forEach(item -> arr.add(substituteJsonVars(item, vars)));
            return arr;
        }
        return node;
    }
}
