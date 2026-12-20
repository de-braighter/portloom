package dev.portloom.testkit;

import dev.portloom.runtime.execution.ExecutionContext;
import dev.portloom.runtime.spi.HttpBindingInvoker;
import dev.portloom.spec.model.HttpBindingSpec;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BiFunction;
import java.util.function.Function;

/**
 * Deterministic in-memory stub implementing the unified {@link HttpBindingInvoker} SPI
 * for outbound HTTP slices and RPC operations. Records thread names and idempotency keys
 * so tests can prove Virtual-Thread parallelism and idempotent retry header propagation.
 */
public final class InMemoryUpstreamStub implements HttpBindingInvoker {

    @FunctionalInterface
    public interface StubHandler {
        Optional<Object> handle(Object keyOrNull, Object requestPayload, String idempotencyKey);
    }

    private final Map<String, StubHandler> handlers = new ConcurrentHashMap<>();
    private final List<String> capturedIdempotencyKeys = Collections.synchronizedList(new ArrayList<>());
    private final Map<String, String> capturedThreadNames = new ConcurrentHashMap<>();
    private final Map<String, Boolean> capturedVirtualFlag = new ConcurrentHashMap<>();

    public InMemoryUpstreamStub stub(String flowRef, StubHandler handler) {
        handlers.put(flowRef, handler);
        return this;
    }

    public InMemoryUpstreamStub stubRead(String sliceName, Function<Object, Optional<Object>> handler) {
        handlers.put(sliceName + ".read", (key, req, idempKey) -> handler.apply(key));
        return this;
    }

    public InMemoryUpstreamStub stubOp(String sliceName, String flowName, BiFunction<Object, String, Object> handler) {
        handlers.put(sliceName + "." + flowName, (key, req, idempKey) -> Optional.ofNullable(handler.apply(req, idempKey)));
        return this;
    }

    @Override
    public Optional<Object> invoke(
            String sliceName,
            String flowName,
            HttpBindingSpec binding,
            HttpBindingSpec.HttpOpSpec op,
            Object keyOrNull,
            Object requestPayload,
            String idempotencyKey,
            Class<?> expectedResponseType,
            ExecutionContext context) {
        String key = sliceName + "." + flowName;
        Thread current = Thread.currentThread();
        capturedThreadNames.put(key, current.getName() + "@" + current.threadId());
        capturedVirtualFlag.put(key, current.isVirtual());
        if (idempotencyKey != null) {
            capturedIdempotencyKeys.add(idempotencyKey);
        }
        StubHandler handler = handlers.get(key);
        if (handler == null) {
            return Optional.empty();
        }
        return handler.handle(keyOrNull, requestPayload, idempotencyKey);
    }

    public List<String> capturedIdempotencyKeys() {
        return List.copyOf(capturedIdempotencyKeys);
    }

    public String threadOf(String flowRef) {
        return capturedThreadNames.get(flowRef);
    }

    public boolean ranOnVirtualThread(String flowRef) {
        return Boolean.TRUE.equals(capturedVirtualFlag.get(flowRef));
    }
}
