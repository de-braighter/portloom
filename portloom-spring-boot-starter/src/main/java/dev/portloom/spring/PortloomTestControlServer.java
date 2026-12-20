package dev.portloom.spring;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import dev.portloom.core.model.EventEnvelope;
import dev.portloom.runtime.execution.SubscriptionDispatcher;
import dev.portloom.runtime.execution.TimerDispatcher;
import dev.portloom.runtime.spi.InboxStore;
import dev.portloom.runtime.spi.OutboxMessage;
import dev.portloom.runtime.spi.OutboxStore;
import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.TimerStore;
import dev.portloom.spec.model.ChannelSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.RelationalChildTableSpec;
import dev.portloom.spec.model.SliceSpec;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Isolated local Test-Control-Port HTTP server ({@code /__portloom/*}) started ONLY when
 * {@code portloom.test-control.enabled=true}. Never mounted on the public application port.
 *
 * <ul>
 *   <li>{@code POST /__portloom/clock/advance} — deterministic virtual clock stepping + timer firing</li>
 *   <li>{@code POST /__portloom/channels/inject} — inbound message injection with inbox deduplication report</li>
 *   <li>{@code POST /__portloom/channels/drain} — outbox relay to quiescence + CloudEvents/DLQ drain</li>
 *   <li>{@code POST /__portloom/reset} — clean storage, outbox, inbox, timer, and clock reset</li>
 * </ul>
 */
public final class PortloomTestControlServer implements DisposableBean {

    private final PortloomDocument document;
    private final Clock clock;
    private final OutboxStore outboxStore;
    private final InboxStore inboxStore;
    private final TimerStore timerStore;
    private final SubscriptionDispatcher subscriptionDispatcher;
    private final TimerDispatcher timerDispatcher;
    private final JdbcClient jdbcClient;
    private final ObjectMapper objectMapper;
    private final Runnable inMemoryResetCallback;

    private final Set<String> drainedOutboxIds = Collections.synchronizedSet(new LinkedHashSet<>());
    private final Set<String> drainedDlqIds = Collections.synchronizedSet(new LinkedHashSet<>());
    private final Set<String> seenInjectDedupeKeys = Collections.synchronizedSet(new LinkedHashSet<>());

    private HttpServer server;

    public PortloomTestControlServer(
            PortloomDocument document,
            Clock clock,
            OutboxStore outboxStore,
            InboxStore inboxStore,
            TimerStore timerStore,
            SubscriptionDispatcher subscriptionDispatcher,
            TimerDispatcher timerDispatcher,
            JdbcClient jdbcClient,
            ObjectMapper objectMapper,
            Runnable inMemoryResetCallback) {
        this.document = document;
        this.clock = clock;
        this.outboxStore = outboxStore;
        this.inboxStore = inboxStore;
        this.timerStore = timerStore;
        this.subscriptionDispatcher = subscriptionDispatcher;
        this.timerDispatcher = timerDispatcher;
        this.jdbcClient = jdbcClient;
        this.objectMapper = objectMapper;
        this.inMemoryResetCallback = inMemoryResetCallback;
    }

    public synchronized void start(String host, int port) {
        if (server != null) {
            return;
        }
        try {
            server = HttpServer.create(new InetSocketAddress(host, port), 0);
            server.createContext("/__portloom/clock/advance", this::handleClockAdvance);
            server.createContext("/__portloom/channels/inject", this::handleChannelInject);
            server.createContext("/__portloom/channels/drain", this::handleChannelDrain);
            server.createContext("/__portloom/reset", this::handleReset);
            server.start();
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to start PortloomTestControlServer on " + host + ":" + port, ex);
        }
    }

    public int port() {
        if (server == null) {
            throw new IllegalStateException("PortloomTestControlServer has not been started");
        }
        return server.getAddress().getPort();
    }

    public String baseUrl() {
        if (server == null) {
            throw new IllegalStateException("PortloomTestControlServer has not been started");
        }
        InetSocketAddress addr = server.getAddress();
        return "http://" + addr.getHostString() + ":" + addr.getPort();
    }

    @Override
    public synchronized void destroy() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    private synchronized void handleClockAdvance(HttpExchange exchange) throws IOException {
        if (!requirePost(exchange)) {
            return;
        }
        try {
            relayOutboxToQuiescence();
            JsonNode body = readJsonBody(exchange);
            String rawDuration = body.path("duration").asText("");
            if (rawDuration.isBlank()) {
                writeJson(exchange, 400, Map.of("error", "Missing 'duration' ISO-8601 string"));
                return;
            }
            Duration delta = Duration.parse(rawDuration);
            if (!(clock instanceof MutableControlClock mutableClock)) {
                writeJson(exchange, 500, Map.of("error", "Runtime Clock is not a MutableControlClock"));
                return;
            }

            Instant targetInstant = mutableClock.instant().plus(delta);
            List<String> firedTimers = new ArrayList<>();

            int safety = 0;
            while (safety++ < 256) {
                List<ScheduledTimer> due = timerStore.findDue(targetInstant);
                if (due.isEmpty()) {
                    break;
                }
                Instant earliestDue = due.stream()
                        .map(ScheduledTimer::dueAt)
                        .min(Comparator.naturalOrder())
                        .orElse(targetInstant);
                mutableClock.setInstant(earliestDue);
                for (ScheduledTimer t : timerStore.findDue(earliestDue)) {
                    firedTimers.add(t.timerName());
                }
                timerDispatcher.fireDueTimers(earliestDue);
                relayOutboxToQuiescence();
            }
            mutableClock.setInstant(targetInstant);
            relayOutboxToQuiescence();

            Map<String, Object> response = new LinkedHashMap<>();
            response.put("now", mutableClock.instant().toString());
            response.put("firedTimers", firedTimers);
            writeJson(exchange, 200, response);
        } catch (Exception ex) {
            writeJson(exchange, 500, Map.of("error", ex.getMessage() == null ? ex.toString() : ex.getMessage()));
        }
    }

    private synchronized void handleChannelInject(HttpExchange exchange) throws IOException {
        if (!requirePost(exchange)) {
            return;
        }
        try {
            relayOutboxToQuiescence();
            JsonNode body = readJsonBody(exchange);
            String channel = body.path("channel").asText("");
            String eventType = body.path("eventType").asText("");
            String eventId = body.hasNonNull("eventId")
                    ? body.get("eventId").asText()
                    : UUID.randomUUID().toString();
            if (channel.isBlank() || eventType.isBlank()) {
                writeJson(exchange, 400, Map.of("error", "Fields 'channel' and 'eventType' are required"));
                return;
            }

            @SuppressWarnings("unchecked")
            Map<String, Object> payloadMap = body.has("payload") && body.get("payload").isObject()
                    ? objectMapper.convertValue(body.get("payload"), Map.class)
                    : Map.of();

            String dedupeProbeKey = channel + "::" + eventType + "::" + eventId;
            boolean alreadySeen = !seenInjectDedupeKeys.add(dedupeProbeKey);

            EventEnvelope envelope = new EventEnvelope(
                    eventId,
                    eventType,
                    channel,
                    String.valueOf(payloadMap.getOrDefault("id", eventId)),
                    UUID.randomUUID().toString(),
                    null,
                    clock.instant(),
                    payloadMap);
            int handled = subscriptionDispatcher.dispatch(envelope);
            relayOutboxToQuiescence();

            Map<String, Object> response = new LinkedHashMap<>();
            response.put("accepted", true);
            response.put("deduplicated", alreadySeen || handled == 0);
            response.put("handled", handled);
            writeJson(exchange, 200, response);
        } catch (Exception ex) {
            writeJson(exchange, 500, Map.of("error", ex.getMessage() == null ? ex.toString() : ex.getMessage()));
        }
    }

    private synchronized void handleChannelDrain(HttpExchange exchange) throws IOException {
        if (!requirePost(exchange)) {
            return;
        }
        try {
            relayOutboxToQuiescence();
            JsonNode body = readJsonBody(exchange);
            String filterChannel = body.hasNonNull("channel") ? body.get("channel").asText("") : "";

            List<EventEnvelope> candidates = filterChannel.isBlank()
                    ? outboxStore.allEvents()
                    : outboxStore.eventsOnChannel(filterChannel);

            List<Map<String, Object>> drainedMessages = new ArrayList<>();
            for (EventEnvelope env : candidates) {
                if (drainedOutboxIds.add(env.eventId())) {
                    drainedMessages.add(toWireMessage(env));
                }
            }

            List<Map<String, Object>> drainedDeadLetters = new ArrayList<>();
            for (String channelName : resolveChannelsToInspect(filterChannel)) {
                for (EventEnvelope dlqEnv : outboxStore.deadLetters(channelName)) {
                    if (drainedDlqIds.add(dlqEnv.eventId())) {
                        drainedDeadLetters.add(toWireMessage(dlqEnv));
                    }
                }
            }

            Map<String, Object> response = new LinkedHashMap<>();
            response.put("messages", drainedMessages);
            response.put("deadLetters", drainedDeadLetters);
            writeJson(exchange, 200, response);
        } catch (Exception ex) {
            writeJson(exchange, 500, Map.of("error", ex.getMessage() == null ? ex.toString() : ex.getMessage()));
        }
    }

    private synchronized void handleReset(HttpExchange exchange) throws IOException {
        if (!requirePost(exchange)) {
            return;
        }
        try {
            if (jdbcClient != null) {
                for (SliceSpec slice : document.extension().slices().values()) {
                    if (slice.binding() instanceof RelationalBindingSpec rel) {
                        for (RelationalChildTableSpec child : rel.children().values()) {
                            jdbcClient.sql("DELETE FROM " + child.table()).update();
                        }
                        jdbcClient.sql("DELETE FROM " + rel.table()).update();
                    }
                }
                jdbcClient.sql("DELETE FROM portloom_timers").update();
                jdbcClient.sql("DELETE FROM portloom_inbox").update();
                jdbcClient.sql("DELETE FROM portloom_outbox").update();
            }
            if (inMemoryResetCallback != null) {
                inMemoryResetCallback.run();
            }
            if (clock instanceof MutableControlClock mutableClock) {
                mutableClock.reset();
            }
            drainedOutboxIds.clear();
            drainedDlqIds.clear();
            seenInjectDedupeKeys.clear();
            writeJson(exchange, 200, Map.of("reset", true));
        } catch (Exception ex) {
            writeJson(exchange, 500, Map.of("error", ex.getMessage() == null ? ex.toString() : ex.getMessage()));
        }
    }

    private void relayOutboxToQuiescence() {
        int safety = 0;
        while (safety++ < 64) {
            List<OutboxMessage> pending = outboxStore.pending();
            if (pending.isEmpty()) {
                return;
            }
            for (OutboxMessage msg : pending) {
                outboxStore.markPublished(msg.envelope().eventId());
                seenInjectDedupeKeys.add(
                        msg.envelope().channel() + "::" + msg.envelope().eventType() + "::" + msg.envelope().eventId());
                subscriptionDispatcher.dispatch(msg.envelope());
            }
        }
    }

    private List<String> resolveChannelsToInspect(String filterChannel) {
        if (filterChannel != null && !filterChannel.isBlank()) {
            return List.of(filterChannel);
        }
        Set<String> names = new LinkedHashSet<>(document.extension().channels().keySet());
        if (document.extension().triggers() != null) {
            document.extension().triggers().messages().forEach(m -> {
                if (m.deadLetterChannel() != null && !m.deadLetterChannel().isBlank()) {
                    names.add(m.deadLetterChannel());
                }
            });
        }
        return List.copyOf(names);
    }

    private Map<String, Object> toWireMessage(EventEnvelope env) {
        ChannelSpec ch = document.extension().channels().get(env.channel());
        String envelopeFormat = ch == null ? "cloudevents-1.0" : ch.envelope();
        Map<String, Object> cloudEnvelope = new LinkedHashMap<>();
        if ("cloudevents-1.0".equals(envelopeFormat)) {
            cloudEnvelope.put("specversion", "1.0");
            cloudEnvelope.put("id", env.eventId());
            cloudEnvelope.put("type", env.eventType());
            cloudEnvelope.put("source", "urn:portloom:channel:" + env.channel());
            cloudEnvelope.put("time", env.occurredAt().toString());
            if (env.orderingKey() != null) {
                cloudEnvelope.put("partitionkey", env.orderingKey());
            }
        }

        Map<String, Object> msg = new LinkedHashMap<>();
        msg.put("eventId", env.eventId());
        msg.put("channel", env.channel());
        msg.put("eventType", env.eventType());
        msg.put("orderingKey", env.orderingKey());
        msg.put("occurredAt", env.occurredAt().toString());
        msg.put("envelope", cloudEnvelope);
        msg.put("payload", objectMapper.convertValue(env.payload(), Object.class));
        return msg;
    }

    private boolean requirePost(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            writeJson(exchange, 405, Map.of("error", "Method Not Allowed"));
            return false;
        }
        return true;
    }

    private JsonNode readJsonBody(HttpExchange exchange) throws IOException {
        byte[] bytes = exchange.getRequestBody().readAllBytes();
        if (bytes.length == 0) {
            return objectMapper.createObjectNode();
        }
        return objectMapper.readTree(bytes);
    }

    private void writeJson(HttpExchange exchange, int status, Object payload) throws IOException {
        byte[] bytes = objectMapper.writeValueAsBytes(payload);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytes);
        }
    }
}
