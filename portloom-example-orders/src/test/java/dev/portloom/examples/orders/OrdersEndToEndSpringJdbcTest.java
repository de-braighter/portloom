package dev.portloom.examples.orders;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.portloom.examples.orders.model.Customer;
import dev.portloom.examples.orders.types.CreditDecision;
import dev.portloom.runtime.execution.SubscriptionDispatcher;
import dev.portloom.runtime.execution.TimerDispatcher;
import dev.portloom.runtime.spi.HttpBindingInvoker;
import dev.portloom.runtime.spi.InboxStore;
import dev.portloom.runtime.spi.OutboxMessage;
import dev.portloom.runtime.spi.OutboxStore;
import dev.portloom.runtime.spi.TimerStore;
import dev.portloom.spring.JdbcInboxStore;
import dev.portloom.spring.JdbcOutboxStore;
import dev.portloom.spring.JdbcTimerStore;
import dev.portloom.testkit.TestClock;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.math.BigDecimal;
import java.time.Duration;
import java.util.Optional;
import java.util.UUID;

import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.containsString;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(
        classes = OrdersEndToEndSpringJdbcTest.TestApplication.class,
        properties = {
                "portloom.spec-location=classpath:orders.openapi.yaml",
                "portloom.base-package=dev.portloom.examples.orders",
                "portloom.auto-create-schema=true",
                "portloom.background-worker.enabled=false",
                "spring.datasource.url=jdbc:h2:mem:portloom_orders_e2e;DB_CLOSE_DELAY=-1",
                "spring.datasource.driver-class-name=org.h2.Driver"
        })
@AutoConfigureMockMvc
class OrdersEndToEndSpringJdbcTest {

    @SpringBootConfiguration
    @EnableAutoConfiguration
    static class TestApplication {

        @Bean
        TestClock testClock(TimerDispatcherProvider provider) {
            TestClock clock = TestClock.fixedStart();
            clock.onAdvance(now -> {
                if (provider.dispatcher != null) {
                    provider.dispatcher.fireDueTimers(now);
                }
            });
            return clock;
        }

        @Bean
        TimerDispatcherProvider timerDispatcherProvider() {
            return new TimerDispatcherProvider();
        }

        @Bean
        HttpBindingInvoker httpBindingInvoker() {
            return (slice, flow, binding, op, key, req, idempKey, expectedType, ctx) -> {
                if ("customer".equals(slice) && "read".equals(flow)) {
                    UUID customerId = key instanceof UUID u ? u : UUID.fromString(key.toString());
                    return Optional.of(new Customer(customerId, "CUST-500", "Test Customer", false, new BigDecimal("500.00")));
                }
                if ("scoring".equals(slice) && "creditCheck".equals(flow)) {
                    return Optional.of(new CreditDecision(true));
                }
                return Optional.empty();
            };
        }
    }

    static class TimerDispatcherProvider {
        volatile TimerDispatcher dispatcher;
    }

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private JdbcClient jdbcClient;

    @Autowired
    private OutboxStore outboxStore;

    @Autowired
    private InboxStore inboxStore;

    @Autowired
    private TimerStore timerStore;

    @Autowired
    private SubscriptionDispatcher subscriptionDispatcher;

    @Autowired
    private TimerDispatcher timerDispatcher;

    @Autowired
    private TimerDispatcherProvider timerDispatcherProvider;

    @Autowired
    private TestClock testClock;

