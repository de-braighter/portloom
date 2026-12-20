package dev.portloom.runtime.spi;

import dev.portloom.core.model.EventEnvelope;

/**
 * Staged or relayed outbox entry wrapping a CloudEvents-aligned {@link EventEnvelope}.
 */
public record OutboxMessage(
        EventEnvelope envelope,
        boolean published,
        int attempts) {

    public OutboxMessage markPublished() {
        return new OutboxMessage(envelope, true, attempts + 1);
    }
}
