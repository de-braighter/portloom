package dev.portloom.spec.model;

import java.time.Duration;

/**
 * Circuit-breaker resilience configuration matching {@code $defs/ResiliencePolicy.properties.circuitBreaker}.
 */
public record CircuitBreakerPolicySpec(
        double failureRateThreshold,
        Duration openDuration) {

    public CircuitBreakerPolicySpec {
        openDuration = openDuration == null ? Duration.ofSeconds(15) : openDuration;
    }
}
