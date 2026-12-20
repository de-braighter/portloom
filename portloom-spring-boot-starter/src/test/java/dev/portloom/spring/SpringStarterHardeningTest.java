package dev.portloom.spring;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.exception.UpstreamUnavailableException;
import dev.portloom.core.model.EventEnvelope;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.PaginationSlice;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SortCriteria;
import dev.portloom.core.search.SortDirection;
import dev.portloom.runtime.execution.ExecutionContext;
import dev.portloom.runtime.spi.OutboxStore;
import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.TimerStore;
import dev.portloom.runtime.support.DefaultUnitOfWork;
import dev.portloom.spec.model.HttpBindingSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.parser.PortloomSpecParser;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class SpringStarterHardeningTest {

    record SampleItem(UUID id, String status, BigDecimal amount) {}
    record TenantScopedItem(UUID id, String name, String status, UUID tenantId) {}
    record TenantScopedCreateDto(UUID id, String name, String status, UUID tenantId) {}
    record SampleResponse(boolean ok) {}

    @Test
    void unitOfWorkIsolates32ConcurrentThreadsWithoutCrossRequestStateLeakage() throws Exception {
        Set<String> committedEvents = ConcurrentHashMap.newKeySet();
        OutboxStore recordingOutbox = new OutboxStore() {
            @Override public void append(EventEnvelope e) { committedEvents.add(e.eventId()); }
            @Override public void appendDeadLetter(String ch, EventEnvelope e, String r) {}
            @Override public List<dev.portloom.runtime.spi.OutboxMessage> pending() { return List.of(); }
            @Override public void markPublished(String id) {}
            @Override public List<EventEnvelope> allEvents() { return List.of(); }
            @Override public List<EventEnvelope> eventsOnChannel(String ch) { return List.of(); }
            @Override public List<EventEnvelope> deadLetters(String ch) { return List.of(); }
        };
        Set<String> armedTimers = ConcurrentHashMap.newKeySet();
        TimerStore recordingTimers = new TimerStore() {
            @Override public void arm(ScheduledTimer t) { armedTimers.add(t.timerId()); }
            @Override public void cancelTimersLeavingState(String s, Object id, String st) {}
            @Override public List<ScheduledTimer> findDue(Instant now) { return List.of(); }
            @Override public void update(ScheduledTimer t) {}
            @Override public List<ScheduledTimer> activeTimersFor(String s, Object id) { return List.of(); }
        };

        DefaultUnitOfWork uow = new DefaultUnitOfWork(recordingOutbox, recordingTimers);
        int threads = 32;
        CountDownLatch barrier = new CountDownLatch(threads);
        List<Future<?>> futures = new ArrayList<>();

        try (ExecutorService pool = Executors.newFixedThreadPool(threads)) {
            for (int i = 0; i < threads; i++) {
                final int worker = i;
                final boolean shouldFail = (worker % 2 == 1);
                futures.add(pool.submit(() -> {
                    Runnable run = () -> uow.execute(() -> {
                        String id = "evt-" + worker;
                        UUID aggId = UUID.randomUUID();
                        uow.recordVersion("item", aggId, worker);
                        uow.stageEvent(new EventEnvelope(id, "test.v1", "ch", id, id, null, Instant.now(), Map.of("w", worker)));
                        uow.stageTimerArm(new ScheduledTimer(
                                "tmr-" + worker, "item", aggId, "t", "expire", List.of("OPEN"),
                                Instant.now().plusSeconds(60), null, null, 0, false, false));
                        barrier.countDown();
                        try {
                            assertTrue(barrier.await(5, TimeUnit.SECONDS));
                        } catch (InterruptedException ex) {
                            Thread.currentThread().interrupt();
                            throw new RuntimeException(ex);
                        }
                        assertEquals(worker, uow.expectedVersion("item", aggId).orElse(-1L));
                        if (shouldFail) {
                            throw new IllegalStateException("Intentional rollback for worker " + worker);
                        }
                        return null;
                    });
                    if (shouldFail) {
                        assertThrows(IllegalStateException.class, run::run);
                    } else {
                        run.run();
                    }
                    // ThreadLocal must be completely cleaned up after execution
                    assertTrue(uow.expectedVersion("item", "nonexistent").isEmpty());
                }));
            }
            for (Future<?> f : futures) {
                f.get(10, TimeUnit.SECONDS);
            }
        }

        assertEquals(threads / 2, committedEvents.size());
        assertEquals(threads / 2, armedTimers.size());
        for (int i = 0; i < threads; i++) {
            assertEquals(i % 2 == 0, committedEvents.contains("evt-" + i));
            assertEquals(i % 2 == 0, armedTimers.contains("tmr-" + i));
        }
    }

    @Test
    void jdbcTransactionRollsBackAggregateOutboxAndTimersAtomicallyAndHardensSortOrderBy() {
        DriverManagerDataSource ds = new DriverManagerDataSource(
                "jdbc:h2:mem:portloom_tx_test_" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1", "sa", "");
        JdbcClient jdbc = JdbcClient.create(ds);
        DataSourceTransactionManager txManager = new DataSourceTransactionManager(ds);
        TransactionTemplate txTemplate = new TransactionTemplate(txManager);
        ObjectMapper mapper = new ObjectMapper();

        RelationalBindingSpec rel = new RelationalBindingSpec(
                "sample_items", "id", true, "version", Map.of(), Map.of(), List.of());
        for (String ddl : SchemaDdlGenerator.generateInfrastructureStatements()) {
            jdbc.sql(ddl).update();
        }
        for (String ddl : SchemaDdlGenerator.generateStatements(rel, SampleItem.class)) {
            jdbc.sql(ddl).update();
        }

        SpringJdbcPersistenceAdapter adapter = new SpringJdbcPersistenceAdapter(jdbc, "item", rel, SampleItem.class);
        JdbcOutboxStore outbox = new JdbcOutboxStore(jdbc, mapper);
        JdbcTimerStore timers = new JdbcTimerStore(jdbc);
        JdbcInboxStore inbox = new JdbcInboxStore(jdbc, Clock.systemUTC());
        DefaultUnitOfWork uow = new DefaultUnitOfWork(outbox, timers, new dev.portloom.runtime.spi.TransactionBoundary() {
            @Override
            public <T> T runInTransaction(java.util.function.Supplier<T> work) {
                return txTemplate.execute(status -> work.get());
            }
        });

        UUID rolledBackId = UUID.randomUUID();
        assertThrows(RuntimeException.class, () -> uow.execute(() -> {
            adapter.insert(new SampleItem(rolledBackId, "OPEN", new BigDecimal("42.00")));
            uow.stageTimerArm(new ScheduledTimer(
                    "tmr-rollback", "item", rolledBackId, "sla", "expire", List.of("OPEN"),
                    Instant.now().plusSeconds(300), null, null, 0, false, false));
            // Trigger rollback inside same SQL transaction after aggregate write
            uow.stageEvent(new EventEnvelope("evt-rb", "item.created", "items", rolledBackId.toString(),
                    "corr", null, Instant.now(), Map.of("id", rolledBackId.toString())));
            throw new IllegalStateException("Boom after write");
        }));

        assertTrue(adapter.readVersioned(rolledBackId).isEmpty());
        assertEquals(0, jdbc.sql("SELECT COUNT(*) FROM portloom_outbox").query(Integer.class).single());
        assertEquals(0, jdbc.sql("SELECT COUNT(*) FROM portloom_timers").query(Integer.class).single());

        // Atomic commit succeeds and inbox deduplicates without aborting transaction
        UUID committedId = UUID.randomUUID();
        uow.execute(() -> {
            assertTrue(inbox.markIfAbsent("sub-1", "key-1"));
            assertFalse(inbox.markIfAbsent("sub-1", "key-1"));
            adapter.insert(new SampleItem(committedId, "OPEN", new BigDecimal("100.00")));
            uow.stageTimerArm(new ScheduledTimer(
                    "tmr-ok", "item", committedId, "sla", "expire", List.of("OPEN"),
                    Instant.now().plusSeconds(300), null, null, 0, false, false));
            uow.stageEvent(new EventEnvelope("evt-ok", "item.created", "items", committedId.toString(),
                    "corr", null, Instant.now(), Map.of("id", committedId.toString())));
            return null;
        });

        assertTrue(adapter.readVersioned(committedId).isPresent());
        assertEquals(1, jdbc.sql("SELECT COUNT(*) FROM portloom_outbox").query(Integer.class).single());
        assertEquals(1, jdbc.sql("SELECT COUNT(*) FROM portloom_timers").query(Integer.class).single());
        assertEquals(1, jdbc.sql("SELECT COUNT(*) FROM portloom_inbox").query(Integer.class).single());

        // Valid sort succeeds
        assertEquals(1, adapter.search(new SearchRequest(
                FilterExpression.empty(), PaginationSlice.firstPage(10),
                List.of(new SortCriteria("amount", SortDirection.DESC)))).totalElements());

        // Malicious / unknown sort field rejected with DomainValidationException
        assertThrows(DomainValidationException.class, () -> adapter.search(new SearchRequest(
                FilterExpression.empty(), PaginationSlice.firstPage(10),
                List.of(new SortCriteria("id; DROP TABLE sample_items--", SortDirection.ASC)))));
        assertThrows(DomainValidationException.class, () -> adapter.search(new SearchRequest(
                FilterExpression.empty(), PaginationSlice.firstPage(10),
                List.of(new SortCriteria("nonExistentColumn", SortDirection.ASC)))));
    }

    @Test
    void jdkHttpBindingInvokerHandlesRetriesIdempotencyKeys404AndRfc9457Errors() throws Exception {
        AtomicInteger retryGetCalls = new AtomicInteger();
        AtomicInteger postWithKeyCalls = new AtomicInteger();
        AtomicInteger postNoKeyCalls = new AtomicInteger();
        List<String> capturedKeys = Collections.synchronizedList(new ArrayList<>());

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/items/retry", ex -> {
            if (retryGetCalls.incrementAndGet() == 1) {
                sendJson(ex, 503, "{\"title\":\"Temp Down\",\"detail\":\"try again\"}");
            } else {
                sendJson(ex, 200, "{\"ok\":true}");
            }
        });
        server.createContext("/items/missing", ex -> sendJson(ex, 404, ""));
        server.createContext("/items/bad", ex ->
                sendJson(ex, 400, "{\"title\":\"Bad\",\"detail\":\"invalid amount\",\"errorCode\":\"BAD_INPUT\"}"));
        server.createContext("/items/slow", ex -> {
            try {
                Thread.sleep(400);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            sendJson(ex, 200, "{\"ok\":true}");
        });
        server.createContext("/rpc/with-key", ex -> {
            String key = ex.getRequestHeaders().getFirst("Idempotency-Key");
            if (key != null) {
                capturedKeys.add(key);
            }
            if (postWithKeyCalls.incrementAndGet() == 1) {
                sendJson(ex, 503, "{\"title\":\"Retry Me\"}");
            } else {
                sendJson(ex, 200, "{\"ok\":true}");
            }
        });
        server.createContext("/rpc/no-key", ex -> {
            postNoKeyCalls.incrementAndGet();
            sendJson(ex, 503, "{\"title\":\"Do Not Retry\"}");
        });
        server.start();

        try {
            int port = server.getAddress().getPort();
            String specYaml = """
                    openapi: 3.1.0
                    info: { title: UpstreamTest, version: 1.0.0 }
                    x-portloom:
                      version: "1.0"
                      upstreams:
                        partner:
                          resilience:
                            timeout: PT0.2S
                            retry: { maxAttempts: 3, backoff: fixed, initialDelay: PT0.01S }
                      slices:
                        remote:
                          model: { fromSchema: ResDto }
                          binding:
                            http:
                              upstream: partner
                              ops:
                                readRetry: { method: GET, path: /items/retry }
                                readMissing: { method: GET, path: /items/missing }
                                readBad: { method: GET, path: /items/bad }
                                readSlow: { method: GET, path: /items/slow }
                                postWithKey: { method: POST, path: /rpc/with-key, idempotencyKeyFrom: id }
                                postNoKey: { method: POST, path: /rpc/no-key }
                    components:
                      schemas:
                        ResDto:
                          type: object
                          properties:
                            ok: { type: boolean }
                    """;
            PortloomDocument doc = new PortloomSpecParser().parseString(specYaml, null);
            PortloomProperties props = new PortloomProperties();
            PortloomProperties.UpstreamClientProperties partnerProps = new PortloomProperties.UpstreamClientProperties();
            partnerProps.setBaseUrl("http://127.0.0.1:" + port);
            partnerProps.setTimeout(Duration.ofMillis(200));
            props.setUpstreams(Map.of("partner", partnerProps));

            JdkHttpBindingInvoker invoker = new JdkHttpBindingInvoker(doc, props, new ObjectMapper());
            HttpBindingSpec binding = doc.extension().slices().get("remote").httpBinding();

            // GET retries on 503 and succeeds
            Optional<Object> ok = invoker.invoke("remote", "readRetry", binding, binding.ops().get("readRetry"),
                    null, null, null, SampleResponse.class, ExecutionContext.system());
            assertTrue(ok.isPresent());
            assertTrue(((SampleResponse) ok.get()).ok());
            assertEquals(2, retryGetCalls.get());

            // 404 -> Optional.empty()
            assertTrue(invoker.invoke("remote", "readMissing", binding, binding.ops().get("readMissing"),
                    null, null, null, SampleResponse.class, ExecutionContext.system()).isEmpty());

            // 400 RFC 9457 -> DomainValidationException
            assertThrows(DomainValidationException.class, () ->
                    invoker.invoke("remote", "readBad", binding, binding.ops().get("readBad"),
                            null, null, null, SampleResponse.class, ExecutionContext.system()));

            // POST with Idempotency-Key retries safely and sends header
            Optional<Object> postOk = invoker.invoke("remote", "postWithKey", binding, binding.ops().get("postWithKey"),
                    null, Map.of("id", "idem-123"), "idem-123", SampleResponse.class, ExecutionContext.system());
            assertTrue(postOk.isPresent());
            assertEquals(2, postWithKeyCalls.get());
            assertEquals(List.of("idem-123", "idem-123"), capturedKeys);

            // POST without Idempotency-Key MUST NOT retry on 503
            assertThrows(UpstreamUnavailableException.class, () ->
                    invoker.invoke("remote", "postNoKey", binding, binding.ops().get("postNoKey"),
                            null, Map.of("x", 1), null, SampleResponse.class, ExecutionContext.system()));
            assertEquals(1, postNoKeyCalls.get());

            // Timeout -> UpstreamUnavailableException
            assertThrows(UpstreamUnavailableException.class, () ->
                    invoker.invoke("remote", "readSlow", binding, binding.ops().get("readSlow"),
                            null, null, null, SampleResponse.class, ExecutionContext.system()));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void blockedReasonAndGuardRejectionPopulateBlockedFlowsMapByHttpOperationId() {
        String yaml = """
                openapi: 3.1.0
                info:
                  title: Promotion Gate Test
                  version: 1.0.0
                x-portloom:
                  version: "1.0"
                  slices:
                    item:
                      templates: [crud.read]
                      model:
                        fromSchema: ItemDto
                      binding:
                        relational:
                          table: sample_items
                          primaryKey: id
                      state:
                        field: status
                        initial: OPEN
                        terminal: [PROMOTED]
                      flows:
                        judge:
                          when:
                            stateIn: [OPEN, READY]
                            guards: [no-conflicts]
                          outcome:
                            toState: READY
                            commit: update
                        promote:
                          when:
                            stateIn: [READY]
                            blockedReason: "Promote waits for a green gate"
                          outcome:
                            toState: PROMOTED
                            commit: update
                paths:
                  /api/items/{id}:
                    get:
                      operationId: getItem
                      x-portloom: { flow: item.read, includeAllowedFlows: true }
                      parameters:
                        - { name: id, in: path, required: true, schema: { type: string, format: uuid } }
                      responses:
                        "200":
                          description: OK
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/ItemDto" }
                  /api/items/{id}/judge:
                    post:
                      operationId: judgeItem
                      x-portloom: { flow: item.judge, includeAllowedFlows: true }
                      parameters:
                        - { name: id, in: path, required: true, schema: { type: string, format: uuid } }
                      responses:
                        "200":
                          description: OK
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/ItemDto" }
                  /api/items/{id}/promote:
                    post:
                      operationId: promoteItem
                      x-portloom: { flow: item.promote, includeAllowedFlows: true }
                      parameters:
                        - { name: id, in: path, required: true, schema: { type: string, format: uuid } }
                      responses:
                        "200":
                          description: OK
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/ItemDto" }
                components:
                  schemas:
                    ItemDto:
                      type: object
                      required: [id, status, amount]
                      properties:
                        id: { type: string, format: uuid }
                        status: { type: string, enum: [OPEN, READY, PROMOTED] }
                        amount: { type: string, format: decimal }
                """;

        PortloomDocument doc = new PortloomSpecParser().parseString(yaml, null);
        DriverManagerDataSource ds = new DriverManagerDataSource(
                "jdbc:h2:mem:portloom_blocked_test_" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1", "sa", "");
        JdbcClient jdbc = JdbcClient.create(ds);
        for (String ddl : SchemaDdlGenerator.generateInfrastructureStatements()) {
            jdbc.sql(ddl).update();
        }
        RelationalBindingSpec rel = doc.extension().slices().get("item").relationalBinding();
        for (String ddl : SchemaDdlGenerator.generateStatements(rel, SampleItem.class)) {
            jdbc.sql(ddl).update();
        }
        SpringJdbcPersistenceAdapter adapter = new SpringJdbcPersistenceAdapter(jdbc, "item", rel, SampleItem.class);
        UUID itemId = UUID.randomUUID();
        adapter.insert(new SampleItem(itemId, "OPEN", new BigDecimal("-5.00")));

        dev.portloom.runtime.registry.HookRegistry hooks = new dev.portloom.runtime.registry.HookRegistry()
                .registerGuard("no-conflicts", (SampleItem item) -> {
                    if (item.amount().signum() < 0) {
                        throw DomainValidationException.of("item", "amount", "Resolve conflicts before judging.");
                    }
                });

        dev.portloom.runtime.registry.RouteRegistry registry = dev.portloom.runtime.registry.RouteRegistry
                .builder(doc, "dev.portloom.spring")
                .hooks(hooks)
                .modelClass("item", SampleItem.class)
                .dtoClass("ItemDto", SampleItem.class)
                .persistence("item", adapter)
                .build();

        DefaultUnitOfWork uow = new DefaultUnitOfWork(
                new JdbcOutboxStore(jdbc, new ObjectMapper()),
                new JdbcTimerStore(jdbc));
        dev.portloom.runtime.execution.FlowExecutor executor =
                new dev.portloom.runtime.execution.FlowExecutor(registry, uow, null, Clock.systemUTC());

        // 1. In OPEN with negative amount -> judge blocked by guard, promote blocked by blockedReason
        var readRes = executor.executeFlow(new dev.portloom.spec.model.FlowRef("item", "read"), itemId, null, ExecutionContext.system());
        assertEquals(List.of(), registry.allowedHttpOperationIds("item", readRes.allowedFlows()));
        Map<String, String> blockedOps = registry.blockedHttpOperationIds("item", readRes.blockedFlows());
        assertEquals("Promote waits for a green gate", blockedOps.get("promoteItem"));
        assertTrue(blockedOps.get("judgeItem").contains("Resolve conflicts before judging."));

        // 2. Fix conflict (amount > 0) -> judge allowed, promote still blocked by blockedReason
        adapter.updateVersioned(new SampleItem(itemId, "OPEN", new BigDecimal("10.00")), 0L);
        var openClean = executor.executeFlow(new dev.portloom.spec.model.FlowRef("item", "read"), itemId, null, ExecutionContext.system());
        assertEquals(List.of("judgeItem"), registry.allowedHttpOperationIds("item", openClean.allowedFlows()));
        assertEquals(Map.of("promoteItem", "Promote waits for a green gate"),
                registry.blockedHttpOperationIds("item", openClean.blockedFlows()));

        // 3. Execute judge -> state READY -> both judgeItem and promoteItem allowed, 0 blocked
        var judged = executor.executeFlow(new dev.portloom.spec.model.FlowRef("item", "judge"), itemId, null, ExecutionContext.system());
        assertEquals(List.of("judgeItem", "promoteItem"), registry.allowedHttpOperationIds("item", judged.allowedFlows()));
        assertEquals(Map.of(), registry.blockedHttpOperationIds("item", judged.blockedFlows()));

        // 4. Execute promote -> terminal state PROMOTED -> 0 allowed, 0 blocked
        var promoted = executor.executeFlow(new dev.portloom.spec.model.FlowRef("item", "promote"), itemId, null, ExecutionContext.system());
        assertEquals(List.of(), registry.allowedHttpOperationIds("item", promoted.allowedFlows()));
        assertEquals(Map.of(), registry.blockedHttpOperationIds("item", promoted.blockedFlows()));
    }

    @Test
    void protectsServerOwnedFieldsAndEnforcesMandatoryTenantClaimAndNullTenantExclusion() throws Exception {
        String yaml = """
                openapi: 3.1.0
                info: { title: Tenant & Mass Assignment Test, version: 1.0.0 }
                x-portloom:
                  version: "1.0"
                  slices:
                    doc:
                      templates: [crud.read, crud.search, crud.update]
                      model:
                        fromSchema: DocDto
                        addFields:
                          tenantId: { type: string, format: uuid }
                      binding:
                        relational:
                          table: tenant_docs
                          primaryKey: id
                      state:
                        field: status
                        initial: OPEN
                        terminal: [APPROVED]
                      flows:
                        create:
                          outcome: { toState: OPEN, commit: insert }
                        approve:
                          when: { stateIn: [OPEN] }
                          outcome: { toState: APPROVED, commit: update }
                paths:
                  /api/docs:
                    post:
                      operationId: createDoc
                      security: [{ bearerAuth: ["docs:write"] }]
                      x-portloom: { flow: doc.create }
                      requestBody:
                        required: true
                        content:
                          application/json:
                            schema: { $ref: "#/components/schemas/CreateDocDto" }
                      responses:
                        "201":
                          description: Created
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/DocDto" }
                  /api/docs/search:
                    post:
                      operationId: searchDocs
                      security: [{ bearerAuth: ["docs:read"] }]
                      x-portloom: { flow: doc.search }
                      requestBody:
                        required: false
                        content:
                          application/json:
                            schema: { $ref: "#/components/schemas/DocSearchFilters" }
                      responses:
                        "200":
                          description: OK
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/DocDto" }
                  /api/docs/{id}:
                    get:
                      operationId: getDoc
                      security: [{ bearerAuth: ["docs:read"] }]
                      x-portloom: { flow: doc.read }
                      parameters:
                        - { name: id, in: path, required: true, schema: { type: string, format: uuid } }
                      responses:
                        "200":
                          description: OK
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/DocDto" }
                components:
                  schemas:
                    CreateDocDto:
                      type: object
                      required: [name]
                      properties:
                        name: { type: string }
                    DocDto:
                      type: object
                      required: [id, name, status]
                      properties:
                        id: { type: string, format: uuid }
                        name: { type: string }
                        status: { type: string, enum: [OPEN, APPROVED] }
                    DocSearchFilters:
                      type: object
                      properties:
                        name: { type: string, x-portloom: { filter: { field: name, op: containsIgnoreCase } } }
                        status:
                          type: array
                          items: { type: string }
                          x-portloom: { filter: { field: status, op: in } }
                """;

        PortloomDocument doc = new PortloomSpecParser().parseString(yaml, null);
        DriverManagerDataSource ds = new DriverManagerDataSource(
                "jdbc:h2:mem:portloom_tenant_hardening_" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1", "sa", "");
        JdbcClient jdbc = JdbcClient.create(ds);
        for (String ddl : SchemaDdlGenerator.generateInfrastructureStatements()) {
            jdbc.sql(ddl).update();
        }
        RelationalBindingSpec rel = doc.extension().slices().get("doc").relationalBinding();
        for (String ddl : SchemaDdlGenerator.generateStatements(rel, TenantScopedItem.class)) {
            jdbc.sql(ddl).update();
        }
        SpringJdbcPersistenceAdapter adapter = new SpringJdbcPersistenceAdapter(jdbc, "doc", rel, TenantScopedItem.class);

        dev.portloom.runtime.registry.RouteRegistry registry = dev.portloom.runtime.registry.RouteRegistry
                .builder(doc, "dev.portloom.spring")
                .modelClass("doc", TenantScopedItem.class)
                .dtoClass("CreateDocDto", TenantScopedCreateDto.class)
                .dtoClass("DocDto", TenantScopedItem.class)
                .persistence("doc", adapter)
                .build();
        ObjectMapper mapper = new ObjectMapper();
        DefaultUnitOfWork uow = new DefaultUnitOfWork(new JdbcOutboxStore(jdbc, mapper), new JdbcTimerStore(jdbc));
        dev.portloom.runtime.execution.FlowExecutor executor =
                new dev.portloom.runtime.execution.FlowExecutor(registry, uow, null, Clock.systemUTC());

        UUID tenantA = UUID.fromString("11111111-1111-4111-8111-111111111111");
        UUID tenantB = UUID.fromString("22222222-2222-4222-8222-222222222222");
        UUID chosenId = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

        ExecutionContext ctxA = ExecutionContext.withActor(
                Map.of("userId", "u1", "tenantId", tenantA.toString()), "corr-a", java.util.OptionalLong.empty(), true);

        // 1. Mass-assignment on create: client supplies id, status=APPROVED, tenantId=tenantB -> server overrides all 3!
        var createdRes = executor.executeFlow(
                "doc",
                "create",
                null,
                new TenantScopedCreateDto(chosenId, "Alpha_100%\\Doc", "APPROVED", tenantB),
                ctxA);
        TenantScopedItem created = (TenantScopedItem) createdRes.value();
        assertNotEquals(chosenId, created.id());
        assertEquals(tenantA, created.tenantId());
        assertEquals("OPEN", created.status());
        assertEquals("Alpha_100%\\Doc", created.name());

        // 2. Mass-assignment on update: client supplies new id, status=APPROVED, tenantId=tenantB -> only name changes!
        var updatedRes = executor.executeFlow(
                "doc",
                "update",
                created.id(),
                Map.of("id", chosenId, "name", "Renamed_100%\\Doc", "status", "APPROVED", "tenantId", tenantB),
                ctxA);
        TenantScopedItem updated = (TenantScopedItem) updatedRes.value();
        assertEquals(created.id(), updated.id());
        assertEquals(tenantA, updated.tenantId());
        assertEquals("OPEN", updated.status());
        assertEquals("Renamed_100%\\Doc", updated.name());

        // 3. Missing or blank tenantId claim when securityEnabled=true -> 403 TENANT_CLAIM_REQUIRED
        ExecutionContext ctxMissingTenant = ExecutionContext.withActor(
                Map.of("userId", "u2"), "corr-missing", java.util.OptionalLong.empty(), true);
        var missingEx = assertThrows(dev.portloom.core.exception.TenantClaimRequiredException.class, () ->
                executor.executeFlow("doc", "read", created.id(), null, ctxMissingTenant));
        var pd403 = PortloomProblemDetailsHandler.toProblemDetail(missingEx);
        assertEquals(403, pd403.getStatus());
        assertEquals("Tenant Claim Required", pd403.getTitle());
        assertEquals("https://portloom.dev/problems/tenant-claim-required", pd403.getType().toString());
        assertEquals("TENANT_CLAIM_REQUIRED", pd403.getProperties().get("errorCode"));

        ExecutionContext ctxBlankTenant = ExecutionContext.withActor(
                Map.of("userId", "u2", "tenantId", "   "), "corr-blank", java.util.OptionalLong.empty(), true);
        assertThrows(dev.portloom.core.exception.TenantClaimRequiredException.class, () ->
                executor.executeFlow("doc", "search", null, null, ctxBlankTenant));

        // 4. Row in DB with NULL tenant_id is excluded from search and rejected on read & mutation
        UUID nullTenantDocId = UUID.randomUUID();
        jdbc.sql("INSERT INTO tenant_docs (id, name, status, tenant_id, version) VALUES (:id, :name, 'OPEN', NULL, 0)")
                .param("id", nullTenantDocId)
                .param("name", "Renamed_100%\\Doc_Orphan")
                .update();
        assertThrows(dev.portloom.core.exception.ResourceNotFoundException.class, () ->
                executor.executeFlow("doc", "read", nullTenantDocId, null, ctxA));
        assertThrows(dev.portloom.core.exception.ResourceNotFoundException.class, () ->
                executor.executeFlow("doc", "approve", nullTenantDocId, null, ctxA));

        // 5. SQL LIKE escaping (%, _, \) + array IN filter parsing in H2
        jdbc.sql("INSERT INTO tenant_docs (id, name, status, tenant_id, version) VALUES (:id, :name, 'OPEN', :t, 0)")
                .param("id", UUID.randomUUID())
                .param("name", "RenamedX100abcDoc")
                .param("t", tenantA)
                .update();

        Object arrayConverted = PortloomRouterFactory.jsonToValue(mapper.readTree("[\"OPEN\", \"APPROVED\"]"));
        assertEquals(List.of("OPEN", "APPROVED"), arrayConverted);

        var likeSearch = (dev.portloom.core.search.SearchResponse<?>) executor.executeFlow(
                "doc",
                "search",
                null,
                new SearchRequest(
                        FilterExpression.and(List.of(
                                FilterExpression.comparison("name", dev.portloom.core.search.FilterOperator.CONTAINS_IGNORE_CASE, "_100%\\"),
                                FilterExpression.in("status", (List<?>) arrayConverted))),
                        PaginationSlice.firstPage(10),
                        List.of()),
                ctxA).value();
        assertEquals(1L, likeSearch.totalElements());
    }

    @Test
    void sanitizesUnhandled500ErrorsEnforcesBodyLimitPathEncodingJwtHardeningAndBackgroundWorker() throws Exception {
        ObjectMapper mapper = new ObjectMapper();

        // 1. Unhandled SQL/runtime exception -> HTTP 500 with generic detail and INTERNAL_ERROR (zero SQL leak)
        RuntimeException sqlBoom = new RuntimeException("PreparedStatementCallback; SQL [SELECT secret_ssn FROM users]; syntax error");
        var pd500 = PortloomProblemDetailsHandler.toProblemDetail(sqlBoom);
        assertEquals(500, pd500.getStatus());
        assertEquals("Internal Server Error", pd500.getTitle());
        assertEquals("An unexpected internal error occurred.", pd500.getDetail());
        assertEquals("INTERNAL_ERROR", pd500.getProperties().get("errorCode"));
        assertFalse(pd500.getDetail().contains("secret_ssn"));

        // 2. RFC 3986 path segment encoding (%20 instead of +) and upstream error body sanitization
        assertEquals("/customers/Acme%20Corp%2BGmbH%2FWest",
                JdkHttpBindingInvoker.substitutePathParams("/customers/{id}", "Acme Corp+GmbH/West", null));

        HttpServer upstreamErrServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        upstreamErrServer.createContext("/boom", ex ->
                sendJson(ex, 500, "FATAL SQL ERROR: password=super_secret_db_pass SELECT * FROM internal_ledger"));
        upstreamErrServer.start();
        try {
            String upYaml = """
                    openapi: 3.1.0
                    info: { title: UpErr, version: 1.0.0 }
                    x-portloom:
                      version: "1.0"
                      upstreams:
                        partner: { resilience: { timeout: PT1S } }
                      slices:
                        remote:
                          model: { fromSchema: ResDto }
                          binding:
                            http:
                              upstream: partner
                              ops:
                                failOp: { method: GET, path: /boom }
                    components:
                      schemas:
                        ResDto:
                          type: object
                          properties: { ok: { type: boolean } }
                    """;
            PortloomDocument upDoc = new PortloomSpecParser().parseString(upYaml, null);
            PortloomProperties upProps = new PortloomProperties();
            PortloomProperties.UpstreamClientProperties p = new PortloomProperties.UpstreamClientProperties();
            p.setBaseUrl("http://127.0.0.1:" + upstreamErrServer.getAddress().getPort());
            upProps.setUpstreams(Map.of("partner", p));
            JdkHttpBindingInvoker invoker = new JdkHttpBindingInvoker(upDoc, upProps, mapper);
            HttpBindingSpec binding = upDoc.extension().slices().get("remote").httpBinding();
            UpstreamUnavailableException upEx = assertThrows(UpstreamUnavailableException.class, () ->
                    invoker.invoke("remote", "failOp", binding, binding.ops().get("failOp"),
                            null, null, null, SampleResponse.class, ExecutionContext.system()));
            assertFalse(upEx.getMessage().contains("super_secret_db_pass"));
            assertFalse(upEx.getMessage().contains("internal_ledger"));
        } finally {
            upstreamErrServer.stop(0);
        }

        // 3. 10 MiB max request body limit in PortloomRouterFactory -> 413 PAYLOAD_TOO_LARGE
        String routerYaml = """
                openapi: 3.1.0
                info: { title: LimitTest, version: 1.0.0 }
                x-portloom:
                  version: "1.0"
                  slices:
                    item:
                      templates: [crud.search]
                      model: { fromSchema: ItemDto }
                      binding:
                        relational: { table: sample_items, primaryKey: id }
                paths:
                  /api/items/search:
                    post:
                      operationId: searchItems
                      x-portloom: { flow: item.search }
                      requestBody:
                        required: false
                        content:
                          application/json:
                            schema: { type: object }
                      responses:
                        "200":
                          description: OK
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/ItemDto" }
                components:
                  schemas:
                    ItemDto:
                      type: object
                      properties:
                        id: { type: string, format: uuid }
                        status: { type: string }
                        amount: { type: string, format: decimal }
                """;
        PortloomDocument routerDoc = new PortloomSpecParser().parseString(routerYaml, null);
        dev.portloom.runtime.registry.RouteRegistry routerReg = dev.portloom.runtime.registry.RouteRegistry
                .builder(routerDoc, "dev.portloom.spring")
                .modelClass("item", SampleItem.class)
                .dtoClass("ItemDto", SampleItem.class)
                .build();
        DefaultUnitOfWork noopUow = new DefaultUnitOfWork(
                new OutboxStore() {
                    @Override public void append(EventEnvelope e) {}
                    @Override public void appendDeadLetter(String c, EventEnvelope e, String r) {}
                    @Override public List<dev.portloom.runtime.spi.OutboxMessage> pending() { return List.of(); }
                    @Override public void markPublished(String id) {}
                    @Override public List<EventEnvelope> allEvents() { return List.of(); }
                    @Override public List<EventEnvelope> eventsOnChannel(String c) { return List.of(); }
                    @Override public List<EventEnvelope> deadLetters(String c) { return List.of(); }
                },
                new TimerStore() {
                    @Override public void arm(ScheduledTimer t) {}
                    @Override public void cancelTimersLeavingState(String s, Object id, String st) {}
                    @Override public List<ScheduledTimer> findDue(Instant now) { return List.of(); }
                    @Override public void update(ScheduledTimer t) {}
                    @Override public List<ScheduledTimer> activeTimersFor(String s, Object id) { return List.of(); }
                });
        var routerFn = new PortloomRouterFactory(
                routerReg,
                new dev.portloom.runtime.execution.FlowExecutor(routerReg, noopUow, null, Clock.systemUTC()),
                mapper,
                "/openapi.json").build();
        org.springframework.mock.web.MockHttpServletRequest oversizedServletReq =
                new org.springframework.mock.web.MockHttpServletRequest("POST", "/api/items/search");
        oversizedServletReq.setContentType("application/json");
        oversizedServletReq.setContent(new byte[PortloomRouterFactory.MAX_REQUEST_BODY_BYTES + 32]);
        var serverReq = org.springframework.web.servlet.function.ServerRequest.create(oversizedServletReq, List.of());
        var handlerOpt = routerFn.route(serverReq);
        assertTrue(handlerOpt.isPresent());
        var oversizedResp = handlerOpt.get().handle(serverReq);
        assertEquals(413, oversizedResp.statusCode().value());

        // 4. JWT hardening: jwksUrl scheme validation, mandatory exp, roles/* non-escalation, and 5s JWKS cooldown
        PortloomProperties.SecurityProperties badSchemeProps = new PortloomProperties.SecurityProperties();
        badSchemeProps.setEnabled(true);
        badSchemeProps.setJwksUrl("file:///etc/passwd");
        assertThrows(IllegalArgumentException.class, () ->
                new PortloomWireSecurityAndSchemaSupport(routerDoc, badSchemeProps, mapper));

        String secret = "0123456789abcdef0123456789abcdef";
        PortloomProperties.SecurityProperties hsProps = new PortloomProperties.SecurityProperties();
        hsProps.setEnabled(true);
        hsProps.setHmacSecret(secret);
        PortloomWireSecurityAndSchemaSupport wireSec =
                new PortloomWireSecurityAndSchemaSupport(routerDoc, hsProps, mapper);

        // Token missing 'exp' -> 401
        String tokenNoExp = signHs256(mapper, secret, Map.of("sub", "u1", "scopes", List.of("orders:read")));
        assertEquals(401, assertThrows(PortloomAuthException.class, () ->
                wireSec.authenticateAndAuthorizeHeader("Bearer " + tokenNoExp, "getChangeSet", List.of("orders:read"))).httpStatus());

        // Token with role matching scope name or wildcard '*' scope -> 403 INSUFFICIENT_SCOPE
        long futureExp = Instant.now().plusSeconds(300).getEpochSecond();
        String tokenRoleAndWildcard = signHs256(mapper, secret, Map.of(
                "sub", "u1",
                "exp", futureExp,
                "roles", List.of("orders:approve"),
                "scopes", List.of("*")));
        assertEquals(403, assertThrows(PortloomAuthException.class, () ->
                wireSec.authenticateAndAuthorizeHeader("Bearer " + tokenRoleAndWildcard, "promoteChangeSet", List.of("orders:approve"))).httpStatus());

        // Token with explicit scope + exp -> authorized
        String validToken = signHs256(mapper, secret, Map.of(
                "sub", "u1",
                "exp", futureExp,
                "scopes", List.of("orders:approve")));
        Map<String, Object> verifiedActor = wireSec.authenticateAndAuthorizeHeader(
                "Bearer " + validToken, "promoteChangeSet", List.of("orders:approve"));
        assertEquals("u1", verifiedActor.get("userId"));

        // 5-second JWKS cooldown prevents refetch flood on unknown kid
        AtomicInteger jwksHits = new AtomicInteger();
        HttpServer jwksServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        jwksServer.createContext("/jwks.json", ex -> {
            jwksHits.incrementAndGet();
            sendJson(ex, 200, "{\"keys\":[]}");
        });
        jwksServer.start();
        try {
            PortloomProperties.SecurityProperties rsProps = new PortloomProperties.SecurityProperties();
            rsProps.setEnabled(true);
            rsProps.setJwksUrl("http://127.0.0.1:" + jwksServer.getAddress().getPort() + "/jwks.json");
            PortloomWireSecurityAndSchemaSupport rsSec =
                    new PortloomWireSecurityAndSchemaSupport(routerDoc, rsProps, mapper);
            String fakeRsHeader = java.util.Base64.getUrlEncoder().withoutPadding()
                    .encodeToString("{\"alg\":\"RS256\",\"kid\":\"unknown-1\"}".getBytes(StandardCharsets.UTF_8));
            String fakePayload = java.util.Base64.getUrlEncoder().withoutPadding()
                    .encodeToString(("{\"sub\":\"u1\",\"exp\":" + futureExp + "}").getBytes(StandardCharsets.UTF_8));
            String fakeRsJwt = fakeRsHeader + "." + fakePayload + ".AAAA";
            for (int i = 0; i < 4; i++) {
                assertThrows(PortloomAuthException.class, () ->
                        rsSec.authenticateAndAuthorizeHeader("Bearer " + fakeRsJwt, "op", List.of("orders:read")));
            }
            assertEquals(1, jwksHits.get());
        } finally {
            jwksServer.stop(0);
        }

        // 5. Background worker drains pending outbox messages automatically and shuts down cleanly
        String bgYaml = """
                openapi: 3.1.0
                info: { title: BgWorkerTest, version: 1.0.0 }
                x-portloom:
                  version: "1.0"
                  channels:
                    events: { kind: event-stream, guaranteed: outbox }
                  slices:
                    item:
                      model: { fromSchema: ItemDto }
                      binding:
                        relational: { table: sample_items, primaryKey: id }
                      state:
                        field: status
                        initial: OPEN
                        terminal: [DONE]
                      flows:
                        finish:
                          when: { stateIn: [OPEN] }
                          outcome: { toState: DONE, commit: update }
                  triggers:
                    messages:
                      - id: finish-on-event
                        channel: events
                        eventType: item.finish.v1
                        idempotentBy: eventId
                        target: { flow: item.finish, keyFrom: id }
                components:
                  schemas:
                    ItemDto:
                      type: object
                      properties:
                        id: { type: string, format: uuid }
                        status: { type: string, enum: [OPEN, DONE] }
                        amount: { type: string, format: decimal }
                """;
        PortloomDocument bgDoc = new PortloomSpecParser().parseString(bgYaml, null);
        DriverManagerDataSource bgDs = new DriverManagerDataSource(
                "jdbc:h2:mem:portloom_bg_worker_" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1", "sa", "");
        JdbcClient bgJdbc = JdbcClient.create(bgDs);
        for (String ddl : SchemaDdlGenerator.generateInfrastructureStatements()) {
            bgJdbc.sql(ddl).update();
        }
        RelationalBindingSpec bgRel = bgDoc.extension().slices().get("item").relationalBinding();
        for (String ddl : SchemaDdlGenerator.generateStatements(bgRel, SampleItem.class)) {
            bgJdbc.sql(ddl).update();
        }
        SpringJdbcPersistenceAdapter bgAdapter = new SpringJdbcPersistenceAdapter(bgJdbc, "item", bgRel, SampleItem.class);
        UUID bgItemId = UUID.randomUUID();
        bgAdapter.insert(new SampleItem(bgItemId, "OPEN", new BigDecimal("10.00")));

        JdbcOutboxStore bgOutbox = new JdbcOutboxStore(bgJdbc, mapper);
        JdbcTimerStore bgTimers = new JdbcTimerStore(bgJdbc);
        JdbcInboxStore bgInbox = new JdbcInboxStore(bgJdbc, Clock.systemUTC());
        DefaultUnitOfWork bgUow = new DefaultUnitOfWork(bgOutbox, bgTimers);
        dev.portloom.runtime.registry.RouteRegistry bgReg = dev.portloom.runtime.registry.RouteRegistry
                .builder(bgDoc, "dev.portloom.spring")
                .modelClass("item", SampleItem.class)
                .dtoClass("ItemDto", SampleItem.class)
                .persistence("item", bgAdapter)
                .build();
        dev.portloom.runtime.execution.FlowExecutor bgExec =
                new dev.portloom.runtime.execution.FlowExecutor(bgReg, bgUow, null, Clock.systemUTC());
        dev.portloom.runtime.execution.SubscriptionDispatcher bgSub =
                new dev.portloom.runtime.execution.SubscriptionDispatcher(bgReg, bgExec, bgInbox, bgOutbox, bgUow);
        dev.portloom.runtime.execution.TimerDispatcher bgTimerDisp =
                new dev.portloom.runtime.execution.TimerDispatcher(bgTimers, bgExec);

        bgOutbox.append(new EventEnvelope(
                "bg-evt-1", "item.finish.v1", "events", bgItemId.toString(), "corr-bg", null,
                Instant.now(), Map.of("id", bgItemId.toString())));

        PortloomAutoConfiguration.PortloomBackgroundWorker worker =
                new PortloomAutoConfiguration.PortloomBackgroundWorker(bgOutbox, bgSub, bgTimerDisp, Clock.systemUTC(), 20L);
        try {
            long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
            while (System.nanoTime() < deadline) {
                var current = bgAdapter.readVersioned(bgItemId).orElseThrow();
                if ("DONE".equals(((SampleItem) current.value()).status()) && bgOutbox.pending().isEmpty()) {
                    break;
                }
                Thread.sleep(20L);
            }
            assertEquals("DONE", ((SampleItem) bgAdapter.readVersioned(bgItemId).orElseThrow().value()).status());
            assertTrue(bgOutbox.pending().isEmpty());
        } finally {
            worker.destroy();
        }
    }

    private static String signHs256(ObjectMapper mapper, String secret, Map<String, Object> claims) throws Exception {
        String h64 = java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(mapper.writeValueAsBytes(Map.of("alg", "HS256", "typ", "JWT")));
        String p64 = java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(mapper.writeValueAsBytes(claims));
        javax.crypto.Mac mac = javax.crypto.Mac.getInstance("HmacSHA256");
        mac.init(new javax.crypto.spec.SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        String s64 = java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(mac.doFinal((h64 + "." + p64).getBytes(StandardCharsets.US_ASCII)));
        return h64 + "." + p64 + "." + s64;
    }

    private static void sendJson(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", status >= 400 ? "application/problem+json" : "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }
}
