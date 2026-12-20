package dev.portloom.spec.model;

import dev.portloom.core.search.SortDirection;

/**
 * Primitive 4 (HTTP Inbound): Parsed {@code paths.<path>.<method>.x-portloom} operation binding
 * targeting a canonical {@link FlowRef}.
 */
public record OperationBindingSpec(
        FlowRef flow,
        String keyParam,
        int maxPageSize,
        SortDefaultSpec defaultSort,
        boolean includeAllowedFlows) {

    public OperationBindingSpec {
        keyParam = (keyParam == null || keyParam.isBlank()) ? "id" : keyParam;
        maxPageSize = maxPageSize <= 0 ? 100 : maxPageSize;
    }

    public record SortDefaultSpec(String field, SortDirection direction) {
        public SortDefaultSpec {
            direction = direction == null ? SortDirection.ASC : direction;
        }
    }
}
