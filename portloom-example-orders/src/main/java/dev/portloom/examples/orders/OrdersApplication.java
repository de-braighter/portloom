package dev.portloom.examples.orders;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.examples.orders.dto.ActorDto;
import dev.portloom.examples.orders.dto.AuthSessionDto;
import dev.portloom.examples.orders.dto.LoginRequestDto;
import dev.portloom.examples.orders.dto.LoginResponseDto;
import dev.portloom.examples.orders.dto.OrderLineDto;
import dev.portloom.examples.orders.dto.SupportQuestionDto;
import dev.portloom.examples.orders.dto.SupportTicketDto;
import dev.portloom.examples.orders.dto.SystemStatusDto;
import dev.portloom.examples.orders.dto.VerifyMfaRequestDto;
import dev.portloom.examples.orders.model.Customer;
import dev.portloom.examples.orders.model.Order;
import dev.portloom.examples.orders.types.CreditDecision;
import dev.portloom.examples.orders.types.Money;
import dev.portloom.runtime.registry.RouteRegistry;
import dev.portloom.runtime.spi.HttpBindingInvoker;
import dev.portloom.runtime.spi.PersistencePort;
import dev.portloom.spring.PortloomProblemDetailsHandler;
import dev.portloom.spring.PortloomProperties;
import dev.portloom.spring.PortloomWireSecurityAndSchemaSupport;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Condition;
import org.springframework.context.annotation.ConditionContext;
import org.springframework.context.annotation.Conditional;
import org.springframework.core.env.Environment;
import org.springframework.core.type.AnnotatedTypeMetadata;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.math.BigDecimal;
import java.net.URI;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;

/**
 * Runnable Spring Boot 3 application for {@code portloom-example-orders} aligned 1:1 with
 * {@code ui/examples/orders-ui}. Keeps all domain business logic exclusively inside the three
 * pure framework-free delta hook classes ({@link MoneyWireConverter}, {@link OrderApprovalDecider},
 * {@link OrderNotEmptyGuard}).
 */
@SpringBootApplication
public class OrdersApplication {

    public static final UUID CUST_ACME = UUID.fromString("11111111-1111-4111-8111-111111111101");
    public static final UUID CUST_NORDIC = UUID.fromString("11111111-1111-4111-8111-111111111102");
    public static final UUID CUST_HELVETIA = UUID.fromString("11111111-1111-4111-8111-111111111103");

    public static final UUID ORDER_DRAFT = UUID.fromString("22222222-2222-4222-8222-222222222201");
    public static final UUID ORDER_SUBMITTED = UUID.fromString("22222222-2222-4222-8222-222222222202");
    public static final UUID ORDER_REVIEW = UUID.fromString("22222222-2222-4222-8222-222222222203");
    public static final UUID ORDER_APPROVED = UUID.fromString("22222222-2222-4222-8222-222222222204");

    public static final UUID PROD_VALVE = UUID.fromString("33333333-3333-4333-8333-333333333301");
    public static final UUID PROD_SENSOR = UUID.fromString("33333333-3333-4333-8333-333333333302");
    public static final UUID PROD_PUMP = UUID.fromString("33333333-3333-4333-8333-333333333303");

    public static final UUID DEMO_TENANT = UUID.fromString("88888888-8888-4888-8888-888888888801");

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    WebMvcConfigurer portloomDemoCorsConfigurer() {
        return new WebMvcConfigurer() {
            @Override
            public void addCorsMappings(CorsRegistry registry) {
                registry.addMapping("/**")
                        .allowedOrigins("http://localhost:4200")
                        .allowedMethods("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")
                        .allowedHeaders("*")
                        .exposedHeaders("ETag");
            }
        };
    }

