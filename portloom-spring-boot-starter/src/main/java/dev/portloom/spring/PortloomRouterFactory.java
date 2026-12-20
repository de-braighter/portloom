package dev.portloom.spring;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.model.Versioned;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.runtime.execution.ExecutionContext;
import dev.portloom.runtime.execution.FilterRequestBuilder;
import dev.portloom.runtime.execution.FlowExecutor;
import dev.portloom.runtime.execution.FlowResult;
import dev.portloom.runtime.registry.ResolvedHttpRoute;
import dev.portloom.runtime.registry.RouteRegistry;
import dev.portloom.spec.export.OpenApiSanitizer;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.web.servlet.function.RequestPredicates;
import org.springframework.web.servlet.function.RouterFunction;
import org.springframework.web.servlet.function.RouterFunctions;
import org.springframework.web.servlet.function.ServerRequest;
import org.springframework.web.servlet.function.ServerResponse;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;

/**
 * Dynamically mounts all OpenAPI {@code paths} declaring {@code x-portloom.flow} as Spring WebMVC
 * {@link RouterFunction}s. Every HTTP route executes through ONE single {@link FlowExecutor#executeFlow}
 * path — zero special-case branching and zero {@code 501 Unsupported binding} paths.
 * Emits {@code _allowedFlows} (HTTP {@code operationId}s for the Angular UI) alongside the
 * {@code allowedTransitions} alias (flow names).
 */
public final class PortloomRouterFactory {

    static final int MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

    private final RouteRegistry registry;
    private final FlowExecutor flowExecutor;
    private final ObjectMapper objectMapper;
    private final String openApiPath;
    private final PortloomWireSecurityAndSchemaSupport wireSupport;

    public PortloomRouterFactory(
            RouteRegistry registry,
            FlowExecutor flowExecutor,
            ObjectMapper objectMapper,
            String openApiPath) {
        this(registry, flowExecutor, objectMapper, openApiPath,
                new PortloomWireSecurityAndSchemaSupport(registry.document(), null, objectMapper));
    }

    public PortloomRouterFactory(
            RouteRegistry registry,
            FlowExecutor flowExecutor,
            ObjectMapper objectMapper,
            String openApiPath,
            PortloomWireSecurityAndSchemaSupport wireSupport) {
        this.registry = registry;
        this.flowExecutor = flowExecutor;
        this.objectMapper = objectMapper;
        this.openApiPath = (openApiPath == null || openApiPath.isBlank()) ? "/openapi.json" : openApiPath;
        this.wireSupport = wireSupport == null
                ? new PortloomWireSecurityAndSchemaSupport(registry.document(), null, objectMapper)
                : wireSupport;
    }

    public RouterFunction<ServerResponse> build() {
        RouterFunctions.Builder builder = RouterFunctions.route();
        String sanitizedOpenApi = OpenApiSanitizer.toPrettyJson(registry.document());
        builder.GET(openApiPath, req -> ServerResponse.ok()
                .contentType(MediaType.APPLICATION_JSON)
                .body(sanitizedOpenApi));

        for (ResolvedHttpRoute route : registry.httpRoutes()) {
            switch (route.method()) {
                case "GET" -> builder.route(RequestPredicates.GET(route.path()), req -> handle(route, req));
                case "POST" -> builder.route(RequestPredicates.POST(route.path()), req -> handle(route, req));
                case "PUT" -> builder.route(RequestPredicates.PUT(route.path()), req -> handle(route, req));
                case "PATCH" -> builder.route(RequestPredicates.PATCH(route.path()), req -> handle(route, req));
                case "DELETE" -> builder.route(RequestPredicates.DELETE(route.path()), req -> handle(route, req));
                default -> throw new IllegalStateException("Unsupported HTTP method: " + route.method());
            }
        }
        return builder.build();
    }

