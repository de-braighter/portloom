package dev.portloom.examples.orders;

import dev.portloom.examples.orders.dto.CreateOrderDto;
import dev.portloom.examples.orders.dto.OrderDto;
import dev.portloom.examples.orders.dto.OrderLineDto;
import dev.portloom.examples.orders.hooks.OrderApprovalDecider;
import dev.portloom.examples.orders.model.Customer;
import dev.portloom.examples.orders.model.Order;
import dev.portloom.examples.orders.types.CreditDecision;
import dev.portloom.examples.orders.types.Money;
import dev.portloom.spec.export.MermaidStateDiagramGenerator;
import dev.portloom.spec.export.OpenApiSanitizer;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.parser.PortloomSpecParser;
import dev.portloom.spec.validation.OutcomeExhaustivenessChecker;
import dev.portloom.spec.validation.PortloomSpecValidator;
import dev.portloom.spec.validation.ValidationReport;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class OrdersCodegenAndValidatorTest {

    @Test
    void ordersSpecPassesSchemaAndAllSevenSemanticInvariantsAndMatchesUiContract() throws Exception {
        PortloomDocument doc = new PortloomSpecParser().parseClasspath("orders.openapi.yaml");
        ValidationReport report = new PortloomSpecValidator().validate(doc);
        assertTrue(report.isValid(), report::format);

        // Verify byte-for-byte identity with ui/examples/orders-ui/contracts/orders.openapi.yaml
        Path backendSpec = Path.of("src/main/resources/orders.openapi.yaml");
        Path uiSpec = Path.of("../ui/examples/orders-ui/contracts/orders.openapi.yaml");
        if (Files.exists(backendSpec) && Files.exists(uiSpec)) {
            assertEquals(Files.readString(backendSpec), Files.readString(uiSpec));
        }

        // Public OpenAPI sanitizer removes every x-portloom key
        String sanitized = OpenApiSanitizer.toPrettyJson(doc);
        assertFalse(sanitized.contains("x-portloom"));
        assertTrue(sanitized.contains("/api/orders"));
        assertTrue(sanitized.contains("/api/customers/search"));

        // Mermaid diagram includes timers, outcomes, and terminals
        String mermaid = MermaidStateDiagramGenerator.generate(
                doc.extension().slices().get("order"),
                doc.extension().triggers().timers());
        assertTrue(mermaid.contains("stateDiagram-v2"));
        assertTrue(mermaid.contains("MANUAL_REVIEW"));
        assertTrue(mermaid.contains("review-sla-deadline"));
        assertTrue(mermaid.contains("EXPIRED --> [*]"));

        // Cross-boundary Outcome enum exhaustiveness matches YAML on: keys 1:1
        Set<String> yamlOutcomes = doc.extension().slices().get("order")
                .flows().get("evaluate").on().keySet();
        OutcomeExhaustivenessChecker.verify("order", "evaluate", OrderApprovalDecider.Outcome.class, yamlOutcomes);
    }

    @Test
    void generatedRecordsAndPureDeltaHooksOperateWithoutFrameworks() {
        UUID orderId = UUID.randomUUID();
        UUID customerId = UUID.randomUUID();
        UUID tenantId = UUID.randomUUID();
        OrderLineDto line = new OrderLineDto(1, UUID.randomUUID(), 2);

        Order order = new Order(
                orderId,
                customerId,
                Order.Status.SUBMITTED,
                List.of(line),
                tenantId,
                new Money(new BigDecimal("1500.00"), "EUR"));

        Order updated = order.withStatus(Order.Status.UNDER_REVIEW);
        assertEquals(Order.Status.SUBMITTED, order.status());
        assertEquals(Order.Status.UNDER_REVIEW, updated.status());

        // MoneyWireConverter round-trip
        var converter = new MoneyWireConverter();
        var wire = converter.toLeft(order.total());
        assertEquals(new BigDecimal("1500.00"), wire.amount());
        assertEquals("EUR", wire.currency());
        assertEquals(order.total(), converter.toRight(wire));

        // Pure decider delta (no mocks!)
        var decider = new dev.portloom.examples.orders.OrderApprovalDecider();
        Customer lowLimit = new Customer(customerId, "CUST-9001", "Low Limit Corp", false, new BigDecimal("500.00"));
        assertEquals(OrderApprovalDecider.Outcome.MANUAL_REVIEW,
                decider.decide(order, lowLimit, new CreditDecision(true)));
        assertEquals(OrderApprovalDecider.Outcome.REJECTED,
                decider.decide(order, lowLimit, new CreditDecision(false)));

        // Asymmetric DTO types exist
        CreateOrderDto createDto = new CreateOrderDto(customerId, new BigDecimal("10.00"), "EUR", List.of(line));
        OrderDto responseDto = new OrderDto(orderId, customerId, OrderDto.Status.DRAFT,
                new BigDecimal("10.00"), "EUR", List.of(line));
        assertEquals(createDto.customerId(), responseDto.customerId());
    }

    @Test
    void validatorRejectsSemanticViolations() {
        String invalidYaml = """
                openapi: 3.1.0
                info: { title: Bad, version: 1.0.0 }
                x-portloom:
                  version: "1.0"
                  upstreams:
                    svc:
                      resilience:
                        retry: { maxAttempts: 3, backoff: exponential }
                  slices:
                    billing:
                      model:
                        fromSchema: DocDto
                      binding:
                        http:
                          upstream: svc
                          ops:
                            unsafePost: { method: POST, path: /items }
                    doc:
                      model: { fromSchema: DocDto }
                      state:
                        field: status
                        initial: OPEN
                        terminal: [CLOSED]
                      flows:
                        create:
                          outcome: { toState: OPEN, commit: insert }
                        dead:
                          when: { stateIn: [UNREACHABLE] }
                          outcome: { toState: STUCK, commit: update }
                  triggers:
                    timers:
                      - id: bad
                        inStates: [OPEN]
                        after: PT1H
                        target: { flow: doc.dead }
                components:
                  schemas:
                    DocDto:
                      type: object
                      properties:
                        id: { type: string, format: uuid }
                        status: { type: string, enum: [OPEN, UNREACHABLE, STUCK, CLOSED] }
                """;
        var doc = new PortloomSpecParser().parseString(invalidYaml, null);
        var report = new PortloomSpecValidator().validate(doc);
        assertFalse(report.isValid());
        assertTrue(report.hasCode("INV2_FSM_UNREACHABLE_STATE"));
        assertTrue(report.hasCode("INV2_FSM_DEAD_END_STATE"));
        assertTrue(report.hasCode("INV3_TIMER_INVALID_STATE"));
        assertTrue(report.hasCode("INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY"));
        assertThrows(IllegalStateException.class, () ->
                OutcomeExhaustivenessChecker.verify("order", "evaluate",
                        OrderApprovalDecider.Outcome.class, Set.of("APPROVED")));
    }
}
