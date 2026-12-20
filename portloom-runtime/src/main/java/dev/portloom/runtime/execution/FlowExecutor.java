package dev.portloom.runtime.execution;

import dev.portloom.core.exception.InvalidStateDomainException;
import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.exception.ResourceNotFoundException;
import dev.portloom.core.exception.TenantClaimRequiredException;
import dev.portloom.core.model.EventEnvelope;
import dev.portloom.core.model.Versioned;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.PaginationSlice;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.runtime.mapper.FieldAccessor;
import dev.portloom.runtime.mapper.RecordMapper;
import dev.portloom.runtime.mapper.RecordReflection;
import dev.portloom.runtime.registry.RouteRegistry;
import dev.portloom.runtime.spi.HttpBindingInvoker;
import dev.portloom.runtime.spi.PersistencePort;
import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.UnitOfWork;
import dev.portloom.spec.model.CommitMode;
import dev.portloom.spec.model.EmitStepSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.FlowRef;
import dev.portloom.spec.model.HttpBindingSpec;
import dev.portloom.spec.model.LoadStepSpec;
import dev.portloom.spec.model.PortableSchema;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.ProjectionSpec;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.model.SliceStateSpec;
import dev.portloom.spec.model.TimerTriggerSpec;

import java.lang.invoke.MethodHandle;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * Unified 5-step declarative Flow &amp; FSM Micro-Kernel executing EVERY HTTP route,
 * CRUD preset, remote HTTP binding, RPC call, async message trigger, and state timer
 * through a single {@link #executeFlow} path ({@code when -> load -> decide/outcome -> commit -> emit}).
 */
public final class FlowExecutor {

    private final RouteRegistry registry;
    private final UnitOfWork unitOfWork;
    private final HttpBindingInvoker httpBindingInvoker;
    private final Clock clock;

    public FlowExecutor(
            RouteRegistry registry,
            UnitOfWork unitOfWork,
            HttpBindingInvoker httpBindingInvoker,
            Clock clock) {
        this.registry = registry;
        this.unitOfWork = unitOfWork;
        this.httpBindingInvoker = httpBindingInvoker == null ? HttpBindingInvoker.unsupported() : httpBindingInvoker;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    public FlowResult executeFlow(
            String sliceName,
            String flowName,
            Object keyOrNull,
            Object inputDtoOrDomain,
            ExecutionContext context) {
        return executeFlow(new FlowRef(sliceName, flowName), keyOrNull, inputDtoOrDomain, context);
    }

    public FlowResult executeFlow(
            FlowRef flowRef,
            Object keyOrNull,
            Object inputDtoOrDomain,
            ExecutionContext context) {
        SliceSpec slice = registry.slice(flowRef.slice());
        FlowDefinitionSpec flow = registry.flow(flowRef);
        ExecutionContext ctx = context == null ? ExecutionContext.system() : context;

        // Remote HTTP binding slice (both resource reads/searches and RPC ops)
        if (slice.httpBinding() != null) {
            return executeHttpBindingFlow(slice, flow, keyOrNull, inputDtoOrDomain, ctx, true);
        }

        if (ctx.securityEnabled() && hasTenantIsolation(slice)) {
            requireTenantClaim(slice, ctx);
        }

        // Local search flow
        if (isPureSearchFlow(flow)) {
            SearchRequest request = inputDtoOrDomain instanceof SearchRequest sr
                    ? sr
                    : new SearchRequest(FilterExpression.empty(), PaginationSlice.firstPage(20), List.of());
            request = applyTenantFilterIfPresent(slice, request, ctx);
            SearchResponse<Versioned<Object>> page = registry.persistence(slice.name()).search(request);
            return new FlowResult(page, 0L, List.of(), List.of());
        }

        // Local read flow
        if (isPureReadFlow(flow)) {
            Object coercedId = coerceId(slice.name(), slice.key(), keyOrNull);
            Versioned<Object> versioned = registry.persistence(slice.name()).readVersioned(coercedId)
                    .orElseThrow(() -> new ResourceNotFoundException(slice.name(), coercedId));
            enforceTenantAccess(slice, coercedId, versioned.value(), ctx);
            unitOfWork.recordVersion(slice.name(), coercedId, versioned.version());
            runGuards(flow.guards(), versioned.value());
            FlowAvailability avail = evaluateFlowAvailability(slice, versioned.value());
            return new FlowResult(versioned.value(), versioned.version(), avail.allowed(), avail.blocked(), List.of());
        }

        // Creation flow (new aggregate insert / stateful initial creation)
        if (flow.isCreationFlow(slice.state()) || (keyOrNull == null && flow.effectiveOutcome().commit() == CommitMode.INSERT)) {
            return executeCreationFlow(slice, flow, inputDtoOrDomain, ctx);
        }

        // Existing aggregate mutation / stateful transition / stateless flow
        return executeExistingOrStatelessFlow(slice, flow, keyOrNull, inputDtoOrDomain, ctx);
    }

    private FlowResult executeHttpBindingFlow(
            SliceSpec slice,
            FlowDefinitionSpec flow,
            Object keyOrNull,
            Object inputDtoOrDomain,
            ExecutionContext ctx,
            boolean required) {
        HttpBindingSpec binding = slice.httpBinding();
        HttpBindingSpec.HttpOpSpec op = binding.ops().get(flow.name());
        if (op == null) {
            throw new IllegalStateException("HTTP binding slice '" + slice.name()
                    + "' does not define op '" + flow.name() + "'");
        }
        Object requestPayload = mapHttpRequest(op.request(), inputDtoOrDomain);
        String idempotencyKey = resolveIdempotencyKey(op, inputDtoOrDomain, keyOrNull);
        Class<?> slotClass = registry.resolveSlotClass(slice);
        Class<?> expectedResponseType = "search".equals(flow.name()) ? null : resolveHttpResponseClass(op, slotClass);

        Optional<Object> rawResult = httpBindingInvoker.invoke(
                slice.name(), flow.name(), binding, op, keyOrNull, requestPayload, idempotencyKey, expectedResponseType, ctx);
        if (rawResult.isEmpty()) {
            if (required) {
                throw new ResourceNotFoundException(slice.name(), keyOrNull == null ? flow.name() : keyOrNull);
            }
            return new FlowResult(Optional.empty(), 0L, List.of(), List.of());
        }

        Object value = rawResult.get();
        if ("search".equals(flow.name()) && !(value instanceof SearchResponse<?>) && value instanceof Map<?, ?> pageMap
                && pageMap.get("items") instanceof List<?> rawItems) {
            RecordMapper itemMapper = new RecordMapper(slice.model().map(), registry.hooks().converters(), Map.of());
            List<Object> mappedItems = new ArrayList<>(rawItems.size());
            for (Object rawItem : rawItems) {
                if (slotClass != null && rawItem != null && !slotClass.isInstance(rawItem)
                        && (rawItem.getClass().isRecord() || rawItem instanceof Map<?, ?>)) {
                    mappedItems.add(itemMapper.mapForward(rawItem, slotClass, Map.of()));
                } else {
                    mappedItems.add(rawItem);
                }
            }
            int page = pageMap.get("page") instanceof Number n ? n.intValue() : 0;
            int size = pageMap.get("size") instanceof Number n ? n.intValue() : Math.max(1, mappedItems.size());
            long total = pageMap.get("totalElements") instanceof Number n ? n.longValue() : mappedItems.size();
            value = new SearchResponse<>(mappedItems, page, size, total);
        } else if (!(value instanceof SearchResponse<?>) && slotClass != null && !slotClass.isInstance(value)
                && (value.getClass().isRecord() || value instanceof Map<?, ?>)) {
            value = new RecordMapper(slice.model().map(), registry.hooks().converters(), Map.of())
                    .mapForward(value, slotClass, Map.of());
        }
        runGuards(flow.guards(), value);
        return new FlowResult(value, 0L, List.of(), List.of());
    }

    private FlowResult executeCreationFlow(
            SliceSpec slice,
            FlowDefinitionSpec flow,
            Object inputDtoOrDomain,
            ExecutionContext ctx) {
        SliceStateSpec stateSpec = slice.state();
        Class<?> modelClass = registry.modelClass(slice.name());
        Map<String, Object> defaults = new LinkedHashMap<>();
        defaults.put(slice.key(), UUID.randomUUID());
        if (stateSpec != null) {
            String initial = flow.effectiveOutcome().toState() != null
                    ? flow.effectiveOutcome().toState()
                    : stateSpec.initial();
            defaults.put(stateSpec.field(), initial);
        }
        if (hasTenantIsolation(slice)) {
            if (ctx.securityEnabled()) {
                defaults.put("tenantId", requireTenantClaim(slice, ctx));
            } else {
                Object actor = ctx.actor() != null ? ctx.actor() : registry.hooks().currentActor();
                Object tenantId = actor == null ? null : tryRead(actor, "tenantId");
                if (tenantId != null && !tenantId.toString().isBlank()) {
                    defaults.put("tenantId", tenantId);
                } else {
                    defaults.put("tenantId", new UUID(0L, 0L));
                }
            }
        }

        Object aggregate = registry.wireMapper(slice.name()).mapForward(inputDtoOrDomain, modelClass, defaults);

        // Step 1: Parallel Virtual-Thread loads
        Map<String, Object> loadedSlots = executeLoadsConcurrently(slice, aggregate, flow.load(), ctx);

        // Step 2: Guards
        runGuards(flow.guards(), aggregate);

        // Step 3: Decide / direct outcome
        OutcomeResolution resolution = resolveOutcome(flow, aggregate, loadedSlots);
        Object next = resolution.aggregate();
        if (stateSpec != null && resolution.targetState() != null) {
            next = FieldAccessor.withField(next, stateSpec.field(), resolution.targetState());
        }
        final Object toCommit = next;

        // Steps 4 & 5: Atomic commit + timer arm + outbox emit
        return unitOfWork.execute(() -> {
            Versioned<Object> saved = resolution.commitMode() == CommitMode.NONE
                    ? new Versioned<>(toCommit, 0L)
                    : applyCommit(slice.name(), resolution.commitMode(), toCommit, null);
            Object id = FieldAccessor.readPath(saved.value(), slice.key());
            unitOfWork.recordVersion(slice.name(), id, saved.version());
            if (stateSpec != null && resolution.targetState() != null) {
                armTimersForState(slice, id, saved.value(), resolution.targetState());
            }
            List<EventEnvelope> events = stageEmits(saved.value(), resolution.emits(), ctx);
            FlowAvailability avail = evaluateFlowAvailability(slice, saved.value());
            return new FlowResult(saved.value(), saved.version(), avail.allowed(), avail.blocked(), events);
        });
    }

    private FlowResult executeExistingOrStatelessFlow(
            SliceSpec slice,
            FlowDefinitionSpec flow,
            Object keyOrNull,
            Object inputDtoOrDomain,
            ExecutionContext ctx) {
        SliceStateSpec stateSpec = slice.state();
        Versioned<Object> loaded = null;
        Object coercedId = null;
        Object current;
        String currentState = null;

        if (keyOrNull != null && registry.hasPersistence(slice.name())) {
            final Object lookupId = coerceId(slice.name(), slice.key(), keyOrNull);
            coercedId = lookupId;
            PersistencePort port = registry.persistence(slice.name());
            loaded = port.readVersioned(lookupId)
                    .orElseThrow(() -> new ResourceNotFoundException(slice.name(), lookupId));
            enforceTenantAccess(slice, lookupId, loaded.value(), ctx);
            if (ctx.ifMatchVersion().isPresent() && ctx.ifMatchVersion().getAsLong() != loaded.version()) {
                throw new OptimisticLockConflictException(
                        slice.name(), coercedId, ctx.ifMatchVersion().getAsLong(), loaded.version());
            }
            current = loaded.value();
            if (stateSpec != null) {
                currentState = String.valueOf(FieldAccessor.readPath(current, stateSpec.field()));
                if (flow.hasStateIn() && !flow.when().stateIn().contains(currentState)) {
                    throw new InvalidStateDomainException(slice.name(), flow.name(), currentState, flow.when().stateIn());
                }
            }
            Class<?> modelClass = registry.modelClass(slice.name());
            boolean isDirectPayloadUpdate = inputDtoOrDomain != null
                    && modelClass != null
                    && modelClass.isRecord()
                    && !flow.hasStateIn()
                    && !flow.isDecisionFlow()
                    && flow.effectiveOutcome().mutator() == null
                    && (flow.effectiveOutcome().commit() == CommitMode.UPDATE
                            || flow.effectiveOutcome().commit() == CommitMode.UPSERT);
            if (isDirectPayloadUpdate) {
                current = registry.wireMapper(slice.name())
                        .mapForward(inputDtoOrDomain, modelClass, extractRecordDefaults(current));
            }
        } else {
            Class<?> modelClass = registry.modelClass(slice.name());
            Map<String, Object> statelessDefaults = new LinkedHashMap<>();
            if (hasTenantIsolation(slice) && ctx.securityEnabled()) {
                statelessDefaults.put("tenantId", requireTenantClaim(slice, ctx));
            }
            current = (inputDtoOrDomain != null && modelClass != null && modelClass.isRecord())
                    ? registry.wireMapper(slice.name()).mapForward(inputDtoOrDomain, modelClass, statelessDefaults)
                    : inputDtoOrDomain;
            if (current != null && stateSpec != null) {
                Object rawState = tryRead(current, stateSpec.field());
                currentState = rawState == null ? null : String.valueOf(rawState);
                if (flow.hasStateIn() && !flow.when().stateIn().contains(currentState)) {
                    throw new InvalidStateDomainException(slice.name(), flow.name(), currentState, flow.when().stateIn());
                }
            }
        }

        // Step 1: Parallel Virtual-Thread loads
        Map<String, Object> loadedSlots = executeLoadsConcurrently(slice, current, flow.load(), ctx);

        // Step 2: Guards
        runGuards(flow.guards(), current);

        // Step 3: Decide / mutate
        OutcomeResolution resolution = resolveOutcome(flow, current, loadedSlots);
        Object next = resolution.aggregate();
        if (stateSpec != null && resolution.targetState() != null && next != null) {
            next = FieldAccessor.withField(next, stateSpec.field(), resolution.targetState());
        }

        final Versioned<Object> finalLoaded = loaded;
        final Object finalId = coercedId;
        final String finalCurrentState = currentState;
        final Object nextAggregate = next;
        final long expectedVersion = loaded == null ? 0L : loaded.version();

        // Steps 4 & 5: Atomic commit + timer cancel/arm + outbox emit
        return unitOfWork.execute(() -> {
            if (finalId != null && finalLoaded != null) {
                unitOfWork.recordVersion(slice.name(), finalId, finalLoaded.version());
            }
            Versioned<Object> saved;
            if (resolution.commitMode() == CommitMode.NONE) {
                saved = finalLoaded != null ? finalLoaded : new Versioned<>(nextAggregate, expectedVersion);
            } else {
                saved = applyCommit(slice.name(), resolution.commitMode(), nextAggregate, expectedVersion);
            }
            if (stateSpec != null && finalId != null && resolution.targetState() != null
                    && !resolution.targetState().equals(finalCurrentState)) {
                unitOfWork.stageTimerCancelOutsideState(slice.name(), finalId, resolution.targetState());
                armTimersForState(slice, finalId, saved.value(), resolution.targetState());
            }
            List<EventEnvelope> events = stageEmits(saved.value(), resolution.emits(), ctx);
            FlowAvailability avail = evaluateFlowAvailability(slice, saved.value());
            return new FlowResult(saved.value(), saved.version(), avail.allowed(), avail.blocked(), events);
        });
    }

    private record OutcomeResolution(
            Object aggregate,
            String targetState,
            CommitMode commitMode,
            List<EmitStepSpec> emits) {}

    private OutcomeResolution resolveOutcome(
            FlowDefinitionSpec flow,
            Object current,
            Map<String, Object> loadedSlots) {
        Object next = current;
        if (flow.isDecisionFlow()) {
            Object outcomeObj = invokeDecider(flow.decide(), current, loadedSlots);
            String outcomeKey = outcomeObj instanceof Enum<?> e ? e.name() : String.valueOf(outcomeObj);
            FlowOutcomeSpec branch = flow.on().get(outcomeKey);
            if (branch == null) {
                throw new IllegalStateException("Decider '" + flow.decide() + "' returned undeclared outcome '"
                        + outcomeKey + "' (declared: " + flow.on().keySet() + ")");
            }
            if (branch.mutator() != null) {
                next = invokeMutator(branch.mutator(), next);
            }
            return new OutcomeResolution(next, branch.toState(), branch.commit(), branch.emit());
        }
        FlowOutcomeSpec outcome = flow.effectiveOutcome();
        if (outcome.mutator() != null) {
            next = invokeMutator(outcome.mutator(), next);
        }
        return new OutcomeResolution(next, outcome.toState(), outcome.commit(), outcome.emit());
    }

    private Map<String, Object> executeLoadsConcurrently(
            SliceSpec sourceSlice,
            Object aggregate,
            Map<String, LoadStepSpec> loadSteps,
            ExecutionContext ctx) {
        if (loadSteps.isEmpty()) {
            return Map.of();
        }
        Map<String, Object> results = new LinkedHashMap<>();
        if (loadSteps.size() == 1) {
            LoadStepSpec single = loadSteps.values().iterator().next();
            results.put(single.slot(), executeSingleLoad(sourceSlice, aggregate, single, ctx));
            return results;
        }
        try (ExecutorService vtExecutor = Executors.newVirtualThreadPerTaskExecutor()) {
            Map<String, Future<Object>> futures = new LinkedHashMap<>();
            for (LoadStepSpec step : loadSteps.values()) {
                futures.put(step.slot(), vtExecutor.submit(() -> executeSingleLoad(sourceSlice, aggregate, step, ctx)));
            }
            for (Map.Entry<String, Future<Object>> entry : futures.entrySet()) {
                results.put(entry.getKey(), unwrapFuture(entry.getValue()));
            }
        }
        return results;
    }

    private Object executeSingleLoad(
            SliceSpec sourceSlice,
            Object aggregate,
            LoadStepSpec step,
            ExecutionContext ctx) {
        FlowRef callRef = step.call();
        SliceSpec target = registry.slice(callRef.slice());
        Object inputObj = aggregate;
        if (step.inputFrom() != null && !step.inputFrom().equals(sourceSlice.name())) {
            inputObj = FieldAccessor.readPath(aggregate, stripSlicePrefix(sourceSlice.name(), step.inputFrom()));
        }

        if (target.httpBinding() != null) {
            FlowDefinitionSpec targetFlow = registry.flow(callRef);
            Object keyForCall = (inputObj != null && !inputObj.getClass().isRecord() && !(inputObj instanceof Map<?, ?>))
                    ? inputObj
                    : null;
            FlowResult result = executeHttpBindingFlow(target, targetFlow, keyForCall, inputObj, ctx, step.required());
            if (result.value() instanceof Optional<?> opt) {
                return step.required() ? opt.orElseThrow(() -> new ResourceNotFoundException(target.name(), keyForCall)) : opt;
            }
            return step.required() ? result.value() : Optional.ofNullable(result.value());
        }

        Object coercedKey = coerceId(target.name(), target.key(), inputObj);
        Optional<Object> loaded = registry.persistence(target.name()).readVersioned(coercedKey).map(Versioned::value);
        if (loaded.isEmpty() && step.required()) {
            throw new ResourceNotFoundException(target.name(), coercedKey);
        }
        return step.required() ? loaded.orElseThrow() : loaded;
    }

    private Object mapHttpRequest(ProjectionSpec reqProjection, Object source) {
        if (source == null || source instanceof SearchRequest) {
            return source;
        }
        if (reqProjection == null || reqProjection.fromSchema() == null) {
            return source;
        }
        String ref = reqProjection.fromSchema();
        Class<?> dtoClass = registry.dtoClass(ref);
        if (dtoClass == null) {
            return source;
        }
        PortableSchema schema = registry.document().resolveSchemaRef(ref);
        RecordMapper mapper = new RecordMapper(
                reqProjection.map(),
                registry.hooks().converters(),
                RecordMapper.extractFrom(schema));
        return mapper.mapForward(source, dtoClass, Map.of());
    }

    private Class<?> resolveHttpResponseClass(HttpBindingSpec.HttpOpSpec op, Class<?> slotClass) {
        if (op.response() != null && op.response().fromSchema() != null) {
            Class<?> dtoClass = registry.dtoClass(op.response().fromSchema());
            if (dtoClass != null) {
                return dtoClass;
            }
        }
        return slotClass;
    }

    private static String resolveIdempotencyKey(
            HttpBindingSpec.HttpOpSpec op,
            Object inputDtoOrDomain,
            Object keyOrNull) {
        if (op.idempotencyKeyFrom() == null || op.idempotencyKeyFrom().isBlank()) {
            return null;
        }
        if (inputDtoOrDomain != null && (inputDtoOrDomain.getClass().isRecord() || inputDtoOrDomain instanceof Map<?, ?>)) {
            Object val = tryRead(inputDtoOrDomain, op.idempotencyKeyFrom());
            if (val != null) {
                return String.valueOf(val);
            }
        }
        return keyOrNull == null ? null : String.valueOf(keyOrNull);
    }

    private Versioned<Object> applyCommit(
            String sliceName,
            CommitMode mode,
            Object aggregate,
            Long expectedVersion) {
        PersistencePort port = registry.persistence(sliceName);
        return switch (mode) {
            case INSERT -> port.insert(aggregate);
            case UPDATE -> port.updateVersioned(aggregate, expectedVersion == null ? 0L : expectedVersion);
            case UPSERT -> port.upsert(aggregate);
            case DELETE -> {
                Object id = FieldAccessor.readPath(aggregate, registry.slice(sliceName).key());
                port.delete(id);
                yield new Versioned<>(aggregate, expectedVersion == null ? 0L : expectedVersion + 1);
            }
            case NONE -> new Versioned<>(aggregate, expectedVersion == null ? 0L : expectedVersion);
        };
    }

    private void armTimersForState(
            SliceSpec slice,
            Object aggregateId,
            Object aggregate,
            String state) {
        Instant now = clock.instant();
        for (TimerTriggerSpec timer : registry.document().extension().triggers().timers()) {
            if (timer.target() == null || timer.target().flow() == null
                    || !slice.name().equals(timer.target().flow().slice())) {
                continue;
            }
            if (!timer.inStates().contains(state)) {
                continue;
            }
            Instant dueAt;
            if (timer.after() != null) {
                dueAt = now.plus(timer.after());
            } else {
                Object fieldVal = FieldAccessor.readPath(aggregate, timer.atField());
                if (!(fieldVal instanceof Instant instant)) {
                    throw new IllegalStateException("Timer '" + timer.id() + "' atField '" + timer.atField()
                            + "' did not resolve to an Instant on slice '" + slice.name() + "'");
                }
                dueAt = instant;
            }
            unitOfWork.stageTimerArm(new ScheduledTimer(
                    UUID.randomUUID().toString(),
                    slice.name(),
                    aggregateId,
                    timer.id(),
                    timer.target().flow().flow(),
                    timer.inStates(),
                    dueAt,
                    timer.repeat() == null ? null : timer.repeat().every(),
                    timer.repeat() == null ? null : timer.repeat().maxOccurrences(),
                    0,
                    false,
                    false));
        }
    }

    private List<EventEnvelope> stageEmits(
            Object aggregate,
            List<EmitStepSpec> emits,
            ExecutionContext ctx) {
        if (emits.isEmpty()) {
            return List.of();
        }
        List<EventEnvelope> envelopes = new ArrayList<>(emits.size());
        Instant now = clock.instant();
        for (EmitStepSpec emit : emits) {
            Object payload = mapEventPayload(emit, aggregate);
            Object orderingKey = aggregate == null ? null : tryRead(aggregate, emit.orderingKeyFrom());
            EventEnvelope envelope = new EventEnvelope(
                    UUID.randomUUID().toString(),
                    emit.eventType(),
                    emit.channel(),
                    orderingKey == null ? null : orderingKey.toString(),
                    ctx.correlationId(),
                    ctx.traceparent(),
                    now,
                    payload);
            unitOfWork.stageEvent(envelope);
            envelopes.add(envelope);
        }
        return envelopes;
    }

    private Object mapEventPayload(EmitStepSpec emit, Object aggregate) {
        ProjectionSpec proj = emit.projection();
        if (proj == null || proj.fromSchema() == null || proj.fromSchema().isBlank() || aggregate == null) {
            return aggregate;
        }
        String schemaName = PortloomDocument.extractSchemaName(proj.fromSchema());
        Class<?> dtoClass = registry.dtoClass(schemaName);
        if (dtoClass == null) {
            return aggregate;
        }
        PortableSchema schema = registry.document().resolveSchemaRef(proj.fromSchema());
        RecordMapper mapper = new RecordMapper(
                proj.map(),
                registry.hooks().converters(),
                RecordMapper.extractFrom(schema));
        return mapper.mapForward(aggregate, dtoClass, Map.of());
    }

    private void runGuards(List<String> guardIds, Object aggregate) {
        if (guardIds == null) {
            return;
        }
        for (String guardId : guardIds) {
            registry.hooks().guard(guardId).check(aggregate);
        }
    }

    private Object invokeDecider(String hookId, Object aggregate, Map<String, Object> loadedSlots) {
        MethodHandle handle = registry.hooks().deciderHandle(hookId);
        List<Object> args = new ArrayList<>(1 + loadedSlots.size());
        args.add(aggregate);
        args.addAll(loadedSlots.values());
        try {
            return handle.invokeWithArguments(args);
        } catch (RuntimeException ex) {
            throw ex;
        } catch (Throwable ex) {
            throw new IllegalStateException("Decider hook '" + hookId + "' failed", ex);
        }
    }

    private Object invokeMutator(String hookId, Object aggregate) {
        MethodHandle handle = registry.hooks().mutatorHandle(hookId);
        try {
            return handle.invoke(aggregate);
        } catch (RuntimeException ex) {
            throw ex;
        } catch (Throwable ex) {
            throw new IllegalStateException("Mutator hook '" + hookId + "' failed", ex);
        }
    }

    private record FlowAvailability(List<String> allowed, Map<String, String> blocked) {}

    private FlowAvailability evaluateFlowAvailability(SliceSpec slice, Object aggregate) {
        if (slice.state() == null || aggregate == null) {
            return new FlowAvailability(List.of(), Map.of());
        }
        Object rawState = tryRead(aggregate, slice.state().field());
        String currentState = rawState == null ? null : String.valueOf(rawState);
        if (currentState == null) {
            return new FlowAvailability(List.of(), Map.of());
        }
        boolean isTerminal = slice.state().terminal().contains(currentState);
        List<String> allowed = new ArrayList<>();
        Map<String, String> blocked = new LinkedHashMap<>();

        for (FlowDefinitionSpec candidate : registry.flowsForSlice(slice.name()).values()) {
            if (!candidate.hasStateIn()) {
                continue;
            }
            if (candidate.when().stateIn().contains(currentState)) {
                String guardFailure = evaluateGuardsNonThrowing(candidate.guards(), aggregate);
                if (guardFailure == null) {
                    allowed.add(candidate.name());
                } else {
                    String reason = candidate.when().blockedReason() != null
                            ? candidate.when().blockedReason()
                            : guardFailure;
                    blocked.put(candidate.name(), reason);
                }
            } else if (!isTerminal && candidate.when().blockedReason() != null) {
                blocked.put(candidate.name(), candidate.when().blockedReason());
            }
        }
        return new FlowAvailability(allowed, blocked);
    }

    private String evaluateGuardsNonThrowing(List<String> guardIds, Object aggregate) {
        if (guardIds == null || guardIds.isEmpty()) {
            return null;
        }
        for (String guardId : guardIds) {
            if (!registry.hooks().hasGuard(guardId)) {
                continue;
            }
            try {
                registry.hooks().guard(guardId).check(aggregate);
            } catch (RuntimeException ex) {
                return (ex.getMessage() != null && !ex.getMessage().isBlank())
                        ? ex.getMessage()
                        : "Blocked by guard '" + guardId + "'";
            }
        }
        return null;
    }

    private Object coerceId(String sliceName, String keyField, Object rawId) {
        if (rawId == null) {
            return null;
        }
        Class<?> modelClass = registry.modelClass(sliceName);
        if (modelClass == null || !modelClass.isRecord()) {
            return rawId;
        }
        var comp = RecordReflection.metadata(modelClass).component(keyField);
        return comp == null ? rawId : RecordMapper.coerceScalar(rawId, comp.type());
    }

    private static boolean isPureSearchFlow(FlowDefinitionSpec flow) {
        return "search".equals(flow.name())
                && !flow.isDecisionFlow()
                && !flow.hasStateIn()
                && flow.effectiveOutcome().commit() == CommitMode.NONE
                && flow.effectiveOutcome().mutator() == null
                && flow.effectiveOutcome().toState() == null;
    }

    private static boolean isPureReadFlow(FlowDefinitionSpec flow) {
        return "read".equals(flow.name())
                && !flow.isDecisionFlow()
                && !flow.hasStateIn()
                && flow.load().isEmpty()
                && flow.effectiveOutcome().commit() == CommitMode.NONE
                && flow.effectiveOutcome().mutator() == null
                && flow.effectiveOutcome().toState() == null;
    }

    private SearchRequest applyTenantFilterIfPresent(SliceSpec slice, SearchRequest request, ExecutionContext ctx) {
        Class<?> modelClass = registry.modelClass(slice.name());
        if (modelClass == null || !modelClass.isRecord()) {
            return request;
        }
        RecordReflection.ComponentMeta tenantComp = RecordReflection.metadata(modelClass).component("tenantId");
        if (tenantComp == null) {
            return request;
        }
        final String actorTenantStr;
        if (ctx != null && ctx.securityEnabled() && hasTenantIsolation(slice)) {
            actorTenantStr = requireTenantClaim(slice, ctx);
        } else {
            if (ctx == null || ctx.actor() == null) {
                return request;
            }
            Object rawTenant = tryRead(ctx.actor(), "tenantId");
            if (rawTenant == null || rawTenant.toString().isBlank()) {
                return request;
            }
            actorTenantStr = rawTenant.toString().trim();
        }
        Object coercedTenant = RecordMapper.coerceScalar(actorTenantStr, tenantComp.type());
        List<FilterExpression> clauses = new ArrayList<>();
        clauses.add(request.filter());
        clauses.add(FilterExpression.isNull("tenantId", false));
        if (tenantComp.type() == String.class) {
            clauses.add(FilterExpression.neq("tenantId", ""));
        }
        clauses.add(FilterExpression.eq("tenantId", coercedTenant));
        FilterExpression combined = FilterExpression.and(clauses);
        return new SearchRequest(combined, request.pagination(), request.sort());
    }

    private void enforceTenantAccess(SliceSpec slice, Object id, Object entity, ExecutionContext ctx) {
        if (entity == null || !hasTenantIsolation(slice)) {
            return;
        }
        final String actorTenantStr;
        if (ctx != null && ctx.securityEnabled()) {
            actorTenantStr = requireTenantClaim(slice, ctx);
        } else {
            if (ctx == null || ctx.actor() == null) {
                return;
            }
            Object rawActorTenant = tryRead(ctx.actor(), "tenantId");
            if (rawActorTenant == null || rawActorTenant.toString().isBlank()) {
                return;
            }
            actorTenantStr = rawActorTenant.toString().trim();
        }
        Object rawEntityTenant = tryRead(entity, "tenantId");
        String entityTenantStr = rawEntityTenant == null ? "" : rawEntityTenant.toString().trim();
        if (entityTenantStr.isEmpty() || !actorTenantStr.equalsIgnoreCase(entityTenantStr)) {
            throw new ResourceNotFoundException(slice.name(), id);
        }
    }

    private static boolean hasTenantIsolation(SliceSpec slice) {
        return slice != null && slice.model().addFields().containsKey("tenantId");
    }

    private static String requireTenantClaim(SliceSpec slice, ExecutionContext ctx) {
        if (ctx == null || ctx.actor() == null) {
            throw new TenantClaimRequiredException(slice.name());
        }
        Object rawTenant = tryRead(ctx.actor(), "tenantId");
        String tenant = rawTenant == null ? "" : rawTenant.toString().trim();
        if (tenant.isEmpty()) {
            throw new TenantClaimRequiredException(slice.name());
        }
        return tenant;
    }

    private static Map<String, Object> extractRecordDefaults(Object recordInstance) {
        if (recordInstance == null || !recordInstance.getClass().isRecord()) {
            return Map.of();
        }
        RecordReflection.RecordMetadata meta = RecordReflection.metadata(recordInstance.getClass());
        Map<String, Object> values = new LinkedHashMap<>();
        for (RecordReflection.ComponentMeta comp : meta.components()) {
            values.put(comp.name(), meta.readComponent(recordInstance, comp.name()));
        }
        return values;
    }

    private static Object tryRead(Object instance, String field) {
        try {
            return FieldAccessor.readPath(instance, field);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static Object unwrapFuture(Future<Object> future) {
        try {
            return future.get();
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Interrupted during parallel Virtual-Thread load", ex);
        } catch (ExecutionException ex) {
            Throwable cause = ex.getCause();
            if (cause instanceof RuntimeException re) {
                throw re;
            }
            if (cause instanceof Error err) {
                throw err;
            }
            throw new IllegalStateException("Parallel Virtual-Thread load failed", cause);
        }
    }

    private static String stripSlicePrefix(String sliceName, String path) {
        String prefix = sliceName + ".";
        return path.startsWith(prefix) ? path.substring(prefix.length()) : path;
    }
}
