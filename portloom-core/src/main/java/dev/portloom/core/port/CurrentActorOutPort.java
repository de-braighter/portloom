package dev.portloom.core.port;

/**
 * Generic outbound port supplying the current ambient actor without framework coupling.
 */
@FunctionalInterface
public interface CurrentActorOutPort<A> {
    A currentActor();
}
