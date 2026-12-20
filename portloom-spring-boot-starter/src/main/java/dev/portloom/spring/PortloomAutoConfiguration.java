package dev.portloom.spring;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.portloom.core.model.EventEnvelope;
import dev.portloom.core.port.BiDirectionalConverter;
import dev.portloom.core.port.Guard;
import dev.portloom.runtime.execution.FlowExecutor;
import dev.portloom.runtime.execution.SubscriptionDispatcher;
import dev.portloom.runtime.execution.TimerDispatcher;
import dev.portloom.runtime.registry.HookRegistry;
import dev.portloom.runtime.registry.RouteRegistry;
import dev.portloom.runtime.registry.RouteRegistryBuilder;
import dev.portloom.runtime.spi.HttpBindingInvoker;
import dev.portloom.runtime.spi.InboxStore;
import dev.portloom.runtime.spi.OutboxMessage;
import dev.portloom.runtime.spi.OutboxStore;
import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.TimerStore;
import dev.portloom.runtime.spi.TransactionBoundary;
import dev.portloom.runtime.spi.UnitOfWork;
import dev.portloom.runtime.support.DefaultUnitOfWork;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.parser.PortloomSpecParser;
import dev.portloom.spec.validation.PortloomSpecValidator;
import dev.portloom.spec.validation.ValidationReport;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.ApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Condition;
import org.springframework.context.annotation.ConditionContext;
import org.springframework.context.annotation.Conditional;
import org.springframework.core.io.Resource;
import org.springframework.core.io.ResourceLoader;
import org.springframework.core.io.support.PathMatchingResourcePatternResolver;
import org.springframework.core.type.AnnotatedTypeMetadata;
import org.springframework.core.type.classreading.CachingMetadataReaderFactory;
import org.springframework.core.type.classreading.MetadataReader;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.servlet.function.RouterFunction;
import org.springframework.web.servlet.function.ServerResponse;

import java.io.IOException;
import java.lang.reflect.Constructor;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/**
 * Spring Boot 3 auto-configuration booting a validated 4-primitive {@link PortloomDocument},
 * discovering Spring-managed and pure Java delta hooks recursively under {@code portloom.base-package},
 * backing relational slices, outbox, inbox, and timers with atomic JDBC transactions when a
 * {@link JdbcClient} and {@link PlatformTransactionManager} are present, wiring {@link JdkHttpBindingInvoker},
 * and mounting unified WebMVC {@link RouterFunction}s.
 */
@AutoConfiguration
@EnableConfigurationProperties(PortloomProperties.class)
public class PortloomAutoConfiguration {

    private static final Logger LOG = LoggerFactory.getLogger(PortloomAutoConfiguration.class);
    static final String INSECURE_DEMO_WARNING =
            "PORTLOOM WARNING: security disabled (insecure demo mode) - all operations are anonymous and tenant isolation is off. Do not expose this process.";

    @Bean
    @ConditionalOnMissingBean
    public PortloomDocument portloomDocument(PortloomProperties properties, ResourceLoader resourceLoader) {
        String loc = properties.getSpecLocation();
        PortloomSpecParser parser = new PortloomSpecParser();
        PortloomDocument doc;
        if (loc.startsWith("classpath:")) {
            doc = parser.parseClasspath(loc.substring("classpath:".length()));
        } else {
            Resource resource = resourceLoader.getResource(loc);
            try {
                doc = parser.parseFile(Path.of(resource.getURI()));
            } catch (IOException ex) {
                throw new IllegalStateException("Failed to load Portloom spec from " + loc, ex);
            }
        }
        ValidationReport report = new PortloomSpecValidator().validate(doc);
        if (!report.isValid()) {
            throw new IllegalStateException("Portloom specification validation failed:"
                    + System.lineSeparator() + report.format());
        }
        return doc;
    }

