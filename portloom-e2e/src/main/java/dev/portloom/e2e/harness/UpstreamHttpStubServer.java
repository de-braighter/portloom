package dev.portloom.e2e.harness;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import dev.portloom.e2e.model.E2eManifest.StubResponseSpec;
import dev.portloom.spec.model.HttpBindingSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.model.UpstreamDocument;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

/**
 * Embedded real HTTP upstream stub server derived automatically from {@code slice.binding.http}
 * and {@code upstreams} in {@link PortloomDocument}. Records outbound requests (including
 * {@code Idempotency-Key} across retries) and serves programmed single/sequence stub responses.
 */
public final class UpstreamHttpStubServer implements AutoCloseable {

    public record RecordedUpstreamCall(
            String opRef,
            String method,
            String path,
            String idempotencyKey,
            JsonNode requestBody) {}

    private record RouteRule(String opRef, String method, Pattern pathPattern) {}

    private final ObjectMapper objectMapper = new ObjectMapper();
    private final List<RouteRule> routeRules;
    private final HttpServer server;

    private final Map<String, List<StubResponseSpec>> activeStubs = new ConcurrentHashMap<>();
    private final Map<String, AtomicInteger> sequenceCursors = new ConcurrentHashMap<>();
    private final Map<String, List<RecordedUpstreamCall>> recordedCalls = new ConcurrentHashMap<>();

    public UpstreamHttpStubServer(PortloomDocument document) {
        this.routeRules = compileRoutes(document);
        try {
            this.server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            this.server.createContext("/", this::handleExchange);
            this.server.start();
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to start UpstreamHttpStubServer", ex);
        }
    }

    public String baseUrl() {
        InetSocketAddress addr = server.getAddress();
        return "http://" + addr.getHostString() + ":" + addr.getPort();
    }

    public synchronized void reset() {
        activeStubs.clear();
        sequenceCursors.clear();
        recordedCalls.clear();
    }

    public synchronized void applyStubs(Map<String, List<StubResponseSpec>> stubs) {
        if (stubs == null || stubs.isEmpty()) {
            return;
        }
        for (Map.Entry<String, List<StubResponseSpec>> entry : stubs.entrySet()) {
            activeStubs.put(entry.getKey(), List.copyOf(entry.getValue()));
            sequenceCursors.put(entry.getKey(), new AtomicInteger(0));
        }
    }

    public List<RecordedUpstreamCall> callsFor(String opRef) {
        List<RecordedUpstreamCall> list = recordedCalls.get(opRef);
        return list == null ? List.of() : List.copyOf(list);
    }

    public void clearRecordedCalls() {
        recordedCalls.clear();
    }

    private void handleExchange(HttpExchange exchange) throws IOException {
        String method = exchange.getRequestMethod().toUpperCase(Locale.ROOT);
        String path = exchange.getRequestURI().getPath();
        byte[] rawReq = exchange.getRequestBody().readAllBytes();
        JsonNode reqJson = rawReq.length == 0 ? null : safeParseJson(rawReq);
        String idempKey = exchange.getRequestHeaders().getFirst("Idempotency-Key");

        RouteRule matched = null;
        for (RouteRule rule : routeRules) {
            if (rule.method().equals(method) && rule.pathPattern().matcher(path).matches()) {
                matched = rule;
                break;
            }
        }

        if (matched == null) {
            writeResponse(exchange, 404, Map.of(), "{\"detail\":\"Unmapped upstream route " + method + " " + path + "\"}");
            return;
        }

        recordedCalls
                .computeIfAbsent(matched.opRef(), k -> Collections.synchronizedList(new ArrayList<>()))
                .add(new RecordedUpstreamCall(matched.opRef(), method, path, idempKey, reqJson));

        List<StubResponseSpec> programmed = activeStubs.get(matched.opRef());
        if (programmed == null || programmed.isEmpty()) {
            writeResponse(exchange, 404, Map.of(), "{\"detail\":\"No stub programmed for " + matched.opRef() + "\"}");
            return;
        }

        AtomicInteger cursor = sequenceCursors.computeIfAbsent(matched.opRef(), k -> new AtomicInteger(0));
        int idx = Math.min(cursor.getAndIncrement(), programmed.size() - 1);
        StubResponseSpec spec = programmed.get(idx);

        if ("connection-reset".equals(spec.fault())) {
            exchange.close();
            return;
        }
        if ("timeout".equals(spec.fault())) {
            sleepQuietly(3500L);
            exchange.close();
            return;
        }
        if (spec.delay() != null && !spec.delay().isZero()) {
            sleepQuietly(spec.delay().toMillis());
        }

        String bodyStr = spec.body() == null ? "" : objectMapper.writeValueAsString(spec.body());
        writeResponse(exchange, spec.status(), spec.headers(), bodyStr);
    }

    private void writeResponse(HttpExchange exchange, int status, Map<String, String> headers, String body)
            throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        if (headers != null) {
            headers.forEach((k, v) -> exchange.getResponseHeaders().set(k, v));
        }
        exchange.sendResponseHeaders(status, bytes.length == 0 ? -1 : bytes.length);
        if (bytes.length > 0) {
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(bytes);
            }
        } else {
            exchange.close();
        }
    }

    private JsonNode safeParseJson(byte[] bytes) {
        try {
            return objectMapper.readTree(bytes);
        } catch (IOException ignored) {
            return null;
        }
    }

    private static List<RouteRule> compileRoutes(PortloomDocument doc) {
        List<RouteRule> rules = new ArrayList<>();
        for (SliceSpec slice : doc.extension().slices().values()) {
            HttpBindingSpec http = slice.httpBinding();
            if (http == null) {
                continue;
            }
            String upstreamName = http.upstream();
            UpstreamDocument upDoc = doc.upstreamDocuments().get(upstreamName);
            for (HttpBindingSpec.HttpOpSpec op : http.ops().values()) {
                String method = op.method();
                String pathTemplate = op.path();
                if ((method == null || pathTemplate == null) && upDoc != null && op.operationId() != null) {
                    UpstreamDocument.UpstreamOperation resolved = upDoc.operationsById().get(op.operationId());
                    if (resolved != null) {
                        method = resolved.method();
                        pathTemplate = resolved.path();
                    }
                }
                if (method != null && pathTemplate != null) {
                    String regex = "^" + pathTemplate.replaceAll("\\{[^/]+}", "[^/]+") + "$";
                    rules.add(new RouteRule(
                            slice.name() + "." + op.name(),
                            method.toUpperCase(Locale.ROOT),
                            Pattern.compile(regex)));
                }
            }
        }
        // Match more specific literal paths before parameterized paths
        rules.sort((a, b) -> Integer.compare(b.pathPattern().pattern().length(), a.pathPattern().pattern().length()));
        return List.copyOf(rules);
    }

    private static void sleepQuietly(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        }
    }

    @Override
    public void close() {
        server.stop(0);
    }
}