    @Bean
    @ConditionalOnMissingBean
    @Conditional(DemoHttpBindingCondition.class)
    HttpBindingInvoker demoHttpBindingInvoker() {
        Map<UUID, Customer> customers = new LinkedHashMap<>();
        customers.put(CUST_ACME, new Customer(CUST_ACME, "CUST-1001", "Acme Industrial GmbH", false, new BigDecimal("5000.00")));
        customers.put(CUST_NORDIC, new Customer(CUST_NORDIC, "CUST-1002", "Nordic Robotics AB", false, new BigDecimal("12500.00")));
        customers.put(CUST_HELVETIA, new Customer(CUST_HELVETIA, "CUST-1003", "Helvetia Precision AG", true, new BigDecimal("0.00")));

        return (sliceName, flowName, binding, op, keyOrNull, requestPayload, idempotencyKey, expectedType, ctx) -> {
            if ("customer".equals(sliceName) && "read".equals(flowName) && keyOrNull != null) {
                UUID id = keyOrNull instanceof UUID u ? u : UUID.fromString(keyOrNull.toString());
                return Optional.ofNullable(customers.get(id));
            }
            if ("customer".equals(sliceName) && "search".equals(flowName)) {
                SearchRequest req = requestPayload instanceof SearchRequest sr ? sr : null;
                List<Customer> matched = filterCustomers(new ArrayList<>(customers.values()), req);
                int page = req == null ? 0 : req.pagination().page();
                int size = req == null ? 20 : req.pagination().size();
                int from = Math.min(page * size, matched.size());
                int to = Math.min(from + size, matched.size());
                return Optional.of(new SearchResponse<>(matched.subList(from, to), page, size, matched.size()));
            }
            if ("scoring".equals(sliceName) && "creditCheck".equals(flowName)) {
                return Optional.of(new CreditDecision(true));
            }
            return Optional.empty();
        };
    }

    @Bean
    @ConditionalOnProperty(prefix = "portloom.test-control", name = "enabled", havingValue = "false", matchIfMissing = true)
    ApplicationRunner seedDemoOrders(RouteRegistry registry) {
        return args -> {
            if (!registry.hasPersistence("order")) {
                return;
            }
            PersistencePort orderStore = registry.persistence("order");
            if (orderStore.readVersioned(ORDER_DRAFT).isPresent()) {
                return;
            }
            orderStore.insert(new Order(
                    ORDER_DRAFT, CUST_ACME, Order.Status.DRAFT,
                    List.of(new OrderLineDto(1, PROD_VALVE, 4), new OrderLineDto(2, PROD_SENSOR, 2)),
                    DEMO_TENANT, new Money(new BigDecimal("1490.00"), "EUR")));
            orderStore.insert(new Order(
                    ORDER_SUBMITTED, CUST_NORDIC, Order.Status.SUBMITTED,
                    List.of(new OrderLineDto(1, PROD_PUMP, 1)),
                    DEMO_TENANT, new Money(new BigDecimal("6400.00"), "EUR")));
            orderStore.insert(new Order(
                    ORDER_REVIEW, CUST_HELVETIA, Order.Status.UNDER_REVIEW,
                    List.of(new OrderLineDto(1, PROD_PUMP, 3)),
                    DEMO_TENANT, new Money(new BigDecimal("18200.00"), "CHF")));
            orderStore.insert(new Order(
                    ORDER_APPROVED, CUST_ACME, Order.Status.APPROVED,
                    List.of(new OrderLineDto(1, PROD_SENSOR, 5)),
                    DEMO_TENANT, new Money(new BigDecimal("820.50"), "EUR")));
        };
    }

    private static List<Customer> filterCustomers(List<Customer> rows, SearchRequest req) {
        List<Customer> filtered = rows;
        if (req != null && req.filter() != null) {
            filtered = rows.stream().filter(c -> matchesCustomerFilter(c, req.filter())).toList();
        }
        return filtered.stream()
                .sorted(Comparator.comparing(Customer::customerNumber))
                .toList();
    }