    @Bean
    @ConditionalOnMissingBean
    public Clock portloomClock(PortloomProperties properties) {
        if (properties.getTestControl().isEnabled()) {
            return new MutableControlClock();
        }
        return Clock.systemUTC();
    }

    @Bean
    @ConditionalOnMissingBean
    public OutboxStore portloomOutboxStore(
            ObjectProvider<JdbcClient> jdbcClientProvider,
            ObjectMapper objectMapper,
            PortloomProperties properties) {
        JdbcClient jdbcClient = jdbcClientProvider.getIfAvailable();
        if (jdbcClient != null) {
            ensureInfrastructureSchema(jdbcClient, properties);
            return new JdbcOutboxStore(jdbcClient, objectMapper);
        }
        return new DefaultInMemoryOutboxStore();
    }

    @Bean
    @ConditionalOnMissingBean
    public InboxStore portloomInboxStore(
            ObjectProvider<JdbcClient> jdbcClientProvider,
            Clock clock,
            PortloomProperties properties) {
        JdbcClient jdbcClient = jdbcClientProvider.getIfAvailable();
        if (jdbcClient != null) {
            ensureInfrastructureSchema(jdbcClient, properties);
            return new JdbcInboxStore(jdbcClient, clock);
        }
        return new DefaultInMemoryInboxStore();
    }

    @Bean
    @ConditionalOnMissingBean
    public TimerStore portloomTimerStore(
            ObjectProvider<JdbcClient> jdbcClientProvider,
            PortloomProperties properties) {
        JdbcClient jdbcClient = jdbcClientProvider.getIfAvailable();
        if (jdbcClient != null) {
            ensureInfrastructureSchema(jdbcClient, properties);
            return new JdbcTimerStore(jdbcClient);
        }
        return new DefaultInMemoryTimerStore();
    }

    @Bean
    @ConditionalOnMissingBean
    public UnitOfWork portloomUnitOfWork(
            OutboxStore outboxStore,
            TimerStore timerStore,
            ObjectProvider<PlatformTransactionManager> txManagerProvider) {
        PlatformTransactionManager txManager = txManagerProvider.getIfAvailable();
        TransactionBoundary boundary = txManager == null
                ? TransactionBoundary.none()
                : new SpringTransactionBoundary(new TransactionTemplate(txManager));
        return new DefaultUnitOfWork(outboxStore, timerStore, boundary);
    }

    @Bean
    @ConditionalOnMissingBean
    public HttpBindingInvoker portloomHttpBindingInvoker(
            PortloomDocument document,
            PortloomProperties properties,
            ObjectMapper objectMapper) {
        return new JdkHttpBindingInvoker(document, properties, objectMapper);
    }

    @Bean
    @ConditionalOnMissingBean
    public HookRegistry portloomHookRegistry(
            PortloomProperties properties,
            ApplicationContext applicationContext) {
        HookRegistry registry = new HookRegistry();
        if (properties.getBasePackage() != null && !properties.getBasePackage().isBlank()) {
            discoverSpringManagedHooks(properties.getBasePackage(), applicationContext, registry);
            discoverPureJavaHooks(properties.getBasePackage(), applicationContext, registry);
        }
        return registry;
    }

    @Bean
    @ConditionalOnMissingBean
    public RouteRegistry portloomRouteRegistry(
            PortloomDocument document,
            PortloomProperties properties,
            HookRegistry hookRegistry,
            ObjectProvider<JdbcClient> jdbcClientProvider) {
        RouteRegistryBuilder builder = RouteRegistry.builder(document, properties.getBasePackage())
                .hooks(hookRegistry);
        JdbcClient jdbcClient = jdbcClientProvider.getIfAvailable();
        RouteRegistry preliminary = RouteRegistry.builder(document, properties.getBasePackage())
                .hooks(hookRegistry)
                .validateHooks(false)
                .build();
        if (jdbcClient != null) {
            ensureInfrastructureSchema(jdbcClient, properties);
            for (SliceSpec slice : document.extension().slices().values()) {
                if (slice.binding() instanceof RelationalBindingSpec rel) {
                    Class<?> modelClass = preliminary.modelClass(slice.name());
                    if (properties.isAutoCreateSchema() && modelClass != null) {
                        for (String ddl : SchemaDdlGenerator.generateStatements(rel, modelClass)) {
                            jdbcClient.sql(ddl).update();
                        }
                    }
                    if (modelClass != null) {
                        builder.persistence(slice.name(),
                                new SpringJdbcPersistenceAdapter(jdbcClient, slice.name(), rel, modelClass));
                    }
                }
            }
        }
        return builder.build();
    }

