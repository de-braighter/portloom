package dev.portloom.core.port;

/**
 * Generic outbound port for updating an existing aggregate or record.
 */
@FunctionalInterface
public interface UpdateOutPort<T> {
    T update(T entity);
}
