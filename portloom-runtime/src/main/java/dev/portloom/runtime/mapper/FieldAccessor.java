package dev.portloom.runtime.mapper;

import java.util.Collection;
import java.util.Map;

/**
 * Reads and updates properties (including dotted paths like {@code total.amount} or {@code lines.productId})
 * across immutable Java 21 records using cached {@link RecordReflection} {@code MethodHandle}s.
 */
public final class FieldAccessor {

    private FieldAccessor() {}

    public static Object readPath(Object target, String dottedPath) {
        if (target == null || dottedPath == null || dottedPath.isBlank()) {
            return null;
        }
        String[] segments = dottedPath.split("\\.");
        Object current = target;
        for (String segment : segments) {
            if (current == null) {
                return null;
            }
            if (current instanceof Map<?, ?> map) {
                current = map.get(segment);
            } else if (current.getClass().isRecord()) {
                current = RecordReflection.metadata(current.getClass()).readComponent(current, segment);
            } else {
                throw new IllegalArgumentException(
                        "Cannot traverse segment '" + segment + "' on type " + current.getClass().getName());
            }
        }
        return current;
    }

    public static boolean pathMatchesPredicate(
            Object root,
            String dottedPath,
            java.util.function.Predicate<Object> valuePredicate) {
        String[] segments = dottedPath.split("\\.");
        return traverseAndMatch(root, segments, 0, valuePredicate);
    }

    private static boolean traverseAndMatch(
            Object current,
            String[] segments,
            int index,
            java.util.function.Predicate<Object> predicate) {
        if (current instanceof Collection<?> collection) {
            for (Object item : collection) {
                if (traverseAndMatch(item, segments, index, predicate)) {
                    return true;
                }
            }
            return false;
        }
        if (index == segments.length) {
            return predicate.test(current);
        }
        if (current == null) {
            return false;
        }
        Object next;
        if (current instanceof Map<?, ?> map) {
            next = map.get(segments[index]);
        } else if (current.getClass().isRecord()) {
            next = RecordReflection.metadata(current.getClass()).readComponent(current, segments[index]);
        } else {
            return false;
        }
        return traverseAndMatch(next, segments, index + 1, predicate);
    }

    public static Object withField(Object recordInstance, String fieldName, Object value) {
        RecordReflection.RecordMetadata meta = RecordReflection.metadata(recordInstance.getClass());
        RecordReflection.ComponentMeta comp = meta.component(fieldName);
        if (comp == null) {
            throw new IllegalArgumentException(
                    "Record " + recordInstance.getClass().getName() + " has no field '" + fieldName + "'");
        }
        Object converted = RecordMapper.coerceScalar(value, comp.type());
        return meta.withComponent(recordInstance, fieldName, converted);
    }

    public static Map<String, Object> toFlatMap(Object recordInstance) {
        if (recordInstance == null) {
            return Map.of();
        }
        if (recordInstance instanceof Map<?, ?> map) {
            var copy = new java.util.LinkedHashMap<String, Object>();
            map.forEach((k, v) -> copy.put(String.valueOf(k), v));
            return copy;
        }
        RecordReflection.RecordMetadata meta = RecordReflection.metadata(recordInstance.getClass());
        Map<String, Object> result = new java.util.LinkedHashMap<>();
        for (RecordReflection.ComponentMeta comp : meta.components()) {
            result.put(comp.name(), meta.readComponent(recordInstance, comp.name()));
        }
        return result;
    }
}
