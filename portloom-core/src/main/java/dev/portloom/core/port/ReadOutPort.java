package dev.portloom.core.port;

import java.util.Optional;

/**
 * Generic outbound port for loading an aggregate or remote ACL projection by identifier.
 */
@FunctionalInterface
public interface ReadOutPort<T, ID> {
    Optional<T> read(ID id);
}
