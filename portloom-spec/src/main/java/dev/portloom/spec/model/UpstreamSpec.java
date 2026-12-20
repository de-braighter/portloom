package dev.portloom.spec.model;

/**
 * External upstream dependency declared under {@code x-portloom.upstreams}.
 */
public record UpstreamSpec(
        String name,
        String spec,
        String authProfile,
        ResiliencePolicySpec resilience) {
}
