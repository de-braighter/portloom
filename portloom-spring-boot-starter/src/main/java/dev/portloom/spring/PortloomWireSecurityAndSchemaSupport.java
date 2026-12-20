package dev.portloom.spring;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.runtime.registry.ResolvedHttpRoute;
import dev.portloom.spec.model.PortloomDocument;
import org.springframework.http.HttpHeaders;
import org.springframework.web.servlet.function.ServerRequest;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.io.IOException;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.RSAPublicKeySpec;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;

/**
 * Enforces OpenAPI 3.1 wire schema constraints (path params + JSON request bodies) and optional
 * OIDC/JWKS RS256 or HS256 Bearer JWT authentication + scope checks.
 */
public final class PortloomWireSecurityAndSchemaSupport {

    private static final Pattern EMAIL_PATTERN = Pattern.compile("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$");
    private static final long JWKS_REFRESH_COOLDOWN_NANOS = Duration.ofSeconds(5).toNanos();

    private final PortloomDocument document;
    private final PortloomProperties.SecurityProperties securityProps;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private final Map<String, PublicKey> jwksCache = new ConcurrentHashMap<>();
    private final AtomicLong lastJwksRefreshNanos = new AtomicLong(0L);
    private final Object jwksRefreshLock = new Object();

    public PortloomWireSecurityAndSchemaSupport(
            PortloomDocument document,
            PortloomProperties.SecurityProperties securityProps,
            ObjectMapper objectMapper) {
        this.document = document;
        this.securityProps = securityProps == null ? new PortloomProperties.SecurityProperties() : securityProps;
        if (this.securityProps.getJwksUrl() != null && !this.securityProps.getJwksUrl().isBlank()) {
            validateJwksUri(this.securityProps.getJwksUrl());
        }
        this.objectMapper = objectMapper;
        this.httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    }

    public boolean isSecurityEnabled() {
        return securityProps.isEnabled();
    }

    public Map<String, Object> authenticateAndAuthorize(ResolvedHttpRoute route, ServerRequest request) {
        List<String> requiredScopes = resolveRequiredScopes(route);
        String authHeader = request.headers().firstHeader(HttpHeaders.AUTHORIZATION);
        return authenticateAndAuthorizeHeader(authHeader, route.operationId(), requiredScopes);
    }

    public Map<String, Object> authenticateAndAuthorizeHeader(
            String authHeader,
            String operationId,
            List<String> requiredScopes) {
        boolean hasBearer = authHeader != null && authHeader.regionMatches(true, 0, "Bearer ", 0, 7);

        if (!securityProps.isEnabled()) {
            if (hasBearer && hasConfiguredVerifier()) {
                return verifyJwtAndExtractActor(authHeader.substring(7).trim());
            }
            return null;
        }

        if (requiredScopes == null) {
            // Operation has no security requirement; still extract actor if a valid Bearer token is present
            if (hasBearer && hasConfiguredVerifier()) {
                return verifyJwtAndExtractActor(authHeader.substring(7).trim());
            }
            return null;
        }

        if (!hasBearer) {
            throw PortloomAuthException.unauthorized("Missing Bearer token for secured operation '" + operationId + "'");
        }
        Map<String, Object> actor = verifyJwtAndExtractActor(authHeader.substring(7).trim());

        Set<String> granted = new LinkedHashSet<>();
        addStrings(granted, actor.get("scopes"));

        for (String required : requiredScopes) {
            if (!granted.contains(required)) {
                throw PortloomAuthException.forbidden(required, operationId);
            }
        }
        return actor;
    }

    public void validatePathParameters(ResolvedHttpRoute route, ServerRequest request) {
        JsonNode opNode = findOperationNode(route);
        if (opNode == null) {
            return;
        }
        validateParameterArray(opNode.path("parameters"), route, request);
        JsonNode pathNode = document.rawTree().path("paths").path(route.path());
        validateParameterArray(pathNode.path("parameters"), route, request);
    }

