package dev.portloom.core.model;

import java.util.Objects;

/**
 * Wraps an immutable domain record with its persistence version so technical optimistic-lock
 * counters never pollute domain models.
 */
public record Versioned<T>(T value, long version) {

    public Versioned {
        Objects.requireNonNull(value, "value must not be null");
        if (version < 0) {
            throw new IllegalArgumentException("version must be >= 0, got " + version);
        }
    }

    public Versioned<T> withNextVersion(T updatedValue) {
        return new Versioned<>(updatedValue, version + 1);
    }
}
