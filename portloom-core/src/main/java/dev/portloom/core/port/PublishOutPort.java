package dev.portloom.core.port;

/**
 * Generic outbound port for publishing domain events to a logical channel.
 */
@FunctionalInterface
public interface PublishOutPort<E> {
    void publish(E event);
}