    public void validateRequestBody(ResolvedHttpRoute route, JsonNode bodyNode) {
        JsonNode opNode = findOperationNode(route);
        if (opNode == null) {
            return;
        }
        JsonNode reqBody = opNode.path("requestBody");
        boolean required = reqBody.path("required").asBoolean(false);
        JsonNode schemaNode = reqBody.path("content").path("application/json").path("schema");
        if (schemaNode.isMissingNode() || schemaNode.isNull()) {
            return;
        }

        if (bodyNode == null || bodyNode.isNull() || bodyNode.isMissingNode()) {
            if (required) {
                throw DomainValidationException.of(route.operationId(), "body", "request body is required");
            }
            return;
        }

        JsonNode targetToValidate = bodyNode;
        if (route.searchRoute() && bodyNode.isObject() && bodyNode.has("filters") && bodyNode.get("filters").isObject()) {
            targetToValidate = bodyNode.get("filters");
        }

        validateJsonNode(route.operationId(), "$", targetToValidate, schemaNode);
    }

    private void validateParameterArray(JsonNode paramsNode, ResolvedHttpRoute route, ServerRequest request) {
        if (paramsNode == null || !paramsNode.isArray()) {
            return;
        }
        for (JsonNode param : paramsNode) {
            if (!"path".equals(param.path("in").asText())) {
                continue;
            }
            String name = param.path("name").asText("");
            if (name.isEmpty() || !request.pathVariables().containsKey(name)) {
                continue;
            }
            String rawVal = request.pathVariable(name);
            JsonNode schema = resolveRef(param.path("schema"));
            String format = schema.path("format").asText("");
            String type = schema.path("type").asText("");
            if ("uuid".equals(format)) {
                try {
                    UUID.fromString(rawVal);
                } catch (IllegalArgumentException ex) {
                    throw DomainValidationException.of(route.operationId(), name, "must be a valid UUID");
                }
            } else if ("integer".equals(type)) {
                try {
                    Long.parseLong(rawVal);
                } catch (NumberFormatException ex) {
                    throw DomainValidationException.of(route.operationId(), name, "must be an integer");
                }
            }
        }
    }

    private void validateJsonNode(String scope, String path, JsonNode value, JsonNode rawSchema) {
        JsonNode schema = resolveRef(rawSchema);
        if (schema == null || schema.isMissingNode() || schema.isNull()) {
            return;
        }
        if (value == null || value.isNull()) {
            if (isNullable(schema)) {
                return;
            }
            throw DomainValidationException.of(scope, path, "must not be null");
        }

        String expectedType = extractPrimaryType(schema);
        if (expectedType != null) {
            switch (expectedType) {
                case "object" -> {
                    if (!value.isObject()) {
                        throw DomainValidationException.of(scope, path, "must be a JSON object");
                    }
                    validateObjectNode(scope, path, value, schema);
                }
                case "array" -> {
                    if (!value.isArray()) {
                        throw DomainValidationException.of(scope, path, "must be a JSON array");
                    }
                    validateArrayNode(scope, path, value, schema);
                }
                case "string" -> {
                    if (!value.isTextual()) {
                        throw DomainValidationException.of(scope, path, "must be a string");
                    }
                    validateStringNode(scope, path, value.asText(), schema);
                }
                case "integer" -> {
                    if (!value.isIntegralNumber()) {
                        throw DomainValidationException.of(scope, path, "must be an integer");
                    }
                    validateNumberBounds(scope, path, new BigDecimal(value.asText()), schema);
                }
                case "number" -> {
                    if (!value.isNumber()) {
                        throw DomainValidationException.of(scope, path, "must be a number");
                    }
                    validateNumberBounds(scope, path, value.decimalValue(), schema);
                }
                case "boolean" -> {
                    if (!value.isBoolean()) {
                        throw DomainValidationException.of(scope, path, "must be a boolean");
                    }
                }
                default -> {
                    // Unconstrained
                }
            }
        }
    }

