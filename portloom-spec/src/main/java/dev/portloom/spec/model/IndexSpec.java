package dev.portloom.spec.model;

import java.util.List;

/**
 * Index declaration shared by relational and document adapter bindings.
 */
public record IndexSpec(
        List<String> fields,
        boolean unique) {

    public IndexSpec {
        fields = fields == null ? List.of() : List.copyOf(fields);
    }
}
