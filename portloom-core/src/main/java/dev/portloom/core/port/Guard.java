package dev.portloom.core.port;

/**
 * Pure validation guard executed before state mutations or commits.
 * Throws {@code DomainValidationException} (or another semantic domain exception) when violated.
 */
@FunctionalInterface
public interface Guard<T> {
    void check(T target);
}