    private void validateObjectNode(String scope, String path, JsonNode obj, JsonNode schema) {
        JsonNode reqNode = schema.get("required");
        if (reqNode != null && reqNode.isArray()) {
            for (JsonNode reqField : reqNode) {
                String fieldName = reqField.asText();
                if (!obj.has(fieldName) || obj.get(fieldName).isNull()) {
                    JsonNode propSchema = resolveRef(schema.path("properties").path(fieldName));
                    if (!obj.has(fieldName) || !isNullable(propSchema)) {
                        throw DomainValidationException.of(scope, qualify(path, fieldName), "is required");
                    }
                }
            }
        }

        JsonNode props = schema.path("properties");
        boolean disallowAdditional = schema.has("additionalProperties")
                && schema.get("additionalProperties").isBoolean()
                && !schema.get("additionalProperties").asBoolean();

        obj.fields().forEachRemaining(entry -> {
            String fieldName = entry.getKey();
            JsonNode fieldVal = entry.getValue();
            if (props.isObject() && props.has(fieldName)) {
                validateJsonNode(scope, qualify(path, fieldName), fieldVal, props.get(fieldName));
            } else if (disallowAdditional) {
                throw DomainValidationException.of(scope, qualify(path, fieldName), "unknown property is not allowed");
            } else if (schema.has("additionalProperties") && schema.get("additionalProperties").isObject()) {
                validateJsonNode(scope, qualify(path, fieldName), fieldVal, schema.get("additionalProperties"));
            }
        });
    }

    private void validateArrayNode(String scope, String path, JsonNode arr, JsonNode schema) {
        if (schema.has("minItems") && arr.size() < schema.get("minItems").asInt()) {
            throw DomainValidationException.of(
                    scope, path, "must contain at least " + schema.get("minItems").asInt() + " item(s)");
        }
        if (schema.has("maxItems") && arr.size() > schema.get("maxItems").asInt()) {
            throw DomainValidationException.of(
                    scope, path, "must contain at most " + schema.get("maxItems").asInt() + " item(s)");
        }
        if (schema.path("uniqueItems").asBoolean(false)) {
            Set<JsonNode> seen = new HashSet<>();
            for (JsonNode item : arr) {
                if (!seen.add(item)) {
                    throw DomainValidationException.of(scope, path, "must contain unique items");
                }
            }
        }
        JsonNode itemSchema = schema.get("items");
        if (itemSchema != null && itemSchema.isObject()) {
            for (int i = 0; i < arr.size(); i++) {
                validateJsonNode(scope, path + "[" + i + "]", arr.get(i), itemSchema);
            }
        }
    }

    private void validateStringNode(String scope, String path, String text, JsonNode schema) {
        if (schema.has("minLength") && text.length() < schema.get("minLength").asInt()) {
            throw DomainValidationException.of(
                    scope, path, "length must be >= " + schema.get("minLength").asInt());
        }
        if (schema.has("maxLength") && text.length() > schema.get("maxLength").asInt()) {
            throw DomainValidationException.of(
                    scope, path, "length must be <= " + schema.get("maxLength").asInt());
        }
        if (schema.has("pattern")) {
            String regex = schema.get("pattern").asText();
            if (!Pattern.compile(regex).matcher(text).find()) {
                throw DomainValidationException.of(scope, path, "does not match pattern " + regex);
            }
        }
        if (schema.has("enum") && schema.get("enum").isArray()) {
            boolean matched = false;
            for (JsonNode allowed : schema.get("enum")) {
                if (text.equals(allowed.asText())) {
                    matched = true;
                    break;
                }
            }
            if (!matched) {
                throw DomainValidationException.of(scope, path, "is not a valid enum value");
            }
        }
        String format = schema.path("format").asText("");
        switch (format) {
            case "uuid" -> {
                try {
                    UUID.fromString(text);
                } catch (IllegalArgumentException ex) {
                    throw DomainValidationException.of(scope, path, "must be a valid UUID");
                }
            }
            case "decimal" -> {
                try {
                    new BigDecimal(text);
                } catch (NumberFormatException ex) {
                    throw DomainValidationException.of(scope, path, "must be a valid decimal string");
                }
            }
            case "date-time" -> {
                try {
                    OffsetDateTime.parse(text);
                } catch (RuntimeException ex) {
                    throw DomainValidationException.of(scope, path, "must be an ISO-8601 date-time");
                }
            }
            case "duration" -> {
                try {
                    Duration.parse(text);
                } catch (RuntimeException ex) {
                    throw DomainValidationException.of(scope, path, "must be an ISO-8601 duration");
                }
            }
            case "email" -> {
                if (!EMAIL_PATTERN.matcher(text).matches()) {
                    throw DomainValidationException.of(scope, path, "must be a valid email address");
                }
            }
            default -> {
                // Other formats are informational
            }
        }
    }

