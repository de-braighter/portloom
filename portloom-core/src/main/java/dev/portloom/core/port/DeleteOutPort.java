package dev.portloom.core.port;

/**
 * Generic outbound port for deleting an aggregate or record by identifier.
 */
@FunctionalInterface
public interface DeleteOutPort<ID> {
    void delete(ID id);
}
