package dev.portloom.runtime.execution;

import java.util.OptionalLong;
import java.util.UUID;

/**
 * Ambient execution metadata passed through HTTP requests, async subscriptions, and timer triggers
 * without coupling domain code to servlet or messaging APIs.
 */
public record ExecutionContext(
        Object actor,
        String correlationId,
        String traceparent,
        OptionalLong ifMatchVersion,
        boolean triggeredByTimer,
        boolean securityEnabled) {

    public ExecutionContext(
            Object actor,
            String correlationId,
            String traceparent,
            OptionalLong ifMatchVersion,
            boolean triggeredByTimer) {
        this(actor, correlationId, traceparent, ifMatchVersion, triggeredByTimer, false);
    }

    public static ExecutionContext system() {
        return new ExecutionContext(null, UUID.randomUUID().toString(), null, OptionalLong.empty(), false, false);
    }

    public static ExecutionContext forTimer(String timerId) {
        return new ExecutionContext(null, "timer-" + timerId, null, OptionalLong.empty(), true, false);
    }

    public static ExecutionContext withActor(Object actor, String correlationId, OptionalLong ifMatchVersion) {
        return withActor(actor, correlationId, ifMatchVersion, false);
    }

    public static ExecutionContext withActor(
            Object actor,
            String correlationId,
            OptionalLong ifMatchVersion,
            boolean securityEnabled) {
        return new ExecutionContext(
                actor,
                correlationId == null || correlationId.isBlank() ? UUID.randomUUID().toString() : correlationId,
                null,
                ifMatchVersion == null ? OptionalLong.empty() : ifMatchVersion,
                false,
                securityEnabled);
    }
}
