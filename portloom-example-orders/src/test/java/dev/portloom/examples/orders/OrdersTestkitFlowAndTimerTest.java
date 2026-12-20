package dev.portloom.examples.orders;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.PaginationSlice;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.examples.orders.dto.CreateOrderDto;
import dev.portloom.examples.orders.dto.OrderLineDto;
import dev.portloom.examples.orders.model.Customer;
import dev.portloom.examples.orders.model.Order;
import dev.portloom.examples.orders.types.CreditDecision;
import dev.portloom.runtime.execution.ExecutionContext;
import dev.portloom.runtime.execution.FlowResult;
import dev.portloom.runtime.registry.HookRegistry;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.parser.PortloomSpecParser;
import dev.portloom.testkit.InMemoryTestHarness;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class OrdersTestkitFlowAndTimerTest {

    private InMemoryTestHarness newHarness() {
        PortloomDocument doc = new PortloomSpecParser().parseClasspath("orders.openapi.yaml");
        HookRegistry hooks = new HookRegistry()
                .registerConverter("money-wire-converter", new MoneyWireConverter())
                .registerGuard("order-not-empty", new OrderNotEmptyGuard())
                .registerDecider("order-approval", new OrderApprovalDecider());
        return InMemoryTestHarness.create(doc, "dev.portloom.examples.orders", hooks);
    }

    @Test
    void runsParallelVirtualThreadLoadsAsyncOutboxEvaluationAndVirtualClockExpiry() {
        InMemoryTestHarness harness = newHarness();
        UUID customerId = UUID.randomUUID();
        UUID productId = UUID.randomUUID();

        // Barrier proves customer.read and scoring.creditCheck execute concurrently on Virtual Threads!
        CountDownLatch parallelBarrier = new CountDownLatch(2);
        harness.upstreams().stubRead("customer", id -> {
            parallelBarrier.countDown();
            try {
                assertTrue(parallelBarrier.await(2, TimeUnit.SECONDS), "customer & creditCheck must run concurrently");
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
            return Optional.of(new Customer((UUID) id, "CUST-100", "Barrier Corp", false, new BigDecimal("500.00")));
        });
        harness.upstreams().stubOp("scoring", "creditCheck", (req, idempotencyKey) -> {
            parallelBarrier.countDown();
            try {
                assertTrue(parallelBarrier.await(2, TimeUnit.SECONDS), "creditCheck & customer must run concurrently");
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
            return new CreditDecision(true);
        });

        // 1. Create draft (> 500 auto-approve limit -> MANUAL_REVIEW -> UNDER_REVIEW)
        CreateOrderDto createDto = new CreateOrderDto(
                customerId,
                new BigDecimal("1200.00"),
                "EUR",
                List.of(new OrderLineDto(1, productId, 3)));
        FlowResult created = harness.flows().executeFlow(
                "order", "createDraft", null, createDto, ExecutionContext.system());
        Order draft = (Order) created.value();
        assertEquals(Order.Status.DRAFT, draft.status());
        assertEquals(List.of("submit", "cancel"), created.allowedFlows());

        // 2. Submit -> emits order.submitted.v1 to outbox
        FlowResult submitted = harness.flows().executeFlow(
                "order", "submit", draft.id(), null, ExecutionContext.system());
        assertEquals(Order.Status.SUBMITTED, ((Order) submitted.value()).status());
        assertEquals(1, harness.eventBus().pending().size());

        // 3. Relay outbox -> message trigger auto-evaluates via parallel Virtual-Thread loads
        int relayed = harness.eventBus().relayPending();
        assertTrue(relayed >= 2);
        assertTrue(harness.upstreams().ranOnVirtualThread("customer.read"));
        assertTrue(harness.upstreams().ranOnVirtualThread("scoring.creditCheck"));
        assertNotEquals(
                harness.upstreams().threadOf("customer.read"),
                harness.upstreams().threadOf("scoring.creditCheck"));
        assertEquals(List.of(draft.id().toString()), harness.upstreams().capturedIdempotencyKeys());

        Order underReview = (Order) harness.flows().executeFlow(
                "order", "read", draft.id(), null, ExecutionContext.system()).value();
        assertEquals(Order.Status.UNDER_REVIEW, underReview.status());
        assertEquals(2, harness.timers().activeTimersFor("order", draft.id()).size());

        // Duplicate delivery is deduplicated by InboxStore
        var submittedEvent = harness.eventBus().eventsOnChannel("orderEvents").stream()
                .filter(e -> e.eventType().equals("order.submitted.v1"))
                .findFirst().orElseThrow();
        assertEquals(0, harness.subscriptions().dispatch(submittedEvent));

        // 4. Advance virtual TestClock by 48h -> fires PT24H reminder AND PT48H expireReview without Thread.sleep!
        harness.clock().advance(Duration.ofHours(48));

        Order expired = (Order) harness.flows().executeFlow(
                "order", "read", draft.id(), null, ExecutionContext.system()).value();
        assertEquals(Order.Status.EXPIRED, expired.status());
        assertEquals(0, harness.timers().activeTimersFor("order", draft.id()).size());

        List<String> reviewEvents = harness.eventBus().eventsOnChannel("reviewTasks").stream()
                .map(e -> e.eventType())
                .toList();
        assertTrue(reviewEvents.contains("review.requested.v1"));
        assertTrue(reviewEvents.contains("review.reminder.v1"));
        assertTrue(harness.eventBus().eventsOnChannel("orderEvents").stream()
                .anyMatch(e -> e.eventType().equals("order.expired.v1")));
    }

    @Test
    void enforcesGuardOptimisticLockTimerCancellationAndChildSearch() {
        InMemoryTestHarness harness = newHarness();
        UUID customerId = UUID.randomUUID();
        UUID productId = UUID.randomUUID();

        // Empty lines rejected by OrderNotEmptyGuard
        CreateOrderDto empty = new CreateOrderDto(customerId, new BigDecimal("50.00"), "EUR", List.of());
        assertThrows(DomainValidationException.class, () ->
                harness.flows().executeFlow("order", "createDraft", null, empty, ExecutionContext.system()));

        harness.upstreams().stubRead("customer", id ->
                Optional.of(new Customer((UUID) id, "CUST-200", "Small Limit Corp", false, new BigDecimal("100.00"))));
        harness.upstreams().stubOp("scoring", "creditCheck", (req, key) -> new CreditDecision(true));

        CreateOrderDto dto = new CreateOrderDto(
                customerId,
                new BigDecimal("250.00"),
                "EUR",
                List.of(new OrderLineDto(1, productId, 1)));
        Order draft = (Order) harness.flows().executeFlow(
                "order", "createDraft", null, dto, ExecutionContext.system()).value();

        // Stale If-Match triggers OptimisticLockConflictException
        ExecutionContext stale = ExecutionContext.withActor(null, "corr-1", java.util.OptionalLong.of(99L));
        assertThrows(OptimisticLockConflictException.class, () ->
                harness.flows().executeFlow("order", "submit", draft.id(), null, stale));

        harness.flows().executeFlow("order", "submit", draft.id(), null, ExecutionContext.system());
        harness.eventBus().relayPending();
        assertEquals(2, harness.timers().activeTimersFor("order", draft.id()).size());

        // Manager approval cancels active UNDER_REVIEW timers atomically
        harness.flows().executeFlow("order", "managerApprove", draft.id(), null, ExecutionContext.system());
        assertEquals(Order.Status.APPROVED,
                ((Order) harness.flows().executeFlow("order", "read", draft.id(), null, ExecutionContext.system()).value()).status());
        assertEquals(0, harness.timers().activeTimersFor("order", draft.id()).size());

        // Search by child path lines.productId through unified executeFlow
        SearchResponse<?> found = (SearchResponse<?>) harness.flows().executeFlow(
                "order", "search", null,
                new SearchRequest(FilterExpression.eq("lines.productId", productId), PaginationSlice.firstPage(10), List.of()),
                ExecutionContext.system()).value();
        assertEquals(1, found.totalElements());
    }
}
