package dev.portloom.runtime.spi;

import dev.portloom.core.model.EventEnvelope;
import java.util.List;

/**
 * Transactional outbox and dead-letter channel storage SPI.
 */
public interface OutboxStore {

    void append(EventEnvelope envelope);

    void appendDeadLetter(String deadLetterChannel, EventEnvelope envelope, String reason);

    List<OutboxMessage> pending();

    void markPublished(String eventId);

    List<EventEnvelope> allEvents();

    List<EventEnvelope> eventsOnChannel(String channel);

    List<EventEnvelope> deadLetters(String channel);
}
