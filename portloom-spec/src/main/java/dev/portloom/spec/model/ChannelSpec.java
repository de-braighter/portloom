package dev.portloom.spec.model;

/**
 * Logical messaging channel declared under {@code x-portloom.messaging.channels}.
 */
public record ChannelSpec(
        String name,
        String kind,
        String envelope,
        String guaranteed) {

    public ChannelSpec {
        envelope = (envelope == null || envelope.isBlank()) ? "cloudevents-1.0" : envelope;
        guaranteed = (guaranteed == null || guaranteed.isBlank()) ? "outbox" : guaranteed;
    }
}
