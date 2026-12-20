package dev.portloom.runtime.registry;

import dev.portloom.runtime.mapper.RecordMapper;
import dev.portloom.runtime.spi.PersistencePort;
import dev.portloom.spec.model.FieldMappingRuleSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Fluent builder assembling and validating an immutable {@link RouteRegistry} at startup.
 */
public final class RouteRegistryBuilder {

    private final PortloomDocument document;
    private final String basePackage;
    private HookRegistry hooks = new HookRegistry();
    private final Map<String, Class<?>> modelClasses = new LinkedHashMap<>();
    private final Map<String, Class<?>> dtoClasses = new LinkedHashMap<>();
    private final Map<String, Class<?>> typeClasses = new LinkedHashMap<>();
    private final Map<String, PersistencePort> persistencePorts = new LinkedHashMap<>();
    private boolean validateHooks = true;
    private ClassLoader classLoader;

    RouteRegistryBuilder(PortloomDocument document, String basePackage) {
        this.document = Objects.requireNonNull(document, "document must not be null");
        this.basePackage = Objects.requireNonNull(basePackage, "basePackage must not be null");
        this.classLoader = Thread.currentThread().getContextClassLoader();
    }

    public RouteRegistryBuilder hooks(HookRegistry hooks) {
        this.hooks = Objects.requireNonNull(hooks, "hooks must not be null");
        return this;
    }

    public RouteRegistryBuilder modelClass(String sliceName, Class<?> modelClass) {
        modelClasses.put(sliceName, modelClass);
        return this;
    }

    public RouteRegistryBuilder dtoClass(String schemaName, Class<?> dtoClass) {
        dtoClasses.put(schemaName, dtoClass);
        return this;
    }

    public RouteRegistryBuilder typeClass(String typeName, Class<?> typeClass) {
        typeClasses.put(typeName, typeClass);
        return this;
    }

    public RouteRegistryBuilder persistence(String sliceName, PersistencePort port) {
        persistencePorts.put(sliceName, port);
        return this;
    }

    public RouteRegistryBuilder classLoader(ClassLoader classLoader) {
        this.classLoader = classLoader;
        return this;
    }

    public RouteRegistryBuilder validateHooks(boolean validateHooks) {
        this.validateHooks = validateHooks;
        return this;
    }

    public RouteRegistry build() {
        if (validateHooks) {
            hooks.validateAgainst(document);
        }
        autoResolveClasses();

        Map<String, Map<String, FlowDefinitionSpec>> expanded = new LinkedHashMap<>();
        Map<String, RecordMapper> wireMappers = new LinkedHashMap<>();
        for (SliceSpec slice : document.extension().slices().values()) {
            expanded.put(slice.name(), CrudTemplateExpander.expand(slice, document.extension().templates()));
            wireMappers.put(slice.name(), new RecordMapper(
                    slice.model().map(),
                    hooks.converters(),
                    Map.of(),
                    serverOwnedFields(slice)));
        }

        List<ResolvedHttpRoute> routes = new ArrayList<>();
        for (var pathOp : document.pathOperations()) {
            routes.add(RouteRegistry.buildHttpRoute(document, pathOp, dtoClasses, modelClasses, wireMappers, expanded));
        }
        return new RouteRegistry(
                document, basePackage, hooks, modelClasses, dtoClasses, typeClasses,
                persistencePorts, expanded, wireMappers, routes);
    }

    public static Set<String> serverOwnedFields(SliceSpec slice) {
        if (slice == null || slice.isRemoteHttpSlice()) {
            return Set.of();
        }
        Set<String> owned = new LinkedHashSet<>();
        if (slice.key() != null && !slice.key().isBlank()) {
            owned.add(slice.key());
        }
        if (slice.state() != null && slice.state().field() != null && !slice.state().field().isBlank()) {
            owned.add(slice.state().field());
        }
        if (slice.relationalBinding() != null) {
            if (slice.relationalBinding().primaryKey() != null && !slice.relationalBinding().primaryKey().isBlank()) {
                owned.add(slice.relationalBinding().primaryKey());
            }
            if (slice.relationalBinding().optimisticLockEnabled()
                    && slice.relationalBinding().optimisticLockColumn() != null
                    && !slice.relationalBinding().optimisticLockColumn().isBlank()) {
                owned.add(slice.relationalBinding().optimisticLockColumn());
            }
        }
        if (slice.documentBinding() != null
                && slice.documentBinding().documentId() != null
                && !slice.documentBinding().documentId().isBlank()) {
            owned.add(slice.documentBinding().documentId());
        }
        owned.add("version");
        for (String addField : slice.model().addFields().keySet()) {
            FieldMappingRuleSpec rule = slice.model().map().get(addField);
            boolean mappedFromWire = rule != null
                    && !rule.ignore()
                    && ((rule.from() != null && !rule.from().isBlank()) || rule.isBundle());
            if (!mappedFromWire || "tenantId".equals(addField)) {
                owned.add(addField);
            }
        }
        return Set.copyOf(owned);
    }

    private void autoResolveClasses() {
        for (SliceSpec slice : document.extension().slices().values()) {
            modelClasses.computeIfAbsent(slice.name(), name ->
                    tryLoadClass(basePackage + ".model." + toPascal(name)));
        }
        for (String schemaName : document.componentSchemas().keySet()) {
            dtoClasses.computeIfAbsent(schemaName, name ->
                    tryLoadClass(basePackage + ".dto." + toPascal(name)));
        }
        for (String typeName : document.extension().types().keySet()) {
            typeClasses.computeIfAbsent(typeName, name ->
                    tryLoadClass(basePackage + ".types." + toPascal(name)));
        }
    }

    private Class<?> tryLoadClass(String fqn) {
        try {
            return Class.forName(fqn, false, classLoader == null ? getClass().getClassLoader() : classLoader);
        } catch (ClassNotFoundException ignored) {
            return null;
        }
    }

    private static String toPascal(String raw) {
        StringBuilder out = new StringBuilder();
        boolean upper = true;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c == '-' || c == '_' || c == '.') {
                upper = true;
            } else if (upper) {
                out.append(Character.toUpperCase(c));
                upper = false;
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }
}
