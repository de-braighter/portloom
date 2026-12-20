package dev.portloom.spring;

import org.springframework.boot.context.properties.ConfigurationProperties;

import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Configuration properties for mounting a Portloom specification inside Spring Boot 3.
 */
@ConfigurationProperties(prefix = "portloom")
public class PortloomProperties {

    private String specLocation = "classpath:openapi.yaml";
    private String basePackage = "";
    private String openApiPath = "/openapi.json";
    private boolean autoCreateSchema = false;
    private Map<String, UpstreamClientProperties> upstreams = new LinkedHashMap<>();
    private SecurityProperties security = new SecurityProperties();
    private TestControlProperties testControl = new TestControlProperties();
    private BackgroundWorkerProperties backgroundWorker = new BackgroundWorkerProperties();

    public String getSpecLocation() {
        return specLocation;
    }

    public void setSpecLocation(String specLocation) {
        this.specLocation = specLocation;
    }

    public String getBasePackage() {
        return basePackage;
    }

    public void setBasePackage(String basePackage) {
        this.basePackage = basePackage;
    }

    public String getOpenApiPath() {
        return openApiPath;
    }

    public void setOpenApiPath(String openApiPath) {
        this.openApiPath = openApiPath;
    }

    public boolean isAutoCreateSchema() {
        return autoCreateSchema;
    }

    public void setAutoCreateSchema(boolean autoCreateSchema) {
        this.autoCreateSchema = autoCreateSchema;
    }

    public Map<String, UpstreamClientProperties> getUpstreams() {
        return upstreams;
    }

    public void setUpstreams(Map<String, UpstreamClientProperties> upstreams) {
        this.upstreams = upstreams == null ? new LinkedHashMap<>() : upstreams;
    }

    public SecurityProperties getSecurity() {
        return security;
    }

    public void setSecurity(SecurityProperties security) {
        this.security = security == null ? new SecurityProperties() : security;
    }

    public TestControlProperties getTestControl() {
        return testControl;
    }

    public void setTestControl(TestControlProperties testControl) {
        this.testControl = testControl == null ? new TestControlProperties() : testControl;
    }

    public BackgroundWorkerProperties getBackgroundWorker() {
        return backgroundWorker;
    }

    public void setBackgroundWorker(BackgroundWorkerProperties backgroundWorker) {
        this.backgroundWorker = backgroundWorker == null ? new BackgroundWorkerProperties() : backgroundWorker;
    }

    public static class SecurityProperties {
        private boolean enabled = false;
        private String hmacSecret = "";
        private String jwksUrl = "";

        public boolean isEnabled() {
            return enabled;
        }

        public void setEnabled(boolean enabled) {
            this.enabled = enabled;
        }

        public String getHmacSecret() {
            return hmacSecret;
        }

        public void setHmacSecret(String hmacSecret) {
            this.hmacSecret = hmacSecret;
        }

        public String getJwksUrl() {
            return jwksUrl;
        }

        public void setJwksUrl(String jwksUrl) {
            this.jwksUrl = jwksUrl;
        }
    }

    public static class TestControlProperties {
        private boolean enabled = false;
        private String host = "127.0.0.1";
        private int port = 0;

        public boolean isEnabled() {
            return enabled;
        }

        public void setEnabled(boolean enabled) {
            this.enabled = enabled;
        }

        public String getHost() {
            return host;
        }

        public void setHost(String host) {
            this.host = host;
        }

        public int getPort() {
            return port;
        }

        public void setPort(int port) {
            this.port = port;
        }
    }

    public static class UpstreamClientProperties {
        private String baseUrl;
        private Duration timeout;
        private Map<String, String> defaultHeaders = new LinkedHashMap<>();

        public String getBaseUrl() {
            return baseUrl;
        }

        public void setBaseUrl(String baseUrl) {
            this.baseUrl = baseUrl;
        }

        public Duration getTimeout() {
            return timeout;
        }

        public void setTimeout(Duration timeout) {
            this.timeout = timeout;
        }

        public Map<String, String> getDefaultHeaders() {
            return defaultHeaders;
        }

        public void setDefaultHeaders(Map<String, String> defaultHeaders) {
            this.defaultHeaders = defaultHeaders == null ? new LinkedHashMap<>() : defaultHeaders;
        }
    }

    public static class BackgroundWorkerProperties {
        private boolean enabled = false;
        private long pollIntervalMs = 250L;

        public boolean isEnabled() {
            return enabled;
        }

        public void setEnabled(boolean enabled) {
            this.enabled = enabled;
        }

        public long getPollIntervalMs() {
            return pollIntervalMs;
        }

        public void setPollIntervalMs(long pollIntervalMs) {
            this.pollIntervalMs = Math.max(10L, pollIntervalMs);
        }
    }
}
