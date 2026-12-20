package dev.portloom.testkit;

import dev.portloom.runtime.execution.FlowExecutor;
import dev.portloom.runtime.execution.SubscriptionDispatcher;
import dev.portloom.runtime.execution.TimerDispatcher;
import dev.portloom.runtime.registry.HookRegistry;
import dev.portloom.runtime.registry.RouteRegistry;
import dev.portloom.runtime.registry.RouteRegistryBuilder;
import dev.portloom.runtime.support.DefaultUnitOfWork;
import dev.portloom.spec.model.DocumentBindingSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.SliceSpec;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Single-line deterministic test harness wiring in-memory relational/document stores,
 * outbox/inbox event bus, unified HTTP binding stubs, and a virtual {@link TestClock} that fires due FSM timers
 * synchronously on {@code clock().advance(...)}.
 */
public final class InMemoryTestHarness {

    private final TestClock clock;
    private final InMemoryOutboxAndEventBus eventBus;
    private final InMemoryInboxStore inboxStore;
    private final InMemoryTimerStore timerStore;
    private final InMemoryUpstreamStub upstreams;
    private final DefaultUnitOfWork unitOfWork;
    private final RouteRegistry registry;
    private final FlowExecutor flowExecutor;
    private final SubscriptionDispatcher subscriptionDispatcher;
    private final TimerDispatcher timerDispatcher;
    private final Map<String, InMemoryRelationalStore> relationalStores;

    private InMemoryTestHarness(
            TestClock clock,
            InMemoryOutboxAndEventBus eventBus,
            InMemoryInboxStore inboxStore,
            InMemoryTimerStore timerStore,
            InMemoryUpstreamStub upstreams,
            DefaultUnitOfWork unitOfWork,
            RouteRegistry registry,
            FlowExecutor flowExecutor,
            SubscriptionDispatcher subscriptionDispatcher,
            TimerDispatcher timerDispatcher,
            Map<String, InMemoryRelationalStore> relationalStores) {
        this.clock = clock;
        this.eventBus = eventBus;
        this.inboxStore = inboxStore;
        this.timerStore = timerStore;
        this.upstreams = upstreams;
        this.unitOfWork = unitOfWork;
        this.registry = registry;
        this.flowExecutor = flowExecutor;
        this.subscriptionDispatcher = subscriptionDispatcher;
        this.timerDispatcher = timerDispatcher;
        this.relationalStores = relationalStores;
    }

    public static InMemoryTestHarness create(
            PortloomDocument document,
            String basePackage,
            HookRegistry hooks) {
        TestClock clock = TestClock.fixedStart();
        InMemoryOutboxAndEventBus eventBus = new InMemoryOutboxAndEventBus();
        InMemoryInboxStore inboxStore = new InMemoryInboxStore();
        InMemoryTimerStore timerStore = new InMemoryTimerStore();
        InMemoryUpstreamStub upstreams = new InMemoryUpstreamStub();
        DefaultUnitOfWork uow = new DefaultUnitOfWork(eventBus, timerStore);

        RouteRegistryBuilder builder = RouteRegistry.builder(document, basePackage).hooks(hooks);
        Map<String, InMemoryRelationalStore> relStores = new LinkedHashMap<>();
        for (SliceSpec slice : document.extension().slices().values()) {
            if (slice.binding() instanceof RelationalBindingSpec rel) {
                List<String> children = new ArrayList<>(rel.children().keySet());
                InMemoryRelationalStore store = new InMemoryRelationalStore(slice.name(), rel.primaryKey(), children);
                builder.persistence(slice.name(), store);
                relStores.put(slice.name(), store);
            } else if (slice.binding() instanceof DocumentBindingSpec docSpec) {
                builder.persistence(slice.name(), new InMemoryDocumentStore(
                        slice.name(), docSpec.documentId(), null, docSpec.schemaVersion(), Map.of()));
            }
        }
        RouteRegistry registry = builder.build();
        FlowExecutor flowExecutor = new FlowExecutor(registry, uow, upstreams, clock);
        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(registry, flowExecutor, inboxStore, eventBus, uow);
        eventBus.attachDispatcher(dispatcher);
        TimerDispatcher timerDispatcher = new TimerDispatcher(timerStore, flowExecutor);
        clock.onAdvance(timerDispatcher::fireDueTimers);

        return new InMemoryTestHarness(
                clock, eventBus, inboxStore, timerStore, upstreams, uow,
                registry, flowExecutor, dispatcher, timerDispatcher, relStores);
    }

    public TestClock clock() {
        return clock;
    }

    public InMemoryOutboxAndEventBus eventBus() {
        return eventBus;
    }

    public InMemoryInboxStore inbox() {
        return inboxStore;
    }

    public InMemoryTimerStore timers() {
        return timerStore;
    }

    public InMemoryUpstreamStub upstreams() {
        return upstreams;
    }

    public DefaultUnitOfWork unitOfWork() {
        return unitOfWork;
    }

    public RouteRegistry registry() {
        return registry;
    }

    public FlowExecutor flows() {
        return flowExecutor;
    }

    public SubscriptionDispatcher subscriptions() {
        return subscriptionDispatcher;
    }

    public TimerDispatcher timerDispatcher() {
        return timerDispatcher;
    }

    public InMemoryRelationalStore relationalStore(String sliceName) {
        return relationalStores.get(sliceName);
    }
}
