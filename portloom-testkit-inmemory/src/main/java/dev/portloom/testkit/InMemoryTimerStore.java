package dev.portloom.testkit;

import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.TimerStore;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Deterministic in-memory FSM timer store backing {@link TestClock}-driven tests.
 */
public final class InMemoryTimerStore implements TimerStore {

    private final Map<String, ScheduledTimer> timers = new LinkedHashMap<>();

    @Override
    public synchronized void arm(ScheduledTimer timer) {
        timers.put(timer.timerId(), timer);
    }

    @Override
    public synchronized void cancelTimersLeavingState(String sliceName, Object aggregateId, String newState) {
        timers.replaceAll((id, timer) -> {
            if (timer.isActive()
                    && timer.sliceName().equals(sliceName)
                    && timer.aggregateId().equals(aggregateId)
                    && !timer.inStates().contains(newState)) {
                return timer.cancel();
            }
            return timer;
        });
    }

    @Override
    public synchronized List<ScheduledTimer> findDue(Instant now) {
        return timers.values().stream()
                .filter(t -> t.isActive() && !t.dueAt().isAfter(now))
                .toList();
    }

    @Override
    public synchronized void update(ScheduledTimer timer) {
        timers.put(timer.timerId(), timer);
    }

    @Override
    public synchronized List<ScheduledTimer> activeTimersFor(String sliceName, Object aggregateId) {
        return timers.values().stream()
                .filter(t -> t.isActive() && t.sliceName().equals(sliceName) && t.aggregateId().equals(aggregateId))
                .toList();
    }

    public synchronized List<ScheduledTimer> allTimers() {
        return List.copyOf(timers.values());
    }
}
