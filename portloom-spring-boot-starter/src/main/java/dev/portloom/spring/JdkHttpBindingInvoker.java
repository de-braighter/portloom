package dev.portloom.spring;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.portloom.core.exception.DomainRuntimeException;
import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.exception.InvalidStateDomainException;
import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.exception.UpstreamUnavailableException;
import dev.portloom.runtime.execution.ExecutionContext;
import dev.portloom.runtime.mapper.FieldAccessor;
import dev.portloom.runtime.spi.HttpBindingInvoker;
import dev.portloom.spec.model.HttpBindingSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.RetryPolicySpec;
import dev.portloom.spec.model.UpstreamDocument;
import dev.portloom.spec.model.UpstreamSpec;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Real Java 21 {@link HttpClient} implementation of {@link HttpBindingInvoker} supporting:
 * <ul>
 *   <li>configurable base URLs and default headers per upstream ({@code portloom.upstreams.<name>.*})</li>
 *   <li>per-upstream timeouts</li>
 *   <li>bounded retries ONLY for idempotent verbs ({@code GET}/{@code PUT}/{@code DELETE}) or when {@code Idempotency-Key} is present</li>
 *   <li>{@code 404 -> Optional.empty()}</li>
 *   <li>RFC 9457 {@code ProblemDetail} error translation</li>
 * </ul>
 */
public final class JdkHttpBindingInvoker implements HttpBindingInvoker {

    private static final Logger LOG = LoggerFactory.getLogger(JdkHttpBindingInvoker.class);
    private static final Set<String> IDEMPOTENT_METHODS = Set.of("GET", "PUT", "DELETE");
    private static final Set<Integer> RETRYABLE_STATUSES = Set.of(502, 503, 504);
    private static final Pattern PATH_PLACEHOLDER = Pattern.compile("\\{([^}]+)}");

    private final HttpClient httpClient;
    private final PortloomDocument document;
    private final PortloomProperties properties;
    private final ObjectMapper objectMapper;

    public JdkHttpBindingInvoker(
            PortloomDocument document,
            PortloomProperties properties,
            ObjectMapper objectMapper) {
        this(HttpClient.newHttpClient(), document, properties, objectMapper);
    }

    public JdkHttpBindingInvoker(
            HttpClient httpClient,
            PortloomDocument document,
            PortloomProperties properties,
            ObjectMapper objectMapper) {
        this.httpClient = httpClient;
        this.document = document;
        this.properties = properties;
        this.objectMapper = objectMapper;
    }