    @Bean
    @ConditionalOnMissingBean
    public FlowExecutor portloomFlowExecutor(
            RouteRegistry registry,
            UnitOfWork unitOfWork,
            HttpBindingInvoker httpBindingInvoker,
            Clock clock) {
        return new FlowExecutor(registry, unitOfWork, httpBindingInvoker, clock);
    }

    @Bean
    @ConditionalOnMissingBean
    public SubscriptionDispatcher portloomSubscriptionDispatcher(
            RouteRegistry registry,
            FlowExecutor flowExecutor,
            InboxStore inboxStore,
            OutboxStore outboxStore,
            UnitOfWork unitOfWork) {
        return new SubscriptionDispatcher(registry, flowExecutor, inboxStore, outboxStore, unitOfWork);
    }

    @Bean
    @ConditionalOnMissingBean
    public TimerDispatcher portloomTimerDispatcher(TimerStore timerStore, FlowExecutor flowExecutor) {
        return new TimerDispatcher(timerStore, flowExecutor);
    }

    @Bean
    @ConditionalOnMissingBean
    public PortloomWireSecurityAndSchemaSupport portloomWireSecurityAndSchemaSupport(
            PortloomDocument document,
            PortloomProperties properties,
            ObjectMapper objectMapper) {
        if (!properties.getSecurity().isEnabled()) {
            LOG.warn(INSECURE_DEMO_WARNING);
        }
        return new PortloomWireSecurityAndSchemaSupport(
                document,
                properties.getSecurity(),
                objectMapper);
    }

    @Bean
    public RouterFunction<ServerResponse> portloomRouterFunction(
            RouteRegistry registry,
            FlowExecutor flowExecutor,
            ObjectMapper objectMapper,
            PortloomProperties properties,
            PortloomWireSecurityAndSchemaSupport wireSupport) {
        return new PortloomRouterFactory(registry, flowExecutor, objectMapper, properties.getOpenApiPath(), wireSupport).build();
    }

    @Bean
    @Conditional(BackgroundWorkerCondition.class)
    public PortloomBackgroundWorker portloomBackgroundWorker(
            OutboxStore outboxStore,
            SubscriptionDispatcher subscriptionDispatcher,
            TimerDispatcher timerDispatcher,
            Clock clock,
            PortloomProperties properties) {
        return new PortloomBackgroundWorker(
                outboxStore,
                subscriptionDispatcher,
                timerDispatcher,
                clock,
                properties.getBackgroundWorker().getPollIntervalMs());
    }

    @Bean
    @ConditionalOnProperty(prefix = "portloom.test-control", name = "enabled", havingValue = "true")
    public PortloomTestControlServer portloomTestControlServer(
            PortloomDocument document,
            Clock clock,
            OutboxStore outboxStore,
            InboxStore inboxStore,
            TimerStore timerStore,
            SubscriptionDispatcher subscriptionDispatcher,
            TimerDispatcher timerDispatcher,
            ObjectProvider<JdbcClient> jdbcClientProvider,
            ObjectMapper objectMapper,
            PortloomProperties properties) {
        Runnable inMemoryReset = () -> {
            if (outboxStore instanceof DefaultInMemoryOutboxStore memOut) {
                memOut.clear();
            }
            if (inboxStore instanceof DefaultInMemoryInboxStore memIn) {
                memIn.clear();
            }
            if (timerStore instanceof DefaultInMemoryTimerStore memTim) {
                memTim.clear();
            }
        };
        PortloomTestControlServer server = new PortloomTestControlServer(
                document,
                clock,
                outboxStore,
                inboxStore,
                timerStore,
                subscriptionDispatcher,
                timerDispatcher,
                jdbcClientProvider.getIfAvailable(),
                objectMapper,
                inMemoryReset);
        server.start(properties.getTestControl().getHost(), properties.getTestControl().getPort());
        return server;
    }

