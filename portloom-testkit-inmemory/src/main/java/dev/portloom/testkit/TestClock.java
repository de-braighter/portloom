package dev.portloom.testkit;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

/**
 * Deterministic virtual {@link Clock} allowing tests to jump forward via {@link #advance(Duration)}
 * and trigger due FSM timers synchronously without {@code Thread.sleep}.
 */
public final class TestClock extends Clock {

    private final AtomicReference<Instant> current;
    private final ZoneId zone;
    private final List<Consumer<Instant>> listeners = new CopyOnWriteArrayList<>();

    public TestClock(Instant initialInstant) {
        this(initialInstant, ZoneOffset.UTC);
    }

    public TestClock(Instant initialInstant, ZoneId zone) {
        this.current = new AtomicReference<>(Objects.requireNonNull(initialInstant, "initialInstant must not be null"));
        this.zone = Objects.requireNonNull(zone, "zone must not be null");
    }

    public static TestClock fixedStart() {
        return new TestClock(Instant.parse("2026-01-01T10:00:00Z"));
    }

    public void onAdvance(Consumer<Instant> listener) {
        listeners.add(Objects.requireNonNull(listener, "listener must not be null"));
    }

    public Instant advance(Duration duration) {
        Objects.requireNonNull(duration, "duration must not be null");
        if (duration.isNegative()) {
            throw new IllegalArgumentException("Cannot advance TestClock backwards: " + duration);
        }
        Instant updated = current.updateAndGet(now -> now.plus(duration));
        for (Consumer<Instant> listener : listeners) {
            listener.accept(updated);
        }
        return updated;
    }

    @Override
    public ZoneId getZone() {
        return zone;
    }

    @Override
    public Clock withZone(ZoneId zone) {
        return new TestClock(current.get(), zone);
    }

    @Override
    public Instant instant() {
        return current.get();
    }
}
