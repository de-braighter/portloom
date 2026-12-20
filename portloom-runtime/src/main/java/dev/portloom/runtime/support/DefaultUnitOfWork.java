package dev.portloom.runtime.support;

import dev.portloom.core.model.EventEnvelope;
import dev.portloom.runtime.spi.OutboxStore;
import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.TimerStore;
import dev.portloom.runtime.spi.TransactionBoundary;
import dev.portloom.runtime.spi.UnitOfWork;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;
import java.util.function.Supplier;

/**
 * Thread-isolated {@link UnitOfWork} implementation storing all per-execution mutable state
 * inside a {@link ThreadLocal} context (zero shared unsynchronized fields on singleton beans).
 * At the outermost boundary, delegates to an optional {@link TransactionBoundary} so aggregate writes,
 * child tables, inbox deduplication, timer updates, and outbox appends commit or roll back atomically.
 */
public final class DefaultUnitOfWork implements UnitOfWork {

    private static final class ExecutionState {
        final Map<String, Long> versions = new HashMap<>();
        final List<EventEnvelope> pendingEvents = new ArrayList<>();
        final List<Runnable> pendingTimerOps = new ArrayList<>();
        int depth = 0;
    }

    private final OutboxStore outboxStore;
    private final TimerStore timerStore;
    private final TransactionBoundary transactionBoundary;
    private final ThreadLocal<ExecutionState> stateHolder = new ThreadLocal<>();

    public DefaultUnitOfWork(OutboxStore outboxStore, TimerStore timerStore) {
        this(outboxStore, timerStore, TransactionBoundary.none());
    }

    public DefaultUnitOfWork(
            OutboxStore outboxStore,
            TimerStore timerStore,
            TransactionBoundary transactionBoundary) {
        this.outboxStore = outboxStore;
        this.timerStore = timerStore;
        this.transactionBoundary = transactionBoundary == null ? TransactionBoundary.none() : transactionBoundary;
    }

    @Override
    public <T> T execute(Supplier<T> work) {
        ExecutionState state = stateHolder.get();
        boolean outermost = state == null;
        if (outermost) {
            state = new ExecutionState();
            stateHolder.set(state);
        }
        final ExecutionState active = state;
        active.depth++;
        try {
            if (outermost) {
                return transactionBoundary.runInTransaction(() -> {
                    T result = work.get();
                    flushStagedEffects(active);
                    return result;
                });
            }
            return work.get();
        } catch (RuntimeException | Error ex) {
            if (outermost) {
                clearStagedEffects(active);
            }
            throw ex;
        } finally {
            active.depth--;
            if (outermost || active.depth <= 0) {
                stateHolder.remove();
            }
        }
    }

    @Override
    public void recordVersion(String sliceName, Object id, long version) {
        ExecutionState state = stateHolder.get();
        if (state != null && state.depth > 0) {
            state.versions.put(key(sliceName, id), version);
        }
    }

    @Override
    public OptionalLong expectedVersion(String sliceName, Object id) {
        ExecutionState state = stateHolder.get();
        if (state == null) {
            return OptionalLong.empty();
        }
        Long value = state.versions.get(key(sliceName, id));
        return value == null ? OptionalLong.empty() : OptionalLong.of(value);
    }

    @Override
    public void stageEvent(EventEnvelope envelope) {
        ExecutionState state = stateHolder.get();
        if (state != null && state.depth > 0) {
            state.pendingEvents.add(envelope);
        } else if (outboxStore != null) {
            outboxStore.append(envelope);
        }
    }

    @Override
    public void stageTimerArm(ScheduledTimer timer) {
        Runnable op = () -> {
            if (timerStore != null) {
                timerStore.arm(timer);
            }
        };
        stageOrRunTimer(op);
    }

    @Override
    public void stageTimerCancelOutsideState(String sliceName, Object aggregateId, String newState) {
        Runnable op = () -> {
            if (timerStore != null) {
                timerStore.cancelTimersLeavingState(sliceName, aggregateId, newState);
            }
        };
        stageOrRunTimer(op);
    }

    private void stageOrRunTimer(Runnable op) {
        ExecutionState state = stateHolder.get();
        if (state != null && state.depth > 0) {
            state.pendingTimerOps.add(op);
        } else {
            op.run();
        }
    }

    private void flushStagedEffects(ExecutionState state) {
        List<Runnable> timers = new ArrayList<>(state.pendingTimerOps);
        List<EventEnvelope> events = new ArrayList<>(state.pendingEvents);
        clearStagedEffects(state);
        for (Runnable op : timers) {
            op.run();
        }
        if (outboxStore != null) {
            for (EventEnvelope event : events) {
                outboxStore.append(event);
            }
        }
    }

    private static void clearStagedEffects(ExecutionState state) {
        state.pendingTimerOps.clear();
        state.pendingEvents.clear();
    }

    private static String key(String sliceName, Object id) {
        return sliceName + ":" + id;
    }
}
