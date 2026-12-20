package dev.portloom.runtime.spi;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Objects;

/**
 * Persistent record of a transactional FSM timer armed when an aggregate enters one of {@code inStates}.
 */
public record ScheduledTimer(
        String timerId,
        String sliceName,
        Object aggregateId,
        String timerName,
        String flowName,
        List<String> inStates,
        Instant dueAt,
        Duration repeatEvery,
        Integer maxOccurrences,
        int occurrencesFired,
        boolean cancelled,
        boolean completed) {

    public ScheduledTimer {
        Objects.requireNonNull(timerId, "timerId must not be null");
        Objects.requireNonNull(sliceName, "sliceName must not be null");
        Objects.requireNonNull(aggregateId, "aggregateId must not be null");
        Objects.requireNonNull(timerName, "timerName must not be null");
        Objects.requireNonNull(flowName, "flowName must not be null");
        inStates = List.copyOf(inStates);
        Objects.requireNonNull(dueAt, "dueAt must not be null");
    }

    public boolean isActive() {
        return !cancelled && !completed;
    }

    public ScheduledTimer cancel() {
        return new ScheduledTimer(timerId, sliceName, aggregateId, timerName, flowName,
                inStates, dueAt, repeatEvery, maxOccurrences, occurrencesFired, true, completed);
    }

    public ScheduledTimer afterFiring() {
        int nextCount = occurrencesFired + 1;
        boolean canRepeat = repeatEvery != null && (maxOccurrences == null || nextCount < maxOccurrences);
        if (canRepeat) {
            return new ScheduledTimer(timerId, sliceName, aggregateId, timerName, flowName,
                    inStates, dueAt.plus(repeatEvery), repeatEvery, maxOccurrences, nextCount, false, false);
        }
        return new ScheduledTimer(timerId, sliceName, aggregateId, timerName, flowName,
                inStates, dueAt, repeatEvery, maxOccurrences, nextCount, false, true);
    }
}