    private static boolean matchesCustomerFilter(Customer c, FilterExpression expr) {
        return switch (expr) {
            case FilterExpression.Empty ignored -> true;
            case FilterExpression.And and -> and.expressions().stream().allMatch(e -> matchesCustomerFilter(c, e));
            case FilterExpression.Or or -> or.expressions().stream().anyMatch(e -> matchesCustomerFilter(c, e));
            case FilterExpression.Not not -> !matchesCustomerFilter(c, not.expression());
            case FilterExpression.Comparison cmp -> switch (cmp.field()) {
                case "name" -> c.name().toLowerCase(Locale.ROOT)
                        .contains(String.valueOf(cmp.value()).toLowerCase(Locale.ROOT));
                case "blocked" -> c.blocked() == Boolean.parseBoolean(String.valueOf(cmp.value()));
                case "customerNumber" -> c.customerNumber().equals(String.valueOf(cmp.value()));
                default -> true;
            };
        };
    }

    static final class DemoHttpBindingCondition implements Condition {
        @Override
        public boolean matches(ConditionContext context, AnnotatedTypeMetadata metadata) {
            Environment env = context.getEnvironment();
            if (Boolean.parseBoolean(env.getProperty("portloom.test-control.enabled", "false"))) {
                return false;
            }
            String customerUrl = firstNonBlank(
                    env.getProperty("portloom.upstreams.customerService.base-url"),
                    env.getProperty("portloom.upstreams.customer-service.base-url"));
            String scoringUrl = firstNonBlank(
                    env.getProperty("portloom.upstreams.scoringPartner.base-url"),
                    env.getProperty("portloom.upstreams.scoring-partner.base-url"));
            return customerUrl == null && scoringUrl == null;
        }

        private static String firstNonBlank(String a, String b) {
            if (a != null && !a.isBlank()) {
                return a;
            }
            if (b != null && !b.isBlank()) {
                return b;
            }
            return null;
        }
    }

    @RestController
    static class DemoAuthAndStatusController {

        private final PortloomProperties properties;
        private final boolean demoAuthEnabled;
        private volatile String pendingMfaEmail;

        DemoAuthAndStatusController(
                PortloomProperties properties,
                @Value("${portloom.demo-auth.enabled:false}") boolean demoAuthEnabled) {
            this.properties = properties;
            this.demoAuthEnabled = demoAuthEnabled;
        }

        @GetMapping("/api/public/system-status")
        SystemStatusDto systemStatus() {
            return new SystemStatusDto(false, "Connected to Portloom Spring Boot 3 backend on port 8080.");
        }

        @PostMapping("/api/auth/login")
        ResponseEntity<?> login(@RequestBody(required = false) LoginRequestDto request) {
            if (properties.getSecurity().isEnabled() && !demoAuthEnabled) {
                return demoAuthDisabled();
            }
            String email = (request == null || request.email() == null)
                    ? ""
                    : request.email().trim().toLowerCase(Locale.ROOT);
            if (email.isEmpty() || request == null || request.password() == null || request.password().length() < 4) {
                ProblemDetail pd = ProblemDetail.forStatusAndDetail(
                        HttpStatus.UNAUTHORIZED, "Please check your email and password.");
                pd.setTitle("Invalid Credentials");
                pd.setType(URI.create("https://portloom.dev/problems/invalid-credentials"));
                pd.setProperty("errorCode", "INVALID_CREDENTIALS");
                return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                        .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                        .body(pd);
            }
            if ("mfa@portloom.dev".equals(email)) {
                pendingMfaEmail = email;
                return ResponseEntity.ok(new LoginResponseDto(
                        LoginResponseDto.Step.MFA_REQUIRED, null, "challenge-demo-001", null));
            }
            ActorDto actor = new ActorDto(
                    UUID.fromString("99999999-9999-4999-8999-999999999901"),
                    DEMO_TENANT,
                    email,
                    "Alex Mercer",
                    List.of("MANAGER"),
                    List.of("orders:read", "orders:write", "orders:approve", "customers:read"));
            return ResponseEntity.ok(new LoginResponseDto(
                    LoginResponseDto.Step.AUTHENTICATED, "demo-jwt-direct", null, actor));
        }