    @Test
    void fullHttpJdbcOutboxTimerSortHardeningAndSanitizedOpenApiFlow() throws Exception {
        assertInstanceOf(JdbcOutboxStore.class, outboxStore);
        assertInstanceOf(JdbcInboxStore.class, inboxStore);
        assertInstanceOf(JdbcTimerStore.class, timerStore);

        timerDispatcherProvider.dispatcher = timerDispatcher;
        UUID customerId = UUID.randomUUID();
        UUID productId = UUID.randomUUID();

        // 1. /openapi.json strips all x-portloom keys
        String openApi = mockMvc.perform(get("/openapi.json"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertFalse(openApi.contains("x-portloom"));
        assertTrue(openApi.contains("/api/orders"));

        // 2. Empty lines -> RFC 9457 400 Bad Request ProblemDetail
        String invalidPayload = """
                { "customerId": "%s", "amount": "99.50", "currency": "EUR", "lines": [] }
                """.formatted(customerId);
        mockMvc.perform(post("/api/orders")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(invalidPayload))
                .andExpect(status().isBadRequest())
                .andExpect(header().string(HttpHeaders.CONTENT_TYPE, containsString("application/problem+json")))
                .andExpect(jsonPath("$.errorCode").value("DOMAIN_VALIDATION_FAILED"));

        // 3. Asymmetric CreateOrderDto -> OrderDto stored directly in orders + order_lines tables
        String createPayload = """
                {
                  "customerId": "%s",
                  "amount": "950.00",
                  "currency": "EUR",
                  "lines": [
                    { "position": 1, "productId": "%s", "quantity": 4 }
                  ]
                }
                """.formatted(customerId, productId);
        MvcResult createResult = mockMvc.perform(post("/api/orders")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(createPayload))
                .andExpect(status().isCreated())
                .andExpect(header().string(HttpHeaders.ETAG, "\"0\""))
                .andExpect(jsonPath("$.status").value("DRAFT"))
                .andExpect(jsonPath("$.currency").value("EUR"))
                .andExpect(jsonPath("$._allowedFlows", contains("submitOrder", "cancelOrder")))
                .andExpect(jsonPath("$.allowedTransitions", contains("submit", "cancel")))
                .andReturn();
        JsonNode created = objectMapper.readTree(createResult.getResponse().getContentAsString());
        String orderId = created.get("id").asText();

        // Confirm direct SQL flattened columns and child rows exist in H2
        BigDecimal sqlAmount = jdbcClient.sql("SELECT total_amount FROM orders WHERE id = :id")
                .param("id", UUID.fromString(orderId))
                .query(BigDecimal.class).single();
        assertEquals(0, new BigDecimal("950.00").compareTo(sqlAmount));
        Integer lineCount = jdbcClient.sql("SELECT COUNT(*) FROM order_lines WHERE order_id = :id")
                .param("id", UUID.fromString(orderId))
                .query(Integer.class).single();
        assertEquals(1, lineCount);

        // Reject malformed versions before changing state and reject invalid pagination.
        mockMvc.perform(post("/api/orders/{id}/submit", orderId)
                        .header(HttpHeaders.IF_MATCH, "garbage"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errorCode").value("DOMAIN_VALIDATION_FAILED"));
        mockMvc.perform(get("/api/orders/{id}", orderId))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.ETAG, "\"0\""))
                .andExpect(jsonPath("$.status").value("DRAFT"));
        for (String[] parameter : new String[][] {{"page", "-1"}, {"size", "0"}, {"size", "abc"}}) {
            mockMvc.perform(post("/api/orders/search").param(parameter[0], parameter[1])
                            .contentType(MediaType.APPLICATION_JSON).content("{}"))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.errorCode").value("DOMAIN_VALIDATION_FAILED"));
        }
        mockMvc.perform(post("/api/orders/search").param("size", "101")
                        .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.size").value(100));

        // 4. Stale If-Match -> RFC 9457 409 OPTIMISTIC_LOCK_CONFLICT
        mockMvc.perform(post("/api/orders/{id}/submit", orderId)
                        .header(HttpHeaders.IF_MATCH, "\"99\""))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.errorCode").value("OPTIMISTIC_LOCK_CONFLICT"));

        // 5. Submit -> SUBMITTED (ETag "1") + SQL outbox row
        mockMvc.perform(post("/api/orders/{id}/submit", orderId)
                        .header(HttpHeaders.IF_MATCH, "\"0\""))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.ETAG, "\"1\""))
                .andExpect(jsonPath("$.status").value("SUBMITTED"))
                .andExpect(jsonPath("$._allowedFlows", contains("managerApprove", "cancelOrder")));

        Integer outboxCount = jdbcClient.sql("SELECT COUNT(*) FROM portloom_outbox WHERE event_type = 'order.submitted.v1'")
                .query(Integer.class).single();
        assertEquals(1, outboxCount);

        // 6. Relay SQL outbox -> subscription auto-evaluates (> 500 -> UNDER_REVIEW) + arms SQL timers
        for (OutboxMessage msg : outboxStore.pending()) {
            outboxStore.markPublished(msg.envelope().eventId());
            subscriptionDispatcher.dispatch(msg.envelope());
        }
        mockMvc.perform(get("/api/orders/{id}", orderId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("UNDER_REVIEW"))
                .andExpect(jsonPath("$._allowedFlows", contains("managerApprove", "cancelOrder")));

        Integer timerCount = jdbcClient.sql("SELECT COUNT(*) FROM portloom_timers WHERE cancelled = FALSE AND completed = FALSE")
                .query(Integer.class).single();
        assertEquals(2, timerCount);

        // 7. Search via SQL EXISTS subquery on child table lines.productId
        String searchPayload = """
                { "status": "UNDER_REVIEW", "productId": "%s" }
                """.formatted(productId);
        mockMvc.perform(post("/api/orders/search")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(searchPayload))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.totalElements").value(1))
                .andExpect(jsonPath("$.items[0].id").value(orderId));

        // 8. Reject unwhitelisted / SQL-injection sortField -> HTTP 400
        mockMvc.perform(post("/api/orders/search")
                        .param("sortField", "id; DROP TABLE orders--")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errorCode").value("DOMAIN_VALIDATION_FAILED"));

        // 9. Virtual TestClock advance(48h) expires UNDER_REVIEW -> EXPIRED in real H2!
        testClock.advance(Duration.ofHours(48));
        mockMvc.perform(get("/api/orders/{id}", orderId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("EXPIRED"))
                .andExpect(jsonPath("$._allowedFlows").isEmpty());
    }
}