    private static void ensureInfrastructureSchema(JdbcClient jdbcClient, PortloomProperties properties) {
        if (!properties.isAutoCreateSchema()) {
            return;
        }
        for (String ddl : SchemaDdlGenerator.generateInfrastructureStatements()) {
            jdbcClient.sql(ddl).update();
        }
    }

    private void discoverSpringManagedHooks(
            String basePackage,
            ApplicationContext applicationContext,
            HookRegistry registry) {
        String hooksPrefix = basePackage + ".hooks.";
        for (String beanName : applicationContext.getBeanDefinitionNames()) {
            Class<?> beanType = applicationContext.getType(beanName);
            if (beanType == null) {
                continue;
            }
            for (Class<?> iface : beanType.getInterfaces()) {
                if (!iface.getName().startsWith(hooksPrefix)) {
                    continue;
                }
                Object bean = applicationContext.getBean(beanName);
                registerHookInstance(iface, bean, registry);
            }
        }
    }

    private void discoverPureJavaHooks(
            String basePackage,
            ApplicationContext applicationContext,
            HookRegistry registry) {
        String hooksPrefix = basePackage + ".hooks.";
        String pattern = "classpath*:" + basePackage.replace('.', '/') + "/**/*.class";
        try {
            PathMatchingResourcePatternResolver resolver = new PathMatchingResourcePatternResolver();
            CachingMetadataReaderFactory metadataFactory = new CachingMetadataReaderFactory(resolver);
            for (Resource resource : resolver.getResources(pattern)) {
                MetadataReader reader = metadataFactory.getMetadataReader(resource);
                String className = reader.getClassMetadata().getClassName();
                if (reader.getClassMetadata().isInterface() || reader.getClassMetadata().isAbstract()) {
                    continue;
                }
                registerIfHookImpl(className, hooksPrefix, applicationContext, registry);
            }
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to scan pure Java delta hooks under " + basePackage, ex);
        }
    }

    private void registerIfHookImpl(
            String className,
            String hooksPrefix,
            ApplicationContext applicationContext,
            HookRegistry registry) {
        try {
            Class<?> candidate = Class.forName(className);
            for (Class<?> iface : candidate.getInterfaces()) {
                if (!iface.getName().startsWith(hooksPrefix)) {
                    continue;
                }
                String simple = iface.getSimpleName();
                if (alreadyRegistered(iface, simple, registry)) {
                    continue;
                }
                Object instance = resolveFromContextOrInstantiate(candidate, applicationContext);
                registerHookInstance(iface, instance, registry);
            }
        } catch (ReflectiveOperationException ignored) {
            // Skip non-hook helper classes or classes without accessible no-arg constructor
        }
    }

    private static boolean alreadyRegistered(Class<?> iface, String simple, HookRegistry registry) {
        if (Guard.class.isAssignableFrom(iface)) {
            return registry.hasGuard(toKebabId(simple, "Guard"));
        }
        if (BiDirectionalConverter.class.isAssignableFrom(iface)) {
            return registry.hasConverter(toKebabId(simple, ""));
        }
        if (simple.endsWith("Decider")) {
            return registry.hasDecider(toKebabId(simple, "Decider"));
        }
        if (simple.endsWith("Mutator")) {
            return registry.hasMutator(toKebabId(simple, "Mutator"));
        }
        return false;
    }

