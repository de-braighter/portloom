package dev.portloom.runtime.spi;

import dev.portloom.core.model.EventEnvelope;

import java.util.OptionalLong;
import java.util.function.Supplier;

/**
 * Tracks optimistic-lock versions, staged outbox events, and staged timer updates inside one atomic boundary.
 */
public interface UnitOfWork {

    <T> T execute(Supplier<T> work);

    void recordVersion(String sliceName, Object id, long version);

    OptionalLong expectedVersion(String sliceName, Object id);

    void stageEvent(EventEnvelope envelope);

    void stageTimerArm(ScheduledTimer timer);

    void stageTimerCancelOutsideState(String sliceName, Object aggregateId, String newState);
}