    private void validateNumberBounds(String scope, String path, BigDecimal num, JsonNode schema) {
        if (schema.has("minimum")) {
            BigDecimal min = schema.get("minimum").decimalValue();
            if (num.compareTo(min) < 0) {
                throw DomainValidationException.of(scope, path, "must be >= " + min);
            }
        }
        if (schema.has("maximum")) {
            BigDecimal max = schema.get("maximum").decimalValue();
            if (num.compareTo(max) > 0) {
                throw DomainValidationException.of(scope, path, "must be <= " + max);
            }
        }
    }

    private JsonNode resolveRef(JsonNode schemaNode) {
        if (schemaNode == null || !schemaNode.isObject() || !schemaNode.has("$ref")) {
            return schemaNode;
        }
        String ref = schemaNode.get("$ref").asText("");
        if (ref.startsWith("#/components/schemas/")) {
            String name = ref.substring("#/components/schemas/".length());
            return document.rawTree().path("components").path("schemas").path(name);
        }
        if (ref.startsWith("#/x-portloom/types/")) {
            String name = ref.substring("#/x-portloom/types/".length());
            return document.rawTree().path("x-portloom").path("types").path(name);
        }
        return schemaNode;
    }

    private static String extractPrimaryType(JsonNode schema) {
        JsonNode t = schema.get("type");
        if (t == null) {
            return schema.has("properties") ? "object" : null;
        }
        if (t.isTextual()) {
            return t.asText();
        }
        if (t.isArray()) {
            for (JsonNode elem : t) {
                if (!"null".equals(elem.asText())) {
                    return elem.asText();
                }
            }
        }
        return null;
    }

    private static boolean isNullable(JsonNode schema) {
        if (schema == null || !schema.isObject()) {
            return false;
        }
        JsonNode t = schema.get("type");
        if (t != null && t.isArray()) {
            for (JsonNode elem : t) {
                if ("null".equals(elem.asText())) {
                    return true;
                }
            }
        }
        return false;
    }

    private static String qualify(String base, String field) {
        return "$".equals(base) ? field : (base + "." + field);
    }

    private JsonNode findOperationNode(ResolvedHttpRoute route) {
        if (document == null || document.rawTree() == null) {
            return null;
        }
        JsonNode opNode = document.rawTree()
                .path("paths")
                .path(route.path())
                .path(route.method().toLowerCase(Locale.ROOT));
        return opNode.isObject() ? opNode : null;
    }

