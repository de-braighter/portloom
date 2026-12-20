package dev.portloom.spec.model;

import java.util.Objects;

/**
 * Canonical {@code <slice>.<flow>} reference shared across HTTP operations, load steps,
 * async message triggers, and state timers (Primitive 4).
 */
public record FlowRef(String slice, String flow) {

    public FlowRef {
        if (slice == null || slice.isBlank()) {
            throw new IllegalArgumentException("FlowRef slice must not be blank");
        }
        if (flow == null || flow.isBlank()) {
            throw new IllegalArgumentException("FlowRef flow must not be blank");
        }
    }

    public static FlowRef parse(String raw) {
        Objects.requireNonNull(raw, "FlowRef must not be null");
        int dot = raw.indexOf('.');
        if (dot <= 0 || dot >= raw.length() - 1 || raw.indexOf('.', dot + 1) >= 0) {
            throw new IllegalArgumentException("Invalid FlowRef '" + raw + "' (expected '<slice>.<flow>')");
        }
        return new FlowRef(raw.substring(0, dot), raw.substring(dot + 1));
    }

    @Override
    public String toString() {
        return slice + "." + flow;
    }
}
