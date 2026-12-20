package dev.portloom.spec.model;

/**
 * Owned 1:N relational child table persisted atomically with its aggregate root.
 */
public record RelationalChildTableSpec(
        String table,
        String foreignKey,
        String orderBy) {
}
