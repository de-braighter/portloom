package dev.portloom.runtime.registry;

import dev.portloom.core.search.SortCriteria;
import dev.portloom.runtime.mapper.RecordMapper;
import dev.portloom.runtime.spi.PersistencePort;
import dev.portloom.spec.model.CommitMode;
import dev.portloom.spec.model.FilterRuleSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowRef;
import dev.portloom.spec.model.PathOperationSpec;
import dev.portloom.spec.model.PortableSchema;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Immutable validated startup registry unifying slices, desugared flows, bound HTTP routes,
 * domain/DTO/type classes, hook registry, and persistence ports.
 */
public final class RouteRegistry {

    private final PortloomDocument document;
    private final String basePackage;
    private final HookRegistry hooks;
    private final Map<String, Class<?>> modelClasses;
    private final Map<String, Class<?>> dtoClasses;
    private final Map<String, Class<?>> typeClasses;
    private final Map<String, PersistencePort> persistencePorts;
    private final Map<String, Map<String, FlowDefinitionSpec>> expandedFlows;
    private final Map<String, RecordMapper> sliceWireMappers;
    private final List<ResolvedHttpRoute> httpRoutes;
    private final Map<FlowRef, String> operationIdByFlow;

    RouteRegistry(
            PortloomDocument document,
            String basePackage,
            HookRegistry hooks,
            Map<String, Class<?>> modelClasses,
            Map<String, Class<?>> dtoClasses,
            Map<String, Class<?>> typeClasses,
            Map<String, PersistencePort> persistencePorts,
            Map<String, Map<String, FlowDefinitionSpec>> expandedFlows,
            Map<String, RecordMapper> sliceWireMappers,
            List<ResolvedHttpRoute> httpRoutes) {
        this.document = document;
        this.basePackage = basePackage;
        this.hooks = hooks;
        this.modelClasses = Collections.unmodifiableMap(new LinkedHashMap<>(modelClasses));
        this.dtoClasses = Collections.unmodifiableMap(new LinkedHashMap<>(dtoClasses));
        this.typeClasses = Collections.unmodifiableMap(new LinkedHashMap<>(typeClasses));
        this.persistencePorts = Collections.unmodifiableMap(new LinkedHashMap<>(persistencePorts));
        this.expandedFlows = Collections.unmodifiableMap(new LinkedHashMap<>(expandedFlows));
        this.sliceWireMappers = Collections.unmodifiableMap(new LinkedHashMap<>(sliceWireMappers));
        this.httpRoutes = List.copyOf(httpRoutes);

        Map<FlowRef, String> opByFlow = new LinkedHashMap<>();
        for (ResolvedHttpRoute route : this.httpRoutes) {
            if (route.binding().flow() != null && route.operationId() != null) {
                opByFlow.putIfAbsent(route.binding().flow(), route.operationId());
            }
        }
        this.operationIdByFlow = Collections.unmodifiableMap(opByFlow);
    }

    public static RouteRegistryBuilder builder(PortloomDocument document, String basePackage) {
        return new RouteRegistryBuilder(document, basePackage);
    }

    public PortloomDocument document() {
        return document;
    }

    public String basePackage() {
        return basePackage;
    }

    public HookRegistry hooks() {
        return hooks;
    }

    public SliceSpec slice(String sliceName) {
        SliceSpec spec = document.extension().slices().get(sliceName);
        if (spec == null) {
            throw new IllegalArgumentException("Unknown slice: " + sliceName);
        }
        return spec;
    }

    public FlowDefinitionSpec flow(FlowRef flowRef) {
        Map<String, FlowDefinitionSpec> sliceFlows = expandedFlows.get(flowRef.slice());
        FlowDefinitionSpec spec = sliceFlows == null ? null : sliceFlows.get(flowRef.flow());
        if (spec == null) {
            throw new IllegalArgumentException("Unknown flow: " + flowRef);
        }
        return spec;
    }

    public Class<?> modelClass(String sliceName) {
        return modelClasses.get(sliceName);
    }

    public Class<?> dtoClass(String schemaNameOrRef) {
        String name = PortloomDocument.extractSchemaName(schemaNameOrRef);
        return dtoClasses.get(name);
    }

    public Class<?> typeClass(String typeNameOrRef) {
        String name = PortloomDocument.extractSchemaName(typeNameOrRef);
        return typeClasses.get(name);
    }

    public Class<?> resolveSlotClass(SliceSpec targetSlice) {
        if (targetSlice.model().isUnmodifiedTypeAlias()) {
            Class<?> typeCls = typeClass(targetSlice.model().fromSchema());
            if (typeCls != null) {
                return typeCls;
            }
        }
        return modelClass(targetSlice.name());
    }

    public boolean hasPersistence(String sliceName) {
        return persistencePorts.containsKey(sliceName);
    }