        @PostMapping("/api/auth/mfa/verify")
        ResponseEntity<?> verifyMfa(@RequestBody(required = false) VerifyMfaRequestDto request) {
            if (properties.getSecurity().isEnabled() && !demoAuthEnabled) {
                return demoAuthDisabled();
            }
            if (request == null || !"123456".equals(request.code())) {
                DomainValidationException ex = DomainValidationException.of(
                        "auth", "code", "Verification code must be 123456 in demo mode.");
                ProblemDetail pd = PortloomProblemDetailsHandler.toProblemDetail(ex);
                return ResponseEntity.status(pd.getStatus())
                        .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                        .body(pd);
            }
            ActorDto actor = new ActorDto(
                    UUID.fromString("99999999-9999-4999-8999-999999999902"),
                    DEMO_TENANT,
                    pendingMfaEmail == null ? "mfa@portloom.dev" : pendingMfaEmail,
                    "Jordan Vance (MFA)",
                    List.of("MANAGER"),
                    List.of("orders:read", "orders:write", "orders:approve", "customers:read"));
            return ResponseEntity.ok(new AuthSessionDto("demo-jwt-mfa", actor));
        }

        @PostMapping("/api/public/support-questions")
        ResponseEntity<SupportTicketDto> submitSupportQuestion(@RequestBody SupportQuestionDto request) {
            String suffix = UUID.randomUUID().toString().substring(0, 4).toUpperCase(Locale.ROOT);
            return ResponseEntity.status(HttpStatus.CREATED)
                    .body(new SupportTicketDto("SUP-" + suffix, Instant.now()));
        }

        private static ResponseEntity<ProblemDetail> demoAuthDisabled() {
            ProblemDetail pd = ProblemDetail.forStatusAndDetail(
                    HttpStatus.NOT_FOUND, "Demo authentication endpoints are disabled when security is enabled.");
            pd.setTitle("Not Found");
            pd.setType(URI.create("https://portloom.dev/problems/demo-auth-disabled"));
            pd.setProperty("errorCode", "DEMO_AUTH_DISABLED");
            return ResponseEntity.status(HttpStatus.NOT_FOUND)
                    .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                    .body(pd);
        }
    }

    @RestController
    static class DemoComposerController {

        private final PortloomWireSecurityAndSchemaSupport wireSecurity;
        private final Map<String, Map<String, Object>> changeSets = new LinkedHashMap<>();
        private final Map<String, Long> versions = new LinkedHashMap<>();

        DemoComposerController(PortloomWireSecurityAndSchemaSupport wireSecurity) {
            this.wireSecurity = wireSecurity;
            seed();
        }

        private synchronized void seed() {
            putSeed("panel-chips", createPanelChips());
            putSeed("lead-statement", createLeadStatement());
            putSeed("jacquard-base", createJacquardBase());
            putSeed("chip-shadow", createChipShadow());
        }

        private void putSeed(String id, Map<String, Object> record) {
            changeSets.put(id, record);
            versions.put(id, 1L);
        }

        @PostMapping("/api/composer/change-sets/search")
        synchronized ResponseEntity<?> search(
                @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
                @RequestBody(required = false) Map<String, Object> body) {
            return guarded(authorization, "searchChangeSets", "orders:read", () -> {
                List<Map<String, Object>> items = changeSets.values().stream()
                        .map(this::decorate)
                        .toList();
                Map<String, Object> page = new LinkedHashMap<>();
                page.put("items", items);
                page.put("page", 0);
                page.put("size", 20);
                page.put("totalElements", items.size());
                page.put("totalPages", 1);
                page.put("hasNext", false);
                return ResponseEntity.ok(page);
            });
        }

        @GetMapping("/api/composer/change-sets/{id}")
        synchronized ResponseEntity<?> get(
                @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
                @PathVariable("id") String id) {
            return guarded(authorization, "getChangeSet", "orders:read", () -> {
                Map<String, Object> cs = changeSets.get(id);
                if (cs == null) {
                    return notFound(id);
                }
                return okWithEtag(id, decorate(cs));
            });
        }

