package dev.portloom.spec.model;

import java.time.Duration;

/**
 * Resilience policy combining timeout, retry, and circuit breaker configuration.
 */
public record ResiliencePolicySpec(
        Duration timeout,
        RetryPolicySpec retry,
        CircuitBreakerPolicySpec circuitBreaker) {
}
