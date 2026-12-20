package dev.portloom.spec.model;

/**
 * Parsed OpenAPI path operation bound to Portloom via {@code x-portloom}.
 */
public record PathOperationSpec(
        String path,
        String method,
        String operationId,
        String requestSchemaRef,
        String responseSchemaRef,
        int successStatus,
        OperationBindingSpec binding) {
}
