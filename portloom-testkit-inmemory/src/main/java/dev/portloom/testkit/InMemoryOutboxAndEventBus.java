package dev.portloom.testkit;

import dev.portloom.core.model.EventEnvelope;
import dev.portloom.runtime.execution.SubscriptionDispatcher;
import dev.portloom.runtime.spi.OutboxMessage;
import dev.portloom.runtime.spi.OutboxStore;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Deterministic in-memory transactional outbox, dead-letter store, and relay event bus.
 */
public final class InMemoryOutboxAndEventBus implements OutboxStore {

    private final Map<String, OutboxMessage> messages = Collections.synchronizedMap(new LinkedHashMap<>());
    private final Map<String, List<DeadLetterEntry>> deadLetters = Collections.synchronizedMap(new LinkedHashMap<>());
    private SubscriptionDispatcher dispatcher;

    public record DeadLetterEntry(String channel, EventEnvelope envelope, String reason) {}

    public void attachDispatcher(SubscriptionDispatcher dispatcher) {
        this.dispatcher = dispatcher;
    }

    @Override
    public void append(EventEnvelope envelope) {
        messages.put(envelope.eventId(), new OutboxMessage(envelope, false, 0));
    }

    @Override
    public void appendDeadLetter(String deadLetterChannel, EventEnvelope envelope, String reason) {
        synchronized (deadLetters) {
            deadLetters.computeIfAbsent(deadLetterChannel, k -> new ArrayList<>())
                    .add(new DeadLetterEntry(deadLetterChannel, envelope, reason));
        }
    }

    @Override
    public List<OutboxMessage> pending() {
        synchronized (messages) {
            return messages.values().stream().filter(m -> !m.published()).toList();
        }
    }

    @Override
    public void markPublished(String eventId) {
        synchronized (messages) {
            OutboxMessage msg = messages.get(eventId);
            if (msg != null) {
                messages.put(eventId, msg.markPublished());
            }
        }
    }

    @Override
    public List<EventEnvelope> allEvents() {
        synchronized (messages) {
            return messages.values().stream().map(OutboxMessage::envelope).toList();
        }
    }

    @Override
    public List<EventEnvelope> eventsOnChannel(String channel) {
        synchronized (messages) {
            return messages.values().stream()
                    .map(OutboxMessage::envelope)
                    .filter(e -> e.channel().equals(channel))
                    .toList();
        }
    }

    @Override
    public List<EventEnvelope> deadLetters(String channel) {
        synchronized (deadLetters) {
            return deadLetters.getOrDefault(channel, List.of()).stream()
                    .map(DeadLetterEntry::envelope)
                    .toList();
        }
    }

    /**
     * Relays all pending outbox messages (including follow-up messages emitted by subscribers)
     * until the outbox reaches quiescence.
     */
    public int relayPending() {
        if (dispatcher == null) {
            return 0;
        }
        int relayed = 0;
        while (true) {
            List<OutboxMessage> batch = pending();
            if (batch.isEmpty()) {
                break;
            }
            for (OutboxMessage message : batch) {
                markPublished(message.envelope().eventId());
                dispatcher.dispatch(message.envelope());
                relayed++;
            }
        }
        return relayed;
    }
}
