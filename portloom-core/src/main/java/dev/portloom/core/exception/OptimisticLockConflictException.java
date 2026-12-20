package dev.portloom.core.exception;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Raised when a compare-and-swap (CAS) optimistic lock check detects a concurrent modification.
 */
public final class OptimisticLockConflictException extends DomainRuntimeException {

    private final String aggregate;
    private final Object aggregateId;
    private final long expectedVersion;
    private final long actualVersion;

    public OptimisticLockConflictException(
            String aggregate,
            Object aggregateId,
            long expectedVersion,
            long actualVersion) {
        super(
                "OPTIMISTIC_LOCK_CONFLICT",
                "Concurrent modification detected on " + aggregate + " '" + aggregateId
                        + "': expected version " + expectedVersion + " but found " + actualVersion,
                buildMetadata(aggregate, aggregateId, expectedVersion, actualVersion));
        this.aggregate = aggregate;
        this.aggregateId = aggregateId;
        this.expectedVersion = expectedVersion;
        this.actualVersion = actualVersion;
    }

    public String aggregate() {
        return aggregate;
    }

    public Object aggregateId() {
        return aggregateId;
    }

    public long expectedVersion() {
        return expectedVersion;
    }

    public long actualVersion() {
        return actualVersion;
    }

    private static Map<String, Object> buildMetadata(
            String aggregate,
            Object aggregateId,
            long expectedVersion,
            long actualVersion) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("aggregate", aggregate);
        map.put("aggregateId", aggregateId == null ? "null" : aggregateId.toString());
        map.put("expectedVersion", expectedVersion);
        map.put("actualVersion", actualVersion);
        return map;
    }
}