    public PersistencePort persistence(String sliceName) {
        PersistencePort port = persistencePorts.get(sliceName);
        if (port == null) {
            throw new IllegalStateException("No PersistencePort configured for slice '" + sliceName + "'");
        }
        return port;
    }

    public RecordMapper wireMapper(String sliceName) {
        return sliceWireMappers.get(sliceName);
    }

    public List<ResolvedHttpRoute> httpRoutes() {
        return httpRoutes;
    }

    public Map<String, FlowDefinitionSpec> flowsForSlice(String sliceName) {
        return expandedFlows.getOrDefault(sliceName, Map.of());
    }

    /**
     * Returns flow names declared with {@code when.stateIn} containing {@code currentState}.
     */
    public List<String> allowedFlows(String sliceName, String currentState) {
        SliceSpec slice = slice(sliceName);
        if (slice.state() == null || currentState == null) {
            return List.of();
        }
        List<String> allowed = new ArrayList<>();
        for (FlowDefinitionSpec flow : expandedFlows.getOrDefault(sliceName, Map.of()).values()) {
            if (flow.hasStateIn() && flow.when().stateIn().contains(currentState)) {
                allowed.add(flow.name());
            }
        }
        return allowed;
    }

    /**
     * Maps allowed stateful flows to their exposed HTTP {@code operationId}s for UI {@code _allowedFlows}.
     */
    public List<String> allowedHttpOperationIds(String sliceName, List<String> allowedFlowNames) {
        List<String> opIds = new ArrayList<>();
        for (String flowName : allowedFlowNames) {
            String opId = operationIdByFlow.get(new FlowRef(sliceName, flowName));
            if (opId != null) {
                opIds.add(opId);
            }
        }
        return opIds;
    }

    /**
     * Maps blocked stateful flows (flowName -&gt; reason) to their exposed HTTP {@code operationId}s for UI {@code _blockedFlows}.
     */
    public Map<String, String> blockedHttpOperationIds(String sliceName, Map<String, String> blockedByFlowName) {
        if (blockedByFlowName == null || blockedByFlowName.isEmpty()) {
            return Map.of();
        }
        Map<String, String> byOpId = new LinkedHashMap<>();
        for (Map.Entry<String, String> entry : blockedByFlowName.entrySet()) {
            String opId = operationIdByFlow.get(new FlowRef(sliceName, entry.getKey()));
            if (opId != null && entry.getValue() != null && !entry.getValue().isBlank()) {
                byOpId.put(opId, entry.getValue());
            }
        }
        return byOpId;
    }

    static ResolvedHttpRoute buildHttpRoute(
            PortloomDocument doc,
            PathOperationSpec pathOp,
            Map<String, Class<?>> dtoClasses,
            Map<String, Class<?>> modelClasses,
            Map<String, RecordMapper> sliceWireMappers,
            Map<String, Map<String, FlowDefinitionSpec>> expandedFlows) {
        String reqName = PortloomDocument.extractSchemaName(pathOp.requestSchemaRef());
        String resName = PortloomDocument.extractSchemaName(pathOp.responseSchemaRef());
        Class<?> reqClass = reqName == null ? null : dtoClasses.get(reqName);
        Class<?> resClass = resName == null ? null : dtoClasses.get(resName);
        boolean asymmetric = reqName != null && resName != null && !reqName.equals(resName);

        Map<String, FilterRuleSpec> filters = new LinkedHashMap<>();
        if (reqName != null) {
            PortableSchema reqSchema = doc.componentSchemas().get(reqName);
            if (reqSchema != null) {
                reqSchema.properties().forEach((propName, propSchema) -> {
                    var ext = reqSchema.propertyExtensions().get(propName);
                    if (ext != null && ext.filter() != null) {
                        filters.put(propName, ext.filter());
                    } else {
                        filters.put(propName, new FilterRuleSpec(propName, "eq", null));
                    }
                });
            }
        }

        SortCriteria defaultSort = null;
        if (pathOp.binding().defaultSort() != null) {
            defaultSort = new SortCriteria(
                    pathOp.binding().defaultSort().field(),
                    pathOp.binding().defaultSort().direction());
        }
        FlowRef flowRef = pathOp.binding().flow();
        String sliceName = flowRef.slice();
        FlowDefinitionSpec flow = expandedFlows.getOrDefault(sliceName, Map.of()).get(flowRef.flow());
        boolean searchRoute = "search".equals(flowRef.flow())
                && flow != null
                && !flow.isDecisionFlow()
                && flow.effectiveOutcome().commit() == CommitMode.NONE;

        return new ResolvedHttpRoute(
                pathOp.path(),
                pathOp.method(),
                pathOp.operationId(),
                pathOp.binding(),
                reqClass,
                resClass,
                modelClasses.get(sliceName),
                asymmetric,
                searchRoute,
                pathOp.successStatus(),
                sliceWireMappers.get(sliceName),
                filters,
                pathOp.binding().maxPageSize(),
                defaultSort);
    }
}