    /**
     * Returns {@code null} when the operation is public (no OpenAPI {@code security} requirement),
     * or a (possibly empty) list of required scopes when Bearer authentication is required.
     */
    private List<String> resolveRequiredScopes(ResolvedHttpRoute route) {
        JsonNode opNode = findOperationNode(route);
        JsonNode secNode = (opNode != null && opNode.has("security"))
                ? opNode.get("security")
                : document.rawTree().get("security");
        if (secNode == null || !secNode.isArray() || secNode.isEmpty()) {
            return null;
        }
        List<String> scopes = new ArrayList<>();
        for (JsonNode requirement : secNode) {
            if (requirement.isObject()) {
                requirement.fields().forEachRemaining(entry -> {
                    if (entry.getValue().isArray()) {
                        entry.getValue().forEach(s -> scopes.add(s.asText()));
                    }
                });
            }
        }
        return scopes;
    }

    private boolean hasConfiguredVerifier() {
        return (securityProps.getHmacSecret() != null && !securityProps.getHmacSecret().isBlank())
                || (securityProps.getJwksUrl() != null && !securityProps.getJwksUrl().isBlank());
    }

    private Map<String, Object> verifyJwtAndExtractActor(String jwt) {
        String[] parts = jwt.split("\\.");
        if (parts.length != 3) {
            throw PortloomAuthException.unauthorized("Malformed JWT token");
        }
        try {
            byte[] headerBytes = Base64.getUrlDecoder().decode(parts[0]);
            byte[] payloadBytes = Base64.getUrlDecoder().decode(parts[1]);
            byte[] signatureBytes = Base64.getUrlDecoder().decode(parts[2]);

            JsonNode header = objectMapper.readTree(headerBytes);
            String alg = header.path("alg").asText("");
            String kid = header.path("kid").asText("default");
            byte[] signedInput = (parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII);

            boolean verified = switch (alg) {
                case "HS256" -> verifyHs256(signedInput, signatureBytes);
                case "RS256" -> verifyRs256(kid, signedInput, signatureBytes);
                default -> throw PortloomAuthException.unauthorized("Unsupported JWT alg: " + alg);
            };
            if (!verified) {
                throw PortloomAuthException.unauthorized("Invalid JWT signature");
            }

            JsonNode claims = objectMapper.readTree(payloadBytes);
            if (!claims.has("exp") || !claims.get("exp").isNumber()) {
                throw PortloomAuthException.unauthorized("JWT token is missing required numeric 'exp' claim");
            }
            long expEpochSec = claims.get("exp").asLong();
            if (Instant.now().getEpochSecond() > expEpochSec + 5) {
                throw PortloomAuthException.unauthorized("JWT token has expired");
            }

            Map<String, Object> actor = new LinkedHashMap<>();
            String userId = claims.hasNonNull("userId")
                    ? claims.get("userId").asText()
                    : claims.path("sub").asText(new UUID(0L, 1L).toString());
            actor.put("userId", userId);
            if (claims.hasNonNull("tenantId")) {
                actor.put("tenantId", claims.get("tenantId").asText());
            }
            if (claims.hasNonNull("email")) {
                actor.put("email", claims.get("email").asText());
            }
            if (claims.hasNonNull("displayName")) {
                actor.put("displayName", claims.get("displayName").asText());
            }

            List<String> roles = new ArrayList<>();
            if (claims.has("roles") && claims.get("roles").isArray()) {
                claims.get("roles").forEach(r -> roles.add(r.asText()));
            }
            actor.put("roles", roles);

            List<String> scopes = new ArrayList<>();
            if (claims.has("scopes") && claims.get("scopes").isArray()) {
                claims.get("scopes").forEach(s -> scopes.add(s.asText()));
            } else if (claims.hasNonNull("scope")) {
                for (String s : claims.get("scope").asText().split("\\s+")) {
                    if (!s.isBlank()) {
                        scopes.add(s);
                    }
                }
            }
            actor.put("scopes", scopes);
            return actor;
        } catch (PortloomAuthException ex) {
            throw ex;
        } catch (Exception ex) {
            throw PortloomAuthException.unauthorized("Failed to verify JWT token");
        }
    }

