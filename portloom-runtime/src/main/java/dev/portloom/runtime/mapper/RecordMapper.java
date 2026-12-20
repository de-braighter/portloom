package dev.portloom.runtime.mapper;

import dev.portloom.core.port.BiDirectionalConverter;
import dev.portloom.spec.model.FieldMappingRuleSpec;
import dev.portloom.spec.model.PortableSchema;

import java.lang.reflect.ParameterizedType;
import java.lang.reflect.RecordComponent;
import java.lang.reflect.Type;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Bidirectional declarative record mapper powered by cached {@link RecordReflection} {@code MethodHandle}s.
 * Supports:
 * <ul>
 *   <li>1:1 component matching (including nested records and {@code List<T>})</li>
 *   <li>{@code from} / {@code x-portloom.mapFrom} field renaming</li>
 *   <li>dotted value-object flattening</li>
 *   <li>multi-field {@code fields} bundles via typed {@link BiDirectionalConverter}</li>
 *   <li>{@code ignore}, {@code defaultValue}, and creation default overrides</li>
 * </ul>
 */
public final class RecordMapper {

    private final Map<String, FieldMappingRuleSpec> mappingRules;
    private final Map<String, BiDirectionalConverter<Object, Object>> converters;
    private final Map<String, String> targetMapFrom;
    private final Set<String> protectedFields;

    public RecordMapper(
            Map<String, FieldMappingRuleSpec> mappingRules,
            Map<String, BiDirectionalConverter<?, ?>> converters,
            Map<String, String> targetMapFrom) {
        this(mappingRules, converters, targetMapFrom, Set.of());
    }

    public RecordMapper(
            Map<String, FieldMappingRuleSpec> mappingRules,
            Map<String, BiDirectionalConverter<?, ?>> converters,
            Map<String, String> targetMapFrom,
            Set<String> protectedFields) {
        this.mappingRules = mappingRules == null ? Map.of() : Map.copyOf(mappingRules);
        Map<String, BiDirectionalConverter<Object, Object>> castConverters = new LinkedHashMap<>();
        if (converters != null) {
            converters.forEach((k, v) -> {
                @SuppressWarnings("unchecked")
                BiDirectionalConverter<Object, Object> cast = (BiDirectionalConverter<Object, Object>) v;
                castConverters.put(k, cast);
            });
        }
        this.converters = Map.copyOf(castConverters);
        this.targetMapFrom = targetMapFrom == null ? Map.of() : Map.copyOf(targetMapFrom);
        this.protectedFields = protectedFields == null ? Set.of() : Set.copyOf(protectedFields);
    }

    public static Map<String, String> extractFrom(PortableSchema targetSchema) {
        if (targetSchema == null) {
            return Map.of();
        }
        Map<String, String> result = new LinkedHashMap<>();
        targetSchema.propertyExtensions().forEach((propName, ext) -> {
            if (ext.from() != null && !ext.from().isBlank()) {
                result.put(propName, ext.from());
            }
        });
        return result;
    }

    /**
     * Forward mapping: e.g. Wire DTO -&gt; Domain Record (or Domain Record -&gt; Event DTO using {@code mapFrom}).
     */
    public <T> T mapForward(Object source, Class<T> targetClass, Map<String, Object> defaults) {
        return mapForward(source, targetClass, defaults, Set.of());
    }

    /**
     * Forward mapping dropping client-supplied values for {@code protectedFields} and {@code extraProtectedFields}
     * so server-owned aggregate identifiers, FSM states, version fields, and internal {@code addFields} cannot be spoofed.
     */
    public <T> T mapForward(
            Object source,
            Class<T> targetClass,
            Map<String, Object> defaults,
            Set<String> extraProtectedFields) {
        if (source == null) {
            return null;
        }
        boolean hasProtected = !protectedFields.isEmpty()
                || (extraProtectedFields != null && !extraProtectedFields.isEmpty());
        if (targetClass.isInstance(source) && (defaults == null || defaults.isEmpty()) && !hasProtected) {
            return targetClass.cast(source);
        }
        RecordReflection.RecordMetadata targetMeta = RecordReflection.metadata(targetClass);
        RecordComponent[] rawComponents = targetClass.getRecordComponents();
        Object[] args = new Object[targetMeta.components().size()];

        for (int i = 0; i < targetMeta.components().size(); i++) {
            RecordReflection.ComponentMeta comp = targetMeta.components().get(i);
            String name = comp.name();
            FieldMappingRuleSpec rule = mappingRules.get(name);
            boolean isProtected = protectedFields.contains(name)
                    || (extraProtectedFields != null && extraProtectedFields.contains(name));
            Object rawValue;
            if (isProtected || (rule != null && rule.ignore())) {
                rawValue = defaultValueFor(comp.type(), defaults, name, rule == null ? null : rule.defaultValue());
            } else if (rule != null && rule.isBundle() && rule.converterHook() != null) {
                rawValue = invokeBundleForward(source, rule);
            } else if (rule != null && rule.converterHook() != null) {
                Object srcField = readSourceField(source, rule.from() != null ? rule.from() : name);
                rawValue = converter(rule.converterHook()).toRight(srcField);
            } else {
                String sourcePath = resolveSourcePath(name, rule);
                Object fromSource = readSourceField(source, sourcePath);
                if (fromSource != null) {
                    rawValue = fromSource;
                } else {
                    rawValue = defaultValueFor(comp.type(), defaults, name, rule == null ? null : rule.defaultValue());
                }
            }
            args[i] = convertValue(rawValue, comp.type(), rawComponents[i].getGenericType());
        }
        return targetClass.cast(targetMeta.construct(args));
    }