        @PostMapping("/api/composer/change-sets/{id}/resolve-conflict")
        synchronized ResponseEntity<?> resolveConflict(
                @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
                @PathVariable("id") String id,
                @RequestBody(required = false) Map<String, Object> body) {
            return guarded(authorization, "resolveChangeSetConflict", "orders:write", () -> {
                Map<String, Object> cs = changeSets.get(id);
                if (cs == null) {
                    return notFound(id);
                }
                Map<String, Object> payload = body == null ? Map.of() : body;
                String nodeId = String.valueOf(payload.getOrDefault("nodeId", ""));
                String resolution = String.valueOf(payload.getOrDefault("resolution", "MERGE_IN_TEST"));
                @SuppressWarnings("unchecked")
                List<Map<String, Object>> nodes = (List<Map<String, Object>>) cs.get("nodes");
                boolean anyUnresolved = false;
                for (Map<String, Object> node : nodes) {
                    if (nodeId.equals(node.get("nodeId"))) {
                        node.put("resolution", resolution);
                        node.put("productionStatus", "resolved (" + resolution.toLowerCase(Locale.ROOT).replace('_', ' ') + ")");
                    }
                    boolean conflicted = Boolean.TRUE.equals(node.get("conflicted"));
                    String res = String.valueOf(node.getOrDefault("resolution", "UNRESOLVED"));
                    if (conflicted && "UNRESOLVED".equals(res)) {
                        anyUnresolved = true;
                    }
                }
                cs.put("status", anyUnresolved ? "CONFLICT" : "OPEN");
                versions.compute(id, (k, v) -> (v == null ? 1L : v + 1L));
                return okWithEtag(id, decorate(cs));
            });
        }

        @PostMapping("/api/composer/change-sets/{id}/judge")
        synchronized ResponseEntity<?> judge(
                @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
                @PathVariable("id") String id) {
            return guarded(authorization, "judgeChangeSet", "orders:write", () -> {
                Map<String, Object> cs = changeSets.get(id);
                if (cs == null) {
                    return notFound(id);
                }
                if (hasUnresolvedConflict(cs)) {
                    ProblemDetail pd = ProblemDetail.forStatusAndDetail(
                            HttpStatus.BAD_REQUEST, "Resolve all 3-way node conflicts before judging the gate.");
                    pd.setTitle("Domain Validation Failed");
                    pd.setType(URI.create("https://portloom.dev/problems/domain-validation-failed"));
                    pd.setProperty("errorCode", "DOMAIN_VALIDATION_FAILED");
                    return ResponseEntity.badRequest().contentType(MediaType.APPLICATION_PROBLEM_JSON).body(pd);
                }
                @SuppressWarnings("unchecked")
                List<Map<String, Object>> checks = (List<Map<String, Object>>) cs.get("gateChecks");
                for (Map<String, Object> c : checks) {
                    if ("dry-run".equals(c.get("id"))) {
                        c.put("verdict", "PASS");
                        c.put("detail", "clean merge against production verified");
                    }
                }
                cs.put("status", "READY");
                versions.compute(id, (k, v) -> (v == null ? 1L : v + 1L));
                return okWithEtag(id, decorate(cs));
            });
        }

        @PostMapping("/api/composer/change-sets/{id}/promote")
        synchronized ResponseEntity<?> promote(
                @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
                @PathVariable("id") String id) {
            return guarded(authorization, "promoteChangeSet", "orders:approve", () -> {
                Map<String, Object> cs = changeSets.get(id);
                if (cs == null) {
                    return notFound(id);
                }
                if (!"READY".equals(cs.get("status"))) {
                    ProblemDetail pd = ProblemDetail.forStatusAndDetail(
                            HttpStatus.CONFLICT, "Promote waits for a green gate");
                    pd.setTitle("Invalid State Transition");
                    pd.setType(URI.create("https://portloom.dev/problems/invalid-state-transition"));
                    pd.setProperty("errorCode", "INVALID_STATE_TRANSITION");
                    return ResponseEntity.status(HttpStatus.CONFLICT).contentType(MediaType.APPLICATION_PROBLEM_JSON).body(pd);
                }
                int nextProd = ((Number) cs.get("productiveRevision")).intValue() + 1;
                @SuppressWarnings("unchecked")
                List<Map<String, Object>> nodes = (List<Map<String, Object>>) cs.get("nodes");
                cs.put("productiveRevision", nextProd);
                cs.put("productiveTarget", "concept-map@" + nextProd);
                cs.put("metaLine", nodes.size() + " nodes · into " + nextProd);
                cs.put("status", "PROMOTED");
                versions.compute(id, (k, v) -> (v == null ? 1L : v + 1L));
                return okWithEtag(id, decorate(cs));
            });
        }