    @Override
    public Optional<Object> invoke(
            String sliceName,
            String flowName,
            HttpBindingSpec binding,
            HttpBindingSpec.HttpOpSpec op,
            Object keyOrNull,
            Object requestPayload,
            String idempotencyKey,
            Class<?> expectedResponseType,
            ExecutionContext context) {
        String upstreamName = binding.upstream();
        PortloomProperties.UpstreamClientProperties clientProps = properties.getUpstreams().get(upstreamName);
        if (clientProps == null || clientProps.getBaseUrl() == null || clientProps.getBaseUrl().isBlank()) {
            throw new UpstreamUnavailableException(
                    upstreamName,
                    503,
                    false,
                    "No base-url configured for upstream '" + upstreamName + "' (set portloom.upstreams."
                            + upstreamName + ".base-url)",
                    null);
        }

        UpstreamSpec upstreamSpec = document.extension().upstreams().get(upstreamName);
        ResolvedTarget target = resolveMethodAndPath(upstreamName, op);
        String resolvedPath = substitutePathParams(target.path(), keyOrNull, requestPayload);
        String baseUrl = stripTrailingSlash(clientProps.getBaseUrl());
        URI uri = URI.create(baseUrl + resolvedPath);

        Duration timeout = resolveTimeout(clientProps, upstreamSpec);
        RetryPolicySpec retryPolicy = upstreamSpec == null || upstreamSpec.resilience() == null
                ? null
                : upstreamSpec.resilience().retry();
        boolean canRetry = retryPolicy != null
                && retryPolicy.maxAttempts() > 1
                && (IDEMPOTENT_METHODS.contains(target.method())
                        || (idempotencyKey != null && !idempotencyKey.isBlank()));
        int maxAttempts = canRetry ? retryPolicy.maxAttempts() : 1;

        HttpRequest httpRequest = buildRequest(target.method(), uri, timeout, clientProps, requestPayload, idempotencyKey, context);

        Exception lastError = null;
        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                HttpResponse<String> response = httpClient.send(httpRequest, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                int status = response.statusCode();
                if (status == 404) {
                    return Optional.empty();
                }
                if (status >= 200 && status < 300) {
                    return parseSuccessBody(status, response.body(), expectedResponseType);
                }
                if (RETRYABLE_STATUSES.contains(status) && attempt < maxAttempts) {
                    backoff(retryPolicy, attempt);
                    continue;
                }
                throw translateErrorResponse(upstreamName, status, response.body());
            } catch (HttpTimeoutException ex) {
                lastError = ex;
                if (attempt >= maxAttempts) {
                    throw new UpstreamUnavailableException(upstreamName, "Request timed out after " + timeout, ex);
                }
                backoff(retryPolicy, attempt);
            } catch (IOException ex) {
                lastError = ex;
                if (attempt >= maxAttempts) {
                    throw new UpstreamUnavailableException(upstreamName, "I/O failure calling upstream: " + ex.getMessage(), ex);
                }
                backoff(retryPolicy, attempt);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                throw new UpstreamUnavailableException(upstreamName, "Interrupted calling upstream", ex);
            }
        }
        throw new UpstreamUnavailableException(upstreamName, "Upstream call failed after retries", lastError);
    }

    private record ResolvedTarget(String method, String path) {}

    private ResolvedTarget resolveMethodAndPath(String upstreamName, HttpBindingSpec.HttpOpSpec op) {
        if (op.method() != null && op.path() != null) {
            return new ResolvedTarget(op.method().toUpperCase(Locale.ROOT), op.path());
        }
        UpstreamDocument upDoc = document.upstreamDocuments().get(upstreamName);
        if (upDoc != null && op.operationId() != null) {
            UpstreamDocument.UpstreamOperation upOp = upDoc.operationsById().get(op.operationId());
            if (upOp != null) {
                return new ResolvedTarget(upOp.method().toUpperCase(Locale.ROOT), upOp.path());
            }
        }
        throw new IllegalStateException("Cannot resolve HTTP method/path for upstream '" + upstreamName
                + "' op '" + op.name() + "'");
    }

    private HttpRequest buildRequest(
            String method,
            URI uri,
            Duration timeout,
            PortloomProperties.UpstreamClientProperties clientProps,
            Object requestPayload,
            String idempotencyKey,
            ExecutionContext context) {
        HttpRequest.Builder reqBuilder = HttpRequest.newBuilder(uri)
                .timeout(timeout)
                .header("Accept", "application/json, application/problem+json");
        if (clientProps.getDefaultHeaders() != null) {
            clientProps.getDefaultHeaders().forEach(reqBuilder::header);
        }
        if (idempotencyKey != null && !idempotencyKey.isBlank()) {
            reqBuilder.header("Idempotency-Key", idempotencyKey);
        }
        if (context != null && context.correlationId() != null && !context.correlationId().isBlank()) {
            reqBuilder.header("X-Correlation-Id", context.correlationId());
        }
        if (context != null && context.traceparent() != null && !context.traceparent().isBlank()) {
            reqBuilder.header("traceparent", context.traceparent());
        }

        if ("GET".equals(method) || "DELETE".equals(method) || requestPayload == null) {
            reqBuilder.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            try {
                String json = objectMapper.writeValueAsString(requestPayload);
                reqBuilder.header("Content-Type", "application/json");
                reqBuilder.method(method, HttpRequest.BodyPublishers.ofString(json, StandardCharsets.UTF_8));
            } catch (IOException ex) {
                throw new IllegalStateException("Failed to serialize HTTP binding request payload", ex);
            }
        }
        return reqBuilder.build();
    }

    private Optional<Object> parseSuccessBody(int status, String body, Class<?> expectedResponseType) {
        if (status == 204 || body == null || body.isBlank()) {
            return Optional.empty();
        }
        try {
            if (expectedResponseType != null) {
                return Optional.ofNullable(objectMapper.readValue(body, expectedResponseType));
            }
            return Optional.ofNullable(objectMapper.readValue(body, Object.class));
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to deserialize HTTP binding response body", ex);
        }
    }

    private RuntimeException translateErrorResponse(String upstreamName, int status, String body) {
        String errorCode = null;
        try {
            if (body != null && body.stripLeading().startsWith("{")) {
                JsonNode node = objectMapper.readTree(body);
                if (node.has("errorCode") && node.get("errorCode").isTextual()) {
                    errorCode = node.get("errorCode").asText();
                }
            }
        } catch (IOException ignored) {
            // Do not echo raw upstream response bodies
        }

        LOG.warn("Upstream '{}' returned HTTP {}", upstreamName, status);

        if (status == 400) {
            return DomainValidationException.of(
                    upstreamName,
                    "request",
                    "Upstream '" + upstreamName + "' rejected request with HTTP 400");
        }
        if (status == 409) {
            if ("OPTIMISTIC_LOCK_CONFLICT".equals(errorCode)) {
                return new OptimisticLockConflictException(upstreamName, "remote", -1L, -1L);
            }
            return new InvalidStateDomainException(upstreamName, "remote", "CONFLICT", List.of());
        }
        if (status == 422) {
            return new DomainRuntimeException(
                    errorCode == null ? "UPSTREAM_DOMAIN_ERROR" : errorCode,
                    "Upstream '" + upstreamName + "' rejected request with HTTP 422",
                    Map.of("upstream", upstreamName, "status", status));
        }
        return new UpstreamUnavailableException(
                upstreamName,
                status,
                RETRYABLE_STATUSES.contains(status),
                "Upstream '" + upstreamName + "' returned HTTP " + status,
                null);
    }

    static String substitutePathParams(String pathTemplate, Object keyOrNull, Object requestPayload) {
        Matcher matcher = PATH_PLACEHOLDER.matcher(pathTemplate);
        StringBuilder out = new StringBuilder();
        while (matcher.find()) {
            String paramName = matcher.group(1);
            Object val = null;
            if (keyOrNull != null) {
                val = keyOrNull;
            } else if (requestPayload != null && (requestPayload.getClass().isRecord() || requestPayload instanceof Map<?, ?>)) {
                try {
                    val = FieldAccessor.readPath(requestPayload, paramName);
                } catch (RuntimeException ignored) {
                    val = null;
                }
            }
            if (val == null) {
                throw new IllegalArgumentException("Missing path parameter '" + paramName
                        + "' for HTTP binding path '" + pathTemplate + "'");
            }
            String encoded = encodePathSegment(val.toString());
            matcher.appendReplacement(out, Matcher.quoteReplacement(encoded));
        }
        matcher.appendTail(out);
        return out.toString();
    }

    static String encodePathSegment(String raw) {
        byte[] bytes = raw.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder(bytes.length + 16);
        for (byte b : bytes) {
            int c = b & 0xFF;
            if ((c >= 'a' && c <= 'z')
                    || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9')
                    || c == '-'
                    || c == '.'
                    || c == '_'
                    || c == '~') {
                sb.append((char) c);
            } else {
                sb.append('%');
                sb.append(Character.toUpperCase(Character.forDigit((c >> 4) & 0xF, 16)));
                sb.append(Character.toUpperCase(Character.forDigit(c & 0xF, 16)));
            }
        }
        return sb.toString();
    }

    private static Duration resolveTimeout(
            PortloomProperties.UpstreamClientProperties clientProps,
            UpstreamSpec upstreamSpec) {
        if (clientProps.getTimeout() != null) {
            return clientProps.getTimeout();
        }
        if (upstreamSpec != null && upstreamSpec.resilience() != null && upstreamSpec.resilience().timeout() != null) {
            return upstreamSpec.resilience().timeout();
        }
        return Duration.ofSeconds(2);
    }

    private static void backoff(RetryPolicySpec retryPolicy, int attempt) {
        long baseMillis = Math.max(1L, retryPolicy.initialDelay().toMillis());
        long delayMillis = switch (retryPolicy.backoff()) {
            case "fixed" -> baseMillis;
            case "exponential" -> baseMillis * (1L << Math.min(attempt - 1, 10));
            default -> {
                long exp = baseMillis * (1L << Math.min(attempt - 1, 10));
                yield ThreadLocalRandom.current().nextLong(Math.max(1L, exp / 2), exp + 1);
            }
        };
        try {
            Thread.sleep(Math.min(delayMillis, 2000L));
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        }
    }

    private static String stripTrailingSlash(String url) {
        return url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
    }
}
