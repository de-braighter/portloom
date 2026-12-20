package dev.portloom.e2e.engine;

import dev.portloom.e2e.harness.TestOidcJwtIssuer;
import dev.portloom.e2e.harness.UpstreamHttpStubServer;
import dev.portloom.e2e.model.E2eManifest;

/**
 * Runtime target configuration for {@link PortloomE2eEngine}.
 * Keeps all environment URLs ({@code baseUrl}, {@code controlUrl}, {@code dbUrl}) outside {@code e2e.portloom.yaml}
 * so the same manifest executes unaltered against any language stack or deployment.
 */
public record PortloomE2eConfig(
        E2eManifest manifest,
        String baseUrl,
        String controlUrl,
        String openApiPath,
        String dbUrl,
        String dbUser,
        String dbPassword,
        TestOidcJwtIssuer jwtIssuer,
        UpstreamHttpStubServer stubServer,
        boolean securityEnabled) {

    public static Builder builder(E2eManifest manifest, String baseUrl) {
        return new Builder(manifest, baseUrl);
    }

    public static final class Builder {
        private final E2eManifest manifest;
        private final String baseUrl;
        private String controlUrl;
        private String openApiPath = "/openapi.json";
        private String dbUrl;
        private String dbUser = "sa";
        private String dbPassword = "";
        private TestOidcJwtIssuer jwtIssuer;
        private UpstreamHttpStubServer stubServer;
        private boolean securityEnabled = true;

        private Builder(E2eManifest manifest, String baseUrl) {
            this.manifest = manifest;
            this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
        }

        public Builder controlUrl(String controlUrl) {
            this.controlUrl = (controlUrl != null && controlUrl.endsWith("/"))
                    ? controlUrl.substring(0, controlUrl.length() - 1)
                    : controlUrl;
            return this;
        }

        public Builder openApiPath(String openApiPath) {
            this.openApiPath = openApiPath;
            return this;
        }

        public Builder dbUrl(String dbUrl) {
            this.dbUrl = dbUrl;
            return this;
        }

        public Builder dbCredentials(String dbUser, String dbPassword) {
            this.dbUser = dbUser;
            this.dbPassword = dbPassword;
            return this;
        }

        public Builder jwtIssuer(TestOidcJwtIssuer jwtIssuer) {
            this.jwtIssuer = jwtIssuer;
            return this;
        }

        public Builder stubServer(UpstreamHttpStubServer stubServer) {
            this.stubServer = stubServer;
            return this;
        }

        public Builder securityEnabled(boolean securityEnabled) {
            this.securityEnabled = securityEnabled;
            return this;
        }

        public PortloomE2eConfig build() {
            return new PortloomE2eConfig(
                    manifest,
                    baseUrl,
                    controlUrl,
                    openApiPath,
                    dbUrl,
                    dbUser,
                    dbPassword,
                    jwtIssuer,
                    stubServer,
                    securityEnabled);
        }
    }
}