        @PostMapping("/api/composer/change-sets/{id}/revert")
        synchronized ResponseEntity<?> revert(
                @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
                @PathVariable("id") String id) {
            return guarded(authorization, "revertChangeSet", "orders:write", () -> {
                Map<String, Object> cs = changeSets.get(id);
                if (cs == null) {
                    return notFound(id);
                }
                cs.put("status", "DROPPED");
                versions.compute(id, (k, v) -> (v == null ? 1L : v + 1L));
                return okWithEtag(id, decorate(cs));
            });
        }

        @PostMapping("/api/composer/pull-productive")
        synchronized ResponseEntity<?> pullProductive(
                @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization) {
            return guarded(authorization, "pullFromProductive", "orders:write", () -> {
                long synced = changeSets.values().stream()
                        .filter(cs -> "OPEN".equals(cs.get("status")) || "CONFLICT".equals(cs.get("status")))
                        .count();
                return ResponseEntity.ok(Map.of("productiveRevision", 134, "syncedCount", synced));
            });
        }

        private ResponseEntity<?> guarded(
                String authorization,
                String operationId,
                String requiredScope,
                Supplier<ResponseEntity<?>> action) {
            try {
                wireSecurity.authenticateAndAuthorizeHeader(authorization, operationId, List.of(requiredScope));
                return action.get();
            } catch (Throwable ex) {
                ProblemDetail pd = PortloomProblemDetailsHandler.toProblemDetail(ex);
                return ResponseEntity.status(pd.getStatus())
                        .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                        .body(pd);
            }
        }

        private Map<String, Object> decorate(Map<String, Object> raw) {
            Map<String, Object> copy = new LinkedHashMap<>(raw);
            String status = String.valueOf(raw.get("status"));
            List<String> allowed = new ArrayList<>();
            Map<String, String> blocked = new LinkedHashMap<>();

            if (!"PROMOTED".equals(status) && !"DROPPED".equals(status)) {
                if (hasUnresolvedConflict(raw)) {
                    blocked.put("judgeChangeSet", "Resolve all 3-way node conflicts before judging the gate.");
                } else {
                    allowed.add("judgeChangeSet");
                }
                if ("READY".equals(status)) {
                    allowed.add("promoteChangeSet");
                } else {
                    blocked.put("promoteChangeSet", "Promote waits for a green gate");
                }
                allowed.add("revertChangeSet");
            }
            copy.put("_allowedFlows", allowed);
            copy.put("_blockedFlows", blocked);
            return copy;
        }

        private static boolean hasUnresolvedConflict(Map<String, Object> cs) {
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> nodes = (List<Map<String, Object>>) cs.getOrDefault("nodes", List.of());
            for (Map<String, Object> n : nodes) {
                if (Boolean.TRUE.equals(n.get("conflicted"))
                        && "UNRESOLVED".equals(String.valueOf(n.getOrDefault("resolution", "UNRESOLVED")))) {
                    return true;
                }
            }
            return false;
        }

        private ResponseEntity<?> okWithEtag(String id, Map<String, Object> body) {
            long v = versions.getOrDefault(id, 1L);
            return ResponseEntity.ok().eTag("\"" + v + "\"").body(body);
        }