    private static void registerHookInstance(Class<?> iface, Object instance, HookRegistry registry) {
        String simple = iface.getSimpleName();
        if (Guard.class.isAssignableFrom(iface)) {
            registry.registerGuardIfAbsent(toKebabId(simple, "Guard"), (Guard<?>) instance);
        } else if (BiDirectionalConverter.class.isAssignableFrom(iface)) {
            registry.registerConverterIfAbsent(toKebabId(simple, ""), (BiDirectionalConverter<?, ?>) instance);
        } else if (simple.endsWith("Decider")) {
            registry.registerDeciderIfAbsent(toKebabId(simple, "Decider"), instance);
        } else if (simple.endsWith("Mutator")) {
            registry.registerMutatorIfAbsent(toKebabId(simple, "Mutator"), instance);
        }
    }

    private static Object resolveFromContextOrInstantiate(
            Class<?> candidate,
            ApplicationContext applicationContext) throws ReflectiveOperationException {
        Map<String, ?> beans = applicationContext.getBeansOfType(candidate);
        if (!beans.isEmpty()) {
            return beans.values().iterator().next();
        }
        Constructor<?> ctor = candidate.getDeclaredConstructor();
        ctor.setAccessible(true);
        return ctor.newInstance();
    }

    static String toKebabId(String simpleName, String stripSuffix) {
        String trimmed = (!stripSuffix.isEmpty() && simpleName.endsWith(stripSuffix))
                ? simpleName.substring(0, simpleName.length() - stripSuffix.length())
                : simpleName;
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (Character.isUpperCase(ch) && i > 0) {
                out.append('-');
            }
            out.append(Character.toLowerCase(ch));
        }
        return out.toString().toLowerCase(Locale.ROOT);
    }

    private static final class SpringTransactionBoundary implements TransactionBoundary {
        private final TransactionTemplate template;

        private SpringTransactionBoundary(TransactionTemplate template) {
            this.template = template;
        }

        @Override
        public <T> T runInTransaction(Supplier<T> work) {
            return template.execute(status -> work.get());
        }
    }

    private static final class DefaultInMemoryOutboxStore implements OutboxStore {
        private final Map<String, OutboxMessage> messages = Collections.synchronizedMap(new LinkedHashMap<>());
        private final Map<String, List<EventEnvelope>> dlq = Collections.synchronizedMap(new LinkedHashMap<>());

        @Override
        public void append(EventEnvelope envelope) {
            messages.put(envelope.eventId(), new OutboxMessage(envelope, false, 0));
        }

        @Override
        public void appendDeadLetter(String deadLetterChannel, EventEnvelope envelope, String reason) {
            synchronized (dlq) {
                dlq.computeIfAbsent(deadLetterChannel, k -> new ArrayList<>()).add(envelope);
            }
        }

        @Override
        public List<OutboxMessage> pending() {
            synchronized (messages) {
                return messages.values().stream().filter(m -> !m.published()).toList();
            }
        }

        @Override
        public void markPublished(String eventId) {
            synchronized (messages) {
                OutboxMessage existing = messages.get(eventId);
                if (existing != null) {
                    messages.put(eventId, existing.markPublished());
                }
            }
        }

        @Override
        public List<EventEnvelope> allEvents() {
            synchronized (messages) {
                return messages.values().stream().map(OutboxMessage::envelope).toList();
            }
        }

        @Override
        public List<EventEnvelope> eventsOnChannel(String channel) {
            synchronized (messages) {
                return messages.values().stream()
                        .map(OutboxMessage::envelope)
                        .filter(e -> e.channel().equals(channel))
                        .toList();
            }
        }

        @Override
        public List<EventEnvelope> deadLetters(String channel) {
            synchronized (dlq) {
                return List.copyOf(dlq.getOrDefault(channel, List.of()));
            }
        }

        void clear() {
            messages.clear();
            dlq.clear();
        }
    }

    private static final class DefaultInMemoryInboxStore implements InboxStore {
        private final Set<String> seen = ConcurrentHashMap.newKeySet();

        @Override
        public boolean markIfAbsent(String subscriptionId, String idempotencyKey) {
            return seen.add(subscriptionId + "::" + idempotencyKey);
        }

        void clear() {
            seen.clear();
        }
    }

    private static final class DefaultInMemoryTimerStore implements TimerStore {
        private final Map<String, ScheduledTimer> timers = new LinkedHashMap<>();

        synchronized void clear() {
            timers.clear();
        }

        @Override
        public synchronized void arm(ScheduledTimer timer) {
            timers.put(timer.timerId(), timer);
        }

        @Override
        public synchronized void cancelTimersLeavingState(String sliceName, Object aggregateId, String newState) {
            timers.replaceAll((id, timer) -> (timer.isActive()
                    && timer.sliceName().equals(sliceName)
                    && timer.aggregateId().equals(aggregateId)
                    && !timer.inStates().contains(newState)) ? timer.cancel() : timer);
        }

        @Override
        public synchronized List<ScheduledTimer> findDue(Instant now) {
            return timers.values().stream().filter(t -> t.isActive() && !t.dueAt().isAfter(now)).toList();
        }

        @Override
        public synchronized void update(ScheduledTimer timer) {
            timers.put(timer.timerId(), timer);
        }

        @Override
        public synchronized List<ScheduledTimer> activeTimersFor(String sliceName, Object aggregateId) {
            return timers.values().stream()
                    .filter(t -> t.isActive() && t.sliceName().equals(sliceName) && t.aggregateId().equals(aggregateId))
                    .toList();
        }
    }

    static final class BackgroundWorkerCondition implements Condition {
        @Override
        public boolean matches(ConditionContext context, AnnotatedTypeMetadata metadata) {
            boolean workerEnabled = Boolean.parseBoolean(
                    context.getEnvironment().getProperty("portloom.background-worker.enabled", "false"));
            boolean testControlEnabled = Boolean.parseBoolean(
                    context.getEnvironment().getProperty("portloom.test-control.enabled", "false"));
            return workerEnabled && !testControlEnabled;
        }
    }

    public static final class PortloomBackgroundWorker implements DisposableBean {
        private final OutboxStore outboxStore;
        private final SubscriptionDispatcher subscriptionDispatcher;
        private final TimerDispatcher timerDispatcher;
        private final Clock clock;
        private final ScheduledExecutorService scheduler;

        public PortloomBackgroundWorker(
                OutboxStore outboxStore,
                SubscriptionDispatcher subscriptionDispatcher,
                TimerDispatcher timerDispatcher,
                Clock clock,
                long pollIntervalMs) {
            this.outboxStore = outboxStore;
            this.subscriptionDispatcher = subscriptionDispatcher;
            this.timerDispatcher = timerDispatcher;
            this.clock = clock;
            long interval = Math.max(10L, pollIntervalMs);
            this.scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, "portloom-background-worker");
                t.setDaemon(true);
                return t;
            });
            this.scheduler.scheduleWithFixedDelay(this::pollOnceSafely, interval, interval, TimeUnit.MILLISECONDS);
        }

        public void pollOnce() {
            int safety = 0;
            while (safety++ < 64) {
                List<OutboxMessage> pending = outboxStore.pending();
                if (pending.isEmpty()) {
                    break;
                }
                for (OutboxMessage msg : pending) {
                    outboxStore.markPublished(msg.envelope().eventId());
                    subscriptionDispatcher.dispatch(msg.envelope());
                }
            }
            timerDispatcher.fireDueTimers(clock.instant());
        }

        private void pollOnceSafely() {
            try {
                pollOnce();
            } catch (Throwable ex) {
                LOG.warn("Portloom background outbox/timer worker encountered an error", ex);
            }
        }

        @Override
        public void destroy() {
            scheduler.shutdownNow();
            try {
                scheduler.awaitTermination(2, TimeUnit.SECONDS);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
        }
    }
}