    /**
     * Reverse mapping: e.g. Domain Record -&gt; Wire DTO (unflattening {@code fields} bundles via {@code toLeft}).
     */
    public <T> T mapReverse(Object domainSource, Class<T> wireClass) {
        if (domainSource == null) {
            return null;
        }
        if (wireClass.isInstance(domainSource)) {
            return wireClass.cast(domainSource);
        }
        Map<String, Object> expandedValues = new LinkedHashMap<>();
        mappingRules.forEach((domainField, rule) -> {
            if (rule.isBundle() && rule.converterHook() != null) {
                Object domainValue = FieldAccessor.readPath(domainSource, domainField);
                if (domainValue != null) {
                    Object bundle = converter(rule.converterHook()).toLeft(domainValue);
                    RecordReflection.RecordMetadata bundleMeta = RecordReflection.metadata(bundle.getClass());
                    List<String> wireFields = rule.fields();
                    for (int i = 0; i < wireFields.size(); i++) {
                        Object part = bundleMeta.readComponent(bundle, bundleMeta.components().get(i).name());
                        expandedValues.put(wireFields.get(i), part);
                    }
                }
            } else if (rule.converterHook() != null && rule.from() != null) {
                Object domainValue = FieldAccessor.readPath(domainSource, domainField);
                if (domainValue != null) {
                    expandedValues.put(rule.from(), converter(rule.converterHook()).toLeft(domainValue));
                }
            } else if (rule.from() != null) {
                expandedValues.put(rule.from(), FieldAccessor.readPath(domainSource, domainField));
            }
        });

        RecordReflection.RecordMetadata wireMeta = RecordReflection.metadata(wireClass);
        RecordComponent[] rawComponents = wireClass.getRecordComponents();
        Object[] args = new Object[wireMeta.components().size()];
        for (int i = 0; i < wireMeta.components().size(); i++) {
            RecordReflection.ComponentMeta comp = wireMeta.components().get(i);
            String wireName = comp.name();
            Object rawValue;
            if (expandedValues.containsKey(wireName)) {
                rawValue = expandedValues.get(wireName);
            } else if (targetMapFrom.containsKey(wireName)) {
                rawValue = FieldAccessor.readPath(domainSource, targetMapFrom.get(wireName));
            } else {
                rawValue = readSourceField(domainSource, wireName);
            }
            args[i] = convertValue(rawValue, comp.type(), rawComponents[i].getGenericType());
        }
        return wireClass.cast(wireMeta.construct(args));
    }

    private Object invokeBundleForward(Object source, FieldMappingRuleSpec rule) {
        BiDirectionalConverter<Object, Object> conv = converter(rule.converterHook());
        Class<?> bundleClass = resolveBundleType(conv.getClass());
        RecordReflection.RecordMetadata bundleMeta = RecordReflection.metadata(bundleClass);
        Object[] bundleArgs = new Object[rule.fields().size()];
        for (int i = 0; i < rule.fields().size(); i++) {
            Object raw = readSourceField(source, rule.fields().get(i));
            bundleArgs[i] = coerceScalar(raw, bundleMeta.components().get(i).type());
        }
        Object bundle = bundleMeta.construct(bundleArgs);
        return conv.toRight(bundle);
    }

    private Class<?> resolveBundleType(Class<?> converterClass) {
        for (Type iface : converterClass.getGenericInterfaces()) {
            if (iface instanceof Class<?> rawIface) {
                for (Type parent : rawIface.getGenericInterfaces()) {
                    if (parent instanceof ParameterizedType pt
                            && pt.getRawType().equals(BiDirectionalConverter.class)) {
                        return (Class<?>) pt.getActualTypeArguments()[0];
                    }
                }
                Class<?> nested = resolveBundleType(rawIface);
                if (nested != null) {
                    return nested;
                }
            } else if (iface instanceof ParameterizedType pt
                    && pt.getRawType().equals(BiDirectionalConverter.class)) {
                return (Class<?>) pt.getActualTypeArguments()[0];
            }
        }
        throw new IllegalStateException("Could not resolve BiDirectionalConverter bundle type on "
                + converterClass.getName());
    }

    private BiDirectionalConverter<Object, Object> converter(String hookId) {
        BiDirectionalConverter<Object, Object> conv = converters.get(hookId);
        if (conv == null) {
            throw new IllegalStateException("Converter hook '" + hookId + "' is not registered");
        }
        return conv;
    }