        private static ResponseEntity<?> notFound(String id) {
            ProblemDetail pd = ProblemDetail.forStatusAndDetail(HttpStatus.NOT_FOUND, "Change set '" + id + "' not found.");
            pd.setTitle("Not Found");
            pd.setType(URI.create("https://portloom.dev/problems/resource-not-found"));
            pd.setProperty("errorCode", "RESOURCE_NOT_FOUND");
            return ResponseEntity.status(HttpStatus.NOT_FOUND).contentType(MediaType.APPLICATION_PROBLEM_JSON).body(pd);
        }

        private static Map<String, Object> createPanelChips() {
            Map<String, Object> cs = new LinkedHashMap<>();
            cs.put("id", "panel-chips");
            cs.put("status", "CONFLICT");
            cs.put("subtitle", "Chips in tone · sdlc:D-212");
            cs.put("metaLine", "3 nodes · fork 128");
            cs.put("reason", "Reason sdlc:D-212 \"Chips show their tone\"");
            cs.put("testTarget", "concept-map-test@57");
            cs.put("productiveTarget", "concept-map@134");
            cs.put("forkRevision", 128);
            cs.put("testRevision", 57);
            cs.put("productiveRevision", 134);
            cs.put("writeSummary", "3 nodes, values of test 57");
            cs.put("unchangedNodes", "skin:jacquard, markup:node-fields, app:explore");
            cs.put("promotionKey", "promote.panel-chips.57");

            List<Map<String, Object>> nodes = new ArrayList<>();
            nodes.add(new LinkedHashMap<>(Map.of(
                    "nodeId", "skin:jacquard",
                    "nodeKind", "token role",
                    "removedLine", "--j-ok: step(green,6)",
                    "addedLine", "--j-ok: step(green,5)",
                    "testSummary", "1 token updated",
                    "productionStatus", "equal to fork",
                    "conflicted", false)));
            nodes.add(new LinkedHashMap<>(Map.of(
                    "nodeId", "markup:node-fields",
                    "nodeKind", "component",
                    "addedLine", "class: tone-{item.tone} on chip",
                    "testSummary", "+1 row · 0 removed",
                    "productionStatus", "equal to fork",
                    "conflicted", false)));
            Map<String, Object> n3 = new LinkedHashMap<>();
            n3.put("nodeId", "app:explore");
            n3.put("nodeKind", "page");
            n3.put("addedLine", "uses markup:node-fields for #panel");
            n3.put("testSummary", "slot binding updated");
            n3.put("productionStatus", "changed at 133 by stibos");
            n3.put("conflicted", true);
            n3.put("resolution", "UNRESOLVED");
            n3.put("forkValue", "#panel → node-fields-v5");
            n3.put("testValue", "#panel → node-fields");
            n3.put("productionValue", "#panel → node-fields-v5\n#head → node-head");
            nodes.add(n3);
            cs.put("nodes", nodes);

            List<Map<String, Object>> checks = new ArrayList<>();
            checks.add(new LinkedHashMap<>(Map.of("id", "scenarios", "label", "Scenarios 14 of 14 green", "verdict", "PASS", "detail", "vocabulary explore, context long-titles")));
            checks.add(new LinkedHashMap<>(Map.of("id", "rules", "label", "Rules 0 violations", "verdict", "PASS", "detail", "cascade, contrast 4.8:1, apps 0.10.0")));
            checks.add(new LinkedHashMap<>(Map.of("id", "dry-run", "label", "Dry run on production", "verdict", "REFUSED", "detail", "unchanged app:explore moved at 133")));
            cs.put("gateChecks", checks);
            return cs;
        }