    private boolean verifyHs256(byte[] signedInput, byte[] signatureBytes) throws Exception {
        String secret = securityProps.getHmacSecret();
        if (secret == null || secret.isBlank()) {
            throw PortloomAuthException.unauthorized("HS256 token presented but no hmac-secret is configured");
        }
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        byte[] computed = mac.doFinal(signedInput);
        return MessageDigest.isEqual(computed, signatureBytes);
    }

    private boolean verifyRs256(String kid, byte[] signedInput, byte[] signatureBytes) throws Exception {
        String jwksUrl = securityProps.getJwksUrl();
        if (jwksUrl == null || jwksUrl.isBlank()) {
            throw PortloomAuthException.unauthorized("RS256 token presented but no jwks-url is configured");
        }
        URI validatedUri = validateJwksUri(jwksUrl);
        PublicKey key = jwksCache.get(kid);
        if (key == null) {
            maybeRefreshJwks(validatedUri, kid);
            key = jwksCache.get(kid);
        }
        if (key == null) {
            throw PortloomAuthException.unauthorized("Unknown JWK kid: " + kid);
        }
        Signature sig = Signature.getInstance("SHA256withRSA");
        sig.initVerify(key);
        sig.update(signedInput);
        return sig.verify(signatureBytes);
    }

    private void maybeRefreshJwks(URI jwksUri, String missingKid) throws IOException, InterruptedException {
        long now = System.nanoTime();
        long last = lastJwksRefreshNanos.get();
        if (last != 0L && (now - last) < JWKS_REFRESH_COOLDOWN_NANOS) {
            return;
        }
        synchronized (jwksRefreshLock) {
            if (jwksCache.containsKey(missingKid)) {
                return;
            }
            long nowLocked = System.nanoTime();
            long lastLocked = lastJwksRefreshNanos.get();
            if (lastLocked != 0L && (nowLocked - lastLocked) < JWKS_REFRESH_COOLDOWN_NANOS) {
                return;
            }
            lastJwksRefreshNanos.set(nowLocked);
            refreshJwks(jwksUri);
        }
    }

    private void refreshJwks(URI jwksUri) throws IOException, InterruptedException {
        HttpRequest req = HttpRequest.newBuilder(jwksUri)
                .timeout(Duration.ofSeconds(2))
                .GET()
                .build();
        HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() != 200) {
            throw PortloomAuthException.unauthorized("JWKS endpoint returned HTTP " + res.statusCode());
        }
        JsonNode root = objectMapper.readTree(res.body());
        JsonNode keys = root.path("keys");
        if (!keys.isArray()) {
            return;
        }
        for (JsonNode jwk : keys) {
            if (!"RSA".equals(jwk.path("kty").asText())) {
                continue;
            }
            String kid = jwk.path("kid").asText("default");
            BigInteger modulus = new BigInteger(1, Base64.getUrlDecoder().decode(jwk.path("n").asText()));
            BigInteger exponent = new BigInteger(1, Base64.getUrlDecoder().decode(jwk.path("e").asText()));
            try {
                PublicKey pub = KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(modulus, exponent));
                jwksCache.put(kid, pub);
            } catch (Exception ignored) {
                // Skip invalid JWK entry
            }
        }
    }

    static URI validateJwksUri(String jwksUrl) {
        URI uri;
        try {
            uri = URI.create(jwksUrl.trim());
        } catch (IllegalArgumentException ex) {
            throw new IllegalArgumentException("Invalid jwks-url URI syntax", ex);
        }
        String scheme = uri.getScheme();
        if (scheme == null
                || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))
                || uri.getHost() == null
                || uri.getHost().isBlank()) {
            throw new IllegalArgumentException("jwks-url must use http:// or https:// scheme with a valid host");
        }
        return uri;
    }

    private static void addStrings(Set<String> target, Object source) {
        if (source instanceof Iterable<?> iter) {
            for (Object item : iter) {
                if (item != null) {
                    target.add(item.toString());
                }
            }
        }
    }
}
