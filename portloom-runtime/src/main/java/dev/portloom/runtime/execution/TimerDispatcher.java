package dev.portloom.runtime.execution;

import dev.portloom.core.exception.InvalidStateDomainException;
import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.exception.ResourceNotFoundException;
import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.TimerStore;

import java.time.Instant;
import java.util.Comparator;
import java.util.List;

/**
 * Fires due FSM timers chronologically through {@link FlowExecutor}.
 * Handles repeating reminder timers cleanly and safely cancels timers whose aggregate
 * concurrently left the guarded state or hit optimistic locking.
 */
public final class TimerDispatcher {

    private final TimerStore timerStore;
    private final FlowExecutor flowExecutor;

    public TimerDispatcher(TimerStore timerStore, FlowExecutor flowExecutor) {
        this.timerStore = timerStore;
        this.flowExecutor = flowExecutor;
    }

    public int fireDueTimers(Instant now) {
        int totalFired = 0;
        while (true) {
            List<ScheduledTimer> due = timerStore.findDue(now).stream()
                    .sorted(Comparator.comparing(ScheduledTimer::dueAt).thenComparing(ScheduledTimer::timerId))
                    .toList();
            if (due.isEmpty()) {
                break;
            }
            ScheduledTimer timer = due.getFirst();
            ScheduledTimer updated = timer.afterFiring();
            timerStore.update(updated);
            try {
                flowExecutor.executeFlow(
                        timer.sliceName(),
                        timer.flowName(),
                        timer.aggregateId(),
                        null,
                        ExecutionContext.forTimer(timer.timerId()));
                totalFired++;
            } catch (InvalidStateDomainException | OptimisticLockConflictException | ResourceNotFoundException ignored) {
                // Aggregate concurrently left the guarded state or was modified; cancel stale timer
                timerStore.update(timer.cancel());
            }
        }
        return totalFired;
    }
}
