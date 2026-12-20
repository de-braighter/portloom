package dev.portloom.core.port;

/**
 * Generic outbound port for inserting a new aggregate or record.
 */
@FunctionalInterface
public interface CreateOutPort<T> {
    T create(T entity);
}
