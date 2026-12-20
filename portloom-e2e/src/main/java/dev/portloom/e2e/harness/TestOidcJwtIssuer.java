package dev.portloom.e2e.harness;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import dev.portloom.e2e.model.E2eManifest.ActorSpec;

import java.io.IOException;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.time.Instant;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Embedded local OIDC / JWKS RS256 test token issuer serving {@code /.well-known/jwks.json}
 * and signing real RFC 7519 JWTs for declared {@code actors}.
 */
public final class TestOidcJwtIssuer implements AutoCloseable {

    private static final String KID = "portloom-e2e-rs256-1";

    private final ObjectMapper objectMapper = new ObjectMapper();
    private final KeyPair keyPair;
    private final HttpServer server;

    public TestOidcJwtIssuer() {
        try {
            KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
            kpg.initialize(2048);
            this.keyPair = kpg.generateKeyPair();
            this.server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            this.server.createContext("/.well-known/jwks.json", exchange -> {
                byte[] body = jwksJson().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, body.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(body);
                }
            });
            this.server.start();
        } catch (Exception ex) {
            throw new IllegalStateException("Failed to start TestOidcJwtIssuer", ex);
        }
    }

    public String jwksUrl() {
        InetSocketAddress addr = server.getAddress();
        return "http://" + addr.getHostString() + ":" + addr.getPort() + "/.well-known/jwks.json";
    }

    public String signForActor(ActorSpec actor) {
        return signForActorWithScopes(actor, actor.scopes(), actor.roles(), Instant.now().plusSeconds(3600));
    }

    public String signWithoutTenant(ActorSpec actor) {
        return signForActorWithTenantAndScopes(actor, null, actor.scopes(), actor.roles(), Instant.now().plusSeconds(3600));
    }

    public String signForActorWithTenant(ActorSpec actor, String tenantIdOrNull) {
        return signForActorWithTenantAndScopes(
                actor, tenantIdOrNull, actor.scopes(), actor.roles(), Instant.now().plusSeconds(3600));
    }

    public String signForActorWithScopes(
            ActorSpec actor,
            List<String> scopes,
            List<String> roles,
            Instant expiresAt) {
        return signForActorWithTenantAndScopes(actor, actor.tenantId(), scopes, roles, expiresAt);
    }

    public String signForActorWithTenantAndScopes(
            ActorSpec actor,
            String tenantIdOrNull,
            List<String> scopes,
            List<String> roles,
            Instant expiresAt) {
        try {
            Map<String, Object> header = Map.of("alg", "RS256", "typ", "JWT", "kid", KID);
            Map<String, Object> claims = new LinkedHashMap<>();
            if (actor.claims() != null) {
                claims.putAll(actor.claims());
            }
            claims.put("sub", actor.userId());
            claims.put("userId", actor.userId());
            if (tenantIdOrNull != null) {
                claims.put("tenantId", tenantIdOrNull);
            } else {
                claims.remove("tenantId");
            }
            claims.put("roles", roles == null ? List.of() : roles);
            claims.put("scopes", scopes == null ? List.of() : scopes);
            claims.put("iat", Instant.now().getEpochSecond());
            claims.put("exp", expiresAt.getEpochSecond());

            String h64 = base64Url(objectMapper.writeValueAsBytes(header));
            String p64 = base64Url(objectMapper.writeValueAsBytes(claims));
            byte[] signingInput = (h64 + "." + p64).getBytes(StandardCharsets.US_ASCII);

            Signature sig = Signature.getInstance("SHA256withRSA");
            sig.initSign(keyPair.getPrivate());
            sig.update(signingInput);
            String s64 = base64Url(sig.sign());
            return h64 + "." + p64 + "." + s64;
        } catch (Exception ex) {
            throw new IllegalStateException("Failed to sign RS256 test JWT", ex);
        }
    }

    public String issueTamperedToken(ActorSpec actor) {
        String valid = signForActor(actor);
        int lastDot = valid.lastIndexOf('.');
        String sig = valid.substring(lastDot + 1);
        char flipped = sig.charAt(0) == 'A' ? 'B' : 'A';
        return valid.substring(0, lastDot + 1) + flipped + sig.substring(1);
    }

    private String jwksJson() throws IOException {
        RSAPublicKey pub = (RSAPublicKey) keyPair.getPublic();
        Map<String, Object> jwk = new LinkedHashMap<>();
        jwk.put("kty", "RSA");
        jwk.put("use", "sig");
        jwk.put("alg", "RS256");
        jwk.put("kid", KID);
        jwk.put("n", base64UrlUnsigned(pub.getModulus()));
        jwk.put("e", base64UrlUnsigned(pub.getPublicExponent()));
        return objectMapper.writeValueAsString(Map.of("keys", List.of(jwk)));
    }

    private static String base64UrlUnsigned(BigInteger value) {
        byte[] bytes = value.toByteArray();
        if (bytes.length > 1 && bytes[0] == 0) {
            bytes = Arrays.copyOfRange(bytes, 1, bytes.length);
        }
        return base64Url(bytes);
    }

    private static String base64Url(byte[] bytes) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    @Override
    public void close() {
        server.stop(0);
    }
}