    private String resolveSourcePath(String targetName, FieldMappingRuleSpec rule) {
        if (rule != null && rule.from() != null) {
            return rule.from();
        }
        if (targetMapFrom.containsKey(targetName)) {
            return targetMapFrom.get(targetName);
        }
        return targetName;
    }

    private static Object readSourceField(Object source, String path) {
        if (source instanceof Map<?, ?> map) {
            if (map.containsKey(path)) {
                return map.get(path);
            }
            if (!path.contains(".")) {
                return null;
            }
        }
        if (source.getClass().isRecord() && !path.contains(".")) {
            RecordReflection.RecordMetadata meta = RecordReflection.metadata(source.getClass());
            if (meta.component(path) == null) {
                return null;
            }
            return meta.readComponent(source, path);
        }
        return FieldAccessor.readPath(source, path);
    }

    private static Object defaultValueFor(
            Class<?> targetType,
            Map<String, Object> defaults,
            String fieldName,
            Object ruleDefault) {
        if (defaults != null && defaults.containsKey(fieldName)) {
            return defaults.get(fieldName);
        }
        if (ruleDefault != null) {
            return ruleDefault;
        }
        return defaultPrimitiveValue(targetType);
    }

    private static Object convertValue(Object value, Class<?> targetType, Type genericType) {
        if (value == null) {
            return defaultPrimitiveValue(targetType);
        }
        if (targetType.isInstance(value) && !(value instanceof List<?>)) {
            return value;
        }
        if (List.class.isAssignableFrom(targetType) && value instanceof List<?> sourceList) {
            Class<?> itemType = extractListItemType(genericType);
            if (itemType == null || itemType == Object.class) {
                return List.copyOf(sourceList);
            }
            List<Object> converted = new ArrayList<>(sourceList.size());
            for (Object item : sourceList) {
                converted.add(convertValue(item, itemType, itemType));
            }
            return List.copyOf(converted);
        }
        if (targetType.isRecord() && !targetType.isInstance(value)) {
            if (value.getClass().isRecord() || value instanceof Map<?, ?>) {
                return new RecordMapper(Map.of(), Map.of(), Map.of()).mapForward(value, targetType, Map.of());
            }
        }
        return coerceScalar(value, targetType);
    }

    public static Object coerceScalar(Object value, Class<?> targetType) {
        if (value == null) {
            return defaultPrimitiveValue(targetType);
        }
        if (targetType.isInstance(value)) {
            return value;
        }
        if (targetType == String.class) {
            if (value instanceof Enum<?> e) {
                return e.name();
            }
            return value.toString();
        }
        if (targetType.isEnum()) {
            String raw = value instanceof Enum<?> e ? e.name() : value.toString();
            @SuppressWarnings({"unchecked", "rawtypes"})
            Enum<?> enumVal = Enum.valueOf((Class<? extends Enum>) targetType, raw);
            return enumVal;
        }
        if (targetType == UUID.class) {
            return value instanceof UUID u ? u : UUID.fromString(value.toString());
        }
        if (targetType == BigDecimal.class) {
            if (value instanceof BigDecimal bd) {
                return bd;
            }
            if (value instanceof Number n) {
                return new BigDecimal(n.toString());
            }
            return new BigDecimal(value.toString());
        }
        if (targetType == Instant.class) {
            return value instanceof Instant i ? i : Instant.parse(value.toString());
        }
        if (targetType == LocalDate.class) {
            return value instanceof LocalDate d ? d : LocalDate.parse(value.toString());
        }
        if (targetType == LocalTime.class) {
            return value instanceof LocalTime t ? t : LocalTime.parse(value.toString());
        }
        if (targetType == Duration.class) {
            return value instanceof Duration d ? d : Duration.parse(value.toString());
        }
        if (targetType == int.class || targetType == Integer.class) {
            return value instanceof Number n ? n.intValue() : Integer.parseInt(value.toString());
        }
        if (targetType == long.class || targetType == Long.class) {
            return value instanceof Number n ? n.longValue() : Long.parseLong(value.toString());
        }
        if (targetType == double.class || targetType == Double.class) {
            return value instanceof Number n ? n.doubleValue() : Double.parseDouble(value.toString());
        }
        if (targetType == float.class || targetType == Float.class) {
            return value instanceof Number n ? n.floatValue() : Float.parseFloat(value.toString());
        }
        if (targetType == boolean.class || targetType == Boolean.class) {
            return value instanceof Boolean b ? b : Boolean.parseBoolean(value.toString());
        }
        return value;
    }

    private static Class<?> extractListItemType(Type genericType) {
        if (genericType instanceof ParameterizedType pt) {
            Type arg = pt.getActualTypeArguments()[0];
            if (arg instanceof Class<?> c) {
                return c;
            }
        }
        return null;
    }

    private static Object defaultPrimitiveValue(Class<?> targetType) {
        if (!targetType.isPrimitive()) {
            return null;
        }
        if (targetType == boolean.class) {
            return false;
        }
        if (targetType == int.class) {
            return 0;
        }
        if (targetType == long.class) {
            return 0L;
        }
        if (targetType == double.class) {
            return 0.0d;
        }
        if (targetType == float.class) {
            return 0.0f;
        }
        return null;
    }
}