    private ServerResponse handle(ResolvedHttpRoute route, ServerRequest request) {
        try {
            Map<String, Object> jwtActor = wireSupport.authenticateAndAuthorize(route, request);
            wireSupport.validatePathParameters(route, request);

            String keyParam = route.binding().keyParam();
            Object key = request.pathVariables().containsKey(keyParam)
                    ? request.pathVariable(keyParam)
                    : null;

            Object input;
            if (route.searchRoute()) {
                JsonNode rawBody = readRequestJson(request);
                wireSupport.validateRequestBody(route, rawBody);
                input = parseSearchRequestFromNode(route, request, rawBody);
            } else if (route.requestDtoType() != null) {
                JsonNode rawBody = readRequestJson(request);
                wireSupport.validateRequestBody(route, rawBody);
                input = rawBody == null
                        ? null
                        : objectMapper.readerFor(route.requestDtoType())
                                .without(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                                .readValue(rawBody);
            } else {
                input = null;
            }

            boolean secEnabled = wireSupport.isSecurityEnabled();
            Object effectiveActor = jwtActor != null ? jwtActor : (secEnabled ? null : registry.hooks().currentActor());
            ExecutionContext ctx = ExecutionContext.withActor(
                    effectiveActor,
                    request.headers().firstHeader("X-Correlation-Id"),
                    parseIfMatch(request),
                    secEnabled);

            FlowResult result = flowExecutor.executeFlow(route.binding().flow(), key, input, ctx);
            if (result.value() instanceof SearchResponse<?> page) {
                return serializeSearchResult(route, page);
            }
            return serializeFlowResult(route, result);
        } catch (Throwable ex) {
            return PortloomProblemDetailsHandler.toResponse(ex);
        }
    }

    private JsonNode readRequestJson(ServerRequest request) throws Exception {
        long contentLength = request.servletRequest().getContentLengthLong();
        if (contentLength > MAX_REQUEST_BODY_BYTES) {
            throw new PortloomPayloadTooLargeException(MAX_REQUEST_BODY_BYTES);
        }
        byte[] bytes = request.servletRequest().getInputStream().readNBytes(MAX_REQUEST_BODY_BYTES + 1);
        if (bytes.length > MAX_REQUEST_BODY_BYTES) {
            throw new PortloomPayloadTooLargeException(MAX_REQUEST_BODY_BYTES);
        }
        if (bytes.length == 0) {
            return null;
        }
        return objectMapper.readTree(bytes);
    }

    private SearchRequest parseSearchRequestFromNode(
            ResolvedHttpRoute route,
            ServerRequest request,
            JsonNode body) {
        Map<String, Object> filters = new LinkedHashMap<>();
        int page = parsePagination(request.param("page").orElse(null), "page", 0, 0);
        int size = parsePagination(request.param("size").orElse(null), "size", 20, 1);
        String sortField = request.param("sortField").orElse(null);
        String sortDirection = request.param("sortDirection").orElse(null);

        if (body != null && body.isObject()) {
            if (body.has("filters") && body.get("filters").isObject()) {
                body.get("filters").fields().forEachRemaining(e -> filters.put(e.getKey(), jsonToValue(e.getValue())));
                page = body.has("page") ? body.get("page").asInt(page) : page;
                size = body.has("size") ? body.get("size").asInt(size) : size;
                sortField = body.has("sortField") && !body.get("sortField").isNull()
                        ? body.get("sortField").asText()
                        : sortField;
                sortDirection = body.has("sortDirection") && !body.get("sortDirection").isNull()
                        ? body.get("sortDirection").asText()
                        : sortDirection;
            } else {
                body.fields().forEachRemaining(e -> filters.put(e.getKey(), jsonToValue(e.getValue())));
            }
        }
        if (page < 0) throw DomainValidationException.of("request", "page", "must be an integer >= 0");
        if (size < 1) throw DomainValidationException.of("request", "size", "must be an integer >= 1");
        return FilterRequestBuilder.build(route, filters, page, size, sortField, sortDirection);
    }

    private ServerResponse serializeSearchResult(ResolvedHttpRoute route, SearchResponse<?> result) {
        String sliceName = route.binding().flow().slice();
        Class<?> fallbackDto = registry.dtoClass(registry.slice(sliceName).model().fromSchema());
        Class<?> responseItemType = (route.responseDtoType() != null && !route.responseDtoType().getSimpleName().endsWith("PageDto"))
                ? route.responseDtoType()
                : fallbackDto;

        List<Object> mappedItems = result.items().stream()
                .map(entry -> {
                    Object raw = entry instanceof Versioned<?> v ? v.value() : entry;
                    return (responseItemType == null || responseItemType.isInstance(raw))
                            ? raw
                            : route.domainMapper().mapReverse(raw, responseItemType);
                })
                .toList();

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("items", mappedItems);
        payload.put("page", result.page());
        payload.put("size", result.size());
        payload.put("totalElements", result.totalElements());
        payload.put("totalPages", result.totalPages());
        payload.put("hasNext", result.hasNext());
        return ServerResponse.ok().contentType(MediaType.APPLICATION_JSON).body(payload);
    }

    private ServerResponse serializeFlowResult(ResolvedHttpRoute route, FlowResult result) {
        Object bodyObject = (route.responseDtoType() == null || route.responseDtoType().isInstance(result.value()))
                ? result.value()
                : route.domainMapper().mapReverse(result.value(), route.responseDtoType());

        if (route.binding().includeAllowedFlows()) {
            JsonNode tree = objectMapper.valueToTree(bodyObject);
            if (tree instanceof ObjectNode obj) {
                String sliceName = route.binding().flow().slice();
                ArrayNode allowedFlows = obj.putArray("_allowedFlows");
                for (String opId : registry.allowedHttpOperationIds(sliceName, result.allowedFlows())) {
                    allowedFlows.add(opId);
                }
                ObjectNode blockedFlows = obj.putObject("_blockedFlows");
                registry.blockedHttpOperationIds(sliceName, result.blockedFlows())
                        .forEach(blockedFlows::put);
                ArrayNode transitions = obj.putArray("allowedTransitions");
                for (String flowName : result.allowedFlows()) {
                    transitions.add(flowName);
                }
                bodyObject = obj;
            }
        }
        return ServerResponse.status(route.successStatus())
                .header(HttpHeaders.ETAG, "\"" + result.version() + "\"")
                .contentType(MediaType.APPLICATION_JSON)
                .body(bodyObject);
    }

    private static int parsePagination(String raw, String field, int fallback, int minimum) {
        if (raw == null) return fallback;
        try {
            String text = raw.trim();
            if (text.matches("-?[0-9]+")) {
                int value = Integer.parseInt(text);
                if (value >= minimum) return value;
            }
        } catch (NumberFormatException ignored) { }
        throw DomainValidationException.of("request", field, "must be an integer >= " + minimum);
    }

    private static OptionalLong parseIfMatch(ServerRequest request) {
        String header = request.headers().firstHeader(HttpHeaders.IF_MATCH);
        if (header == null) return OptionalLong.empty();
        String text = header.trim();
        if (text.matches("(?:W/)?\"[0-9]+\"|[0-9]+")) {
            try {
                long value = Long.parseLong(text.replace("W/", "").replace("\"", ""));
                if (value <= 9_007_199_254_740_991L) return OptionalLong.of(value);
            } catch (NumberFormatException ignored) { }
        }
        throw DomainValidationException.of("request", "If-Match", "must be a valid numeric version ETag");
    }

    static Object jsonToValue(JsonNode node) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (node.isTextual()) {
            return node.asText();
        }
        if (node.isBoolean()) {
            return node.asBoolean();
        }
        if (node.isIntegralNumber()) {
            return node.longValue();
        }
        if (node.isFloatingPointNumber()) {
            return node.decimalValue();
        }
        if (node.isArray()) {
            List<Object> items = new ArrayList<>(node.size());
            for (JsonNode elem : node) {
                Object val = jsonToValue(elem);
                if (val != null) {
                    items.add(val);
                }
            }
            return List.copyOf(items);
        }
        return node.toString();
    }
}
