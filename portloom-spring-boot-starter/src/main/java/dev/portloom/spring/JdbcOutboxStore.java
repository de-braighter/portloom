package dev.portloom.spring;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.portloom.core.model.EventEnvelope;
import dev.portloom.runtime.spi.OutboxMessage;
import dev.portloom.runtime.spi.OutboxStore;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * Transactional SQL {@link OutboxStore} backed by Spring {@link JdbcClient} and table {@code portloom_outbox}.
 * Automatically participates in the caller's Spring transaction so aggregate writes and outbox appends
 * commit or roll back atomically.
 */
public final class JdbcOutboxStore implements OutboxStore {

    private final JdbcClient jdbcClient;
    private final ObjectMapper objectMapper;

    public JdbcOutboxStore(JdbcClient jdbcClient, ObjectMapper objectMapper) {
        this.jdbcClient = jdbcClient;
        this.objectMapper = objectMapper;
    }

    @Override
    public void append(EventEnvelope envelope) {
        insertRow(envelope.eventId(), envelope, false, null);
    }

    @Override
    public void appendDeadLetter(String deadLetterChannel, EventEnvelope envelope, String reason) {
        EventEnvelope dlqEnvelope = new EventEnvelope(
                envelope.eventId() + ":dlq:" + UUID.randomUUID(),
                envelope.eventType(),
                deadLetterChannel,
                envelope.orderingKey(),
                envelope.correlationId(),
                envelope.traceparent(),
                envelope.occurredAt(),
                envelope.payload());
        insertRow(dlqEnvelope.eventId(), dlqEnvelope, true, truncate(reason, 1024));
    }

    @Override
    public List<OutboxMessage> pending() {
        return jdbcClient.sql("""
                        SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
                               occurred_at, payload_type, payload_json, published, attempts
                        FROM portloom_outbox
                        WHERE dead_letter = FALSE AND published = FALSE
                        ORDER BY occurred_at ASC, event_id ASC
                        """)
                .query((rs, rowNum) -> new OutboxMessage(
                        readEnvelope(rs),
                        rs.getBoolean("published"),
                        rs.getInt("attempts")))
                .list();
    }

    @Override
    public void markPublished(String eventId) {
        jdbcClient.sql("UPDATE portloom_outbox SET published = TRUE, attempts = attempts + 1 WHERE event_id = :id")
                .param("id", eventId)
                .update();
    }

    @Override
    public List<EventEnvelope> allEvents() {
        return jdbcClient.sql("""
                        SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
                               occurred_at, payload_type, payload_json
                        FROM portloom_outbox
                        WHERE dead_letter = FALSE
                        ORDER BY occurred_at ASC, event_id ASC
                        """)
                .query((rs, rowNum) -> readEnvelope(rs))
                .list();
    }

    @Override
    public List<EventEnvelope> eventsOnChannel(String channel) {
        return jdbcClient.sql("""
                        SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
                               occurred_at, payload_type, payload_json
                        FROM portloom_outbox
                        WHERE dead_letter = FALSE AND channel = :channel
                        ORDER BY occurred_at ASC, event_id ASC
                        """)
                .param("channel", channel)
                .query((rs, rowNum) -> readEnvelope(rs))
                .list();
    }

    @Override
    public List<EventEnvelope> deadLetters(String channel) {
        return jdbcClient.sql("""
                        SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
                               occurred_at, payload_type, payload_json
                        FROM portloom_outbox
                        WHERE dead_letter = TRUE AND channel = :channel
                        ORDER BY occurred_at ASC, event_id ASC
                        """)
                .param("channel", channel)
                .query((rs, rowNum) -> readEnvelope(rs))
                .list();
    }

    private void insertRow(String rowId, EventEnvelope envelope, boolean deadLetter, String reason) {
        Object payload = envelope.payload();
        String payloadType = payload == null ? null : payload.getClass().getName();
        String payloadJson;
        try {
            payloadJson = objectMapper.writeValueAsString(payload);
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException("Failed to serialize outbox payload for event " + envelope.eventId(), ex);
        }
        jdbcClient.sql("""
                        INSERT INTO portloom_outbox (
                            event_id, channel, event_type, ordering_key, correlation_id, traceparent,
                            occurred_at, payload_type, payload_json, published, attempts, dead_letter, dead_letter_reason
                        ) VALUES (
                            :eventId, :channel, :eventType, :orderingKey, :correlationId, :traceparent,
                            :occurredAt, :payloadType, :payloadJson, FALSE, 0, :deadLetter, :deadLetterReason
                        )
                        """)
                .param("eventId", rowId)
                .param("channel", envelope.channel())
                .param("eventType", envelope.eventType())
                .param("orderingKey", envelope.orderingKey())
                .param("correlationId", envelope.correlationId())
                .param("traceparent", envelope.traceparent())
                .param("occurredAt", Timestamp.from(envelope.occurredAt()))
                .param("payloadType", payloadType)
                .param("payloadJson", payloadJson)
                .param("deadLetter", deadLetter)
                .param("deadLetterReason", reason)
                .update();
    }

    private EventEnvelope readEnvelope(ResultSet rs) throws SQLException {
        Timestamp ts = rs.getTimestamp("occurred_at");
        Instant occurredAt = ts == null ? Instant.EPOCH : ts.toInstant();
        String payloadType = rs.getString("payload_type");
        String payloadJson = rs.getString("payload_json");
        Object payload = deserializePayload(payloadType, payloadJson);
        return new EventEnvelope(
                rs.getString("event_id"),
                rs.getString("event_type"),
                rs.getString("channel"),
                rs.getString("ordering_key"),
                rs.getString("correlation_id"),
                rs.getString("traceparent"),
                occurredAt,
                payload);
    }

    private Object deserializePayload(String payloadType, String payloadJson) {
        if (payloadJson == null || "null".equals(payloadJson)) {
            return null;
        }
        try {
            if (payloadType != null && !payloadType.isBlank()) {
                Class<?> target = Class.forName(payloadType);
                return objectMapper.readValue(payloadJson, target);
            }
        } catch (ClassNotFoundException | JsonProcessingException ignored) {
            // Fall through to untyped JSON deserialization
        }
        try {
            return objectMapper.readValue(payloadJson, Object.class);
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException("Failed to deserialize outbox payload", ex);
        }
    }

    private static String truncate(String raw, int maxLen) {
        if (raw == null || raw.length() <= maxLen) {
            return raw;
        }
        return raw.substring(0, maxLen);
    }
}