        private static Map<String, Object> createLeadStatement() {
            Map<String, Object> cs = new LinkedHashMap<>();
            cs.put("id", "lead-statement");
            cs.put("status", "OPEN");
            cs.put("subtitle", "Statement as lead · sdlc:I-88");
            cs.put("metaLine", "1 node · fork 131");
            cs.put("reason", "Reason sdlc:I-88 \"Promote lead summary typography\"");
            cs.put("testTarget", "concept-map-test@58");
            cs.put("productiveTarget", "concept-map@134");
            cs.put("forkRevision", 131);
            cs.put("testRevision", 58);
            cs.put("productiveRevision", 134);
            cs.put("writeSummary", "1 node, values of test 58");
            cs.put("unchangedNodes", "markup:lead-statement");
            cs.put("promotionKey", "promote.lead-statement.58");
            cs.put("nodes", new ArrayList<>(List.of(new LinkedHashMap<>(Map.of(
                    "nodeId", "markup:lead-statement",
                    "nodeKind", "component",
                    "addedLine", "font-size: var(--j-lead-lg)",
                    "testSummary", "+1 row · 0 removed",
                    "productionStatus", "equal to fork",
                    "conflicted", false)))));
            cs.put("gateChecks", new ArrayList<>(List.of(
                    new LinkedHashMap<>(Map.of("id", "scenarios", "label", "Scenarios 14 of 14 green", "verdict", "PASS", "detail", "all suites passing")),
                    new LinkedHashMap<>(Map.of("id", "rules", "label", "Rules 0 violations", "verdict", "PASS", "detail", "contrast 5.2:1")),
                    new LinkedHashMap<>(Map.of("id", "dry-run", "label", "Dry run on production", "verdict", "PENDING", "detail", "press Ctrl+J (Judge) to verify")))));
            return cs;
        }

        private static Map<String, Object> createJacquardBase() {
            Map<String, Object> cs = new LinkedHashMap<>();
            cs.put("id", "jacquard-base");
            cs.put("status", "PROMOTED");
            cs.put("subtitle", "One shared skin · sdlc:D-205");
            cs.put("metaLine", "2 nodes · into 127");
            cs.put("reason", "Reason sdlc:D-205 \"Unify jacquard base tokens\"");
            cs.put("testTarget", "concept-map-test@51");
            cs.put("productiveTarget", "concept-map@127");
            cs.put("forkRevision", 125);
            cs.put("testRevision", 51);
            cs.put("productiveRevision", 127);
            cs.put("writeSummary", "2 nodes promoted into 127");
            cs.put("unchangedNodes", "skin:jacquard, skin:tokens");
            cs.put("promotionKey", "promote.jacquard-base.51");
            cs.put("nodes", new ArrayList<>(List.of(new LinkedHashMap<>(Map.of(
                    "nodeId", "skin:jacquard",
                    "nodeKind", "token role",
                    "addedLine", "--j-surface: slate-950",
                    "testSummary", "promoted at 127",
                    "productionStatus", "promoted",
                    "conflicted", false)))));
            cs.put("gateChecks", new ArrayList<>(List.of(
                    new LinkedHashMap<>(Map.of("id", "scenarios", "label", "Scenarios 14 of 14 green", "verdict", "PASS", "detail", "verified at 127")),
                    new LinkedHashMap<>(Map.of("id", "rules", "label", "Rules 0 violations", "verdict", "PASS", "detail", "clean")),
                    new LinkedHashMap<>(Map.of("id", "dry-run", "label", "Dry run on production", "verdict", "PASS", "detail", "committed as 127")))));
            return cs;
        }

        private static Map<String, Object> createChipShadow() {
            Map<String, Object> cs = new LinkedHashMap<>();
            cs.put("id", "chip-shadow");
            cs.put("status", "DROPPED");
            cs.put("subtitle", "Literal shadow refused");
            cs.put("metaLine", "1 node");
            cs.put("reason", "Dropped experiment: literal box-shadow violated token rule");
            cs.put("testTarget", "concept-map-test@49");
            cs.put("productiveTarget", "concept-map@134");
            cs.put("forkRevision", 124);
            cs.put("testRevision", 49);
            cs.put("productiveRevision", 134);
            cs.put("writeSummary", "dropped (0 writes)");
            cs.put("unchangedNodes", "skin:chip-shadow");
            cs.put("promotionKey", "promote.chip-shadow.49");
            cs.put("nodes", new ArrayList<>());
            cs.put("gateChecks", new ArrayList<>(List.of(
                    new LinkedHashMap<>(Map.of("id", "rules", "label", "Rules 1 violation", "verdict", "REFUSED", "detail", "literal shadow token prohibited")))));
            return cs;
        }
    }
}
