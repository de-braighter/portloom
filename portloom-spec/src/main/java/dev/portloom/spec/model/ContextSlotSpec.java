package dev.portloom.spec.model;

/**
 * Ambient execution context slot declared under {@code x-portloom.context}.
 */
public record ContextSlotSpec(
        String name,
        PortableSchema schema,
        String source,
        String providerHook,
        boolean required) {
}
