package dev.portloom.runtime.mapper;

import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.lang.invoke.MethodType;
import java.lang.reflect.RecordComponent;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Caches {@link MethodHandle}s for Java 21 {@code record} canonical constructors and component accessors
 * so mapping and state updates run without repeated reflective lookups in the hot path.
 */
public final class RecordReflection {

    private static final ConcurrentHashMap<Class<?>, RecordMetadata> CACHE = new ConcurrentHashMap<>();
    private static final MethodHandles.Lookup LOOKUP = MethodHandles.lookup();

    private RecordReflection() {}

    public record ComponentMeta(String name, Class<?> type, int index, MethodHandle getter) {}

    public record RecordMetadata(
            Class<?> recordType,
            MethodHandle constructor,
            List<ComponentMeta> components,
            Map<String, ComponentMeta> byName) {

        public ComponentMeta component(String name) {
            return byName.get(name);
        }

        public Object readComponent(Object instance, String name) {
            ComponentMeta meta = byName.get(name);
            if (meta == null) {
                throw new IllegalArgumentException(
                        "Record " + recordType.getName() + " has no component '" + name + "'");
            }
            try {
                return meta.getter().invoke(instance);
            } catch (Throwable ex) {
                throw new IllegalStateException("Failed to read " + recordType.getSimpleName() + "." + name, ex);
            }
        }

        public Object construct(Object[] args) {
            try {
                return constructor.invokeWithArguments(args);
            } catch (Throwable ex) {
                throw new IllegalStateException("Failed to construct record " + recordType.getName(), ex);
            }
        }

        public Object withComponent(Object instance, String name, Object newValue) {
            ComponentMeta target = byName.get(name);
            if (target == null) {
                throw new IllegalArgumentException(
                        "Record " + recordType.getName() + " has no component '" + name + "'");
            }
            Object[] args = new Object[components.size()];
            for (int i = 0; i < components.size(); i++) {
                ComponentMeta meta = components.get(i);
                if (i == target.index()) {
                    args[i] = newValue;
                } else {
                    try {
                        args[i] = meta.getter().invoke(instance);
                    } catch (Throwable ex) {
                        throw new IllegalStateException("Failed to copy " + meta.name(), ex);
                    }
                }
            }
            return construct(args);
        }
    }

    public static RecordMetadata metadata(Class<?> recordType) {
        if (!recordType.isRecord()) {
            throw new IllegalArgumentException("Expected a Java record type, got: " + recordType.getName());
        }
        return CACHE.computeIfAbsent(recordType, RecordReflection::inspect);
    }

    private static RecordMetadata inspect(Class<?> recordType) {
        RecordComponent[] raw = recordType.getRecordComponents();
        Class<?>[] paramTypes = Arrays.stream(raw).map(RecordComponent::getType).toArray(Class<?>[]::new);
        try {
            MethodHandles.Lookup privateLookup = MethodHandles.privateLookupIn(recordType, LOOKUP);
            MethodHandle ctor = privateLookup.findConstructor(recordType, MethodType.methodType(void.class, paramTypes));
            Map<String, ComponentMeta> byName = new LinkedHashMap<>();
            ComponentMeta[] metas = new ComponentMeta[raw.length];
            for (int i = 0; i < raw.length; i++) {
                RecordComponent rc = raw[i];
                MethodHandle getter = privateLookup.unreflect(rc.getAccessor());
                ComponentMeta meta = new ComponentMeta(rc.getName(), rc.getType(), i, getter);
                metas[i] = meta;
                byName.put(rc.getName(), meta);
            }
            return new RecordMetadata(
                    recordType,
                    ctor,
                    List.of(metas),
                    Collections.unmodifiableMap(byName));
        } catch (ReflectiveOperationException ex) {
            throw new IllegalStateException("Failed to inspect record metadata for " + recordType.getName(), ex);
        }
    }
}
