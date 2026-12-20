package dev.portloom.core.port;

/**
 * Generic outbound port for idempotent insert-or-update persistence.
 */
@FunctionalInterface
public interface UpsertOutPort<T> {
    T upsert(T entity);
}
