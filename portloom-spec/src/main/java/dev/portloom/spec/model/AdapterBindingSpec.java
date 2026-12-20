package dev.portloom.spec.model;

/**
 * Primitive 2: Unified outbound/storage port binding ({@code relational}, {@code document}, or {@code http}).
 */
public sealed interface AdapterBindingSpec
        permits RelationalBindingSpec, DocumentBindingSpec, HttpBindingSpec {
}
