package dev.portloom.spec.model;

import java.time.Duration;

/**
 * Retry resilience configuration matching {@code $defs/ResiliencePolicy.properties.retry}.
 */
public record RetryPolicySpec(
        int maxAttempts,
        String backoff,
        Duration initialDelay) {

    public RetryPolicySpec {
        backoff = (backoff == null || backoff.isBlank()) ? "exponential-jitter" : backoff;
        initialDelay = initialDelay == null ? Duration.ofMillis(200) : initialDelay;
    }
}
