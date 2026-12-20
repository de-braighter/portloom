package dev.portloom.core.model;

import java.time.Instant;
import java.util.Objects;

/**
 * CloudEvents 1.0 aligned immutable envelope transported across logical channels, outbox, and inbox.
 */
public record EventEnvelope(
        String eventId,
        String eventType,
        String channel,
        String orderingKey,
        String correlationId,
        String traceparent,
        Instant occurredAt,
        Object payload) {

    public EventEnvelope {
        Objects.requireNonNull(eventId, "eventId must not be null");
        Objects.requireNonNull(eventType, "eventType must not be null");
        Objects.requireNonNull(channel, "channel must not be null");
        Objects.requireNonNull(occurredAt, "occurredAt must not be null");
        Objects.requireNonNull(payload, "payload must not be null");
    }
}
