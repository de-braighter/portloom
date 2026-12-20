package dev.portloom.runtime.spi;

import dev.portloom.runtime.execution.ExecutionContext;
import dev.portloom.spec.model.HttpBindingSpec;

import java.util.Optional;

/**
 * Unified outbound HTTP port invoker backing every {@code slice.binding.http.ops.*} flow
 * (both remote resource slices and free RPC exchanges).
 */
@FunctionalInterface
public interface HttpBindingInvoker {

    Optional<Object> invoke(
            String sliceName,
            String flowName,
            HttpBindingSpec binding,
            HttpBindingSpec.HttpOpSpec op,
            Object keyOrNull,
            Object requestPayload,
            String idempotencyKey,
            Class<?> expectedResponseType,
            ExecutionContext context);

    static HttpBindingInvoker unsupported() {
        return (sliceName, flowName, binding, op, key, req, idempKey, expectedType, ctx) -> {
            throw new IllegalStateException(
                    "No HttpBindingInvoker configured for HTTP binding flow '" + sliceName + "." + flowName + "'");
        };
    }
}
