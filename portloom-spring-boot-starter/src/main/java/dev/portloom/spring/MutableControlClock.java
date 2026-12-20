package dev.portloom.spring;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Thread-safe controllable {@link Clock} activated only when {@code portloom.test-control.enabled=true}.
 */
public final class MutableControlClock extends Clock {

    public static final Instant DEFAULT_INITIAL_INSTANT = Instant.parse("2026-01-01T00:00:00Z");

    private final Instant initialInstant;
    private final AtomicReference<Instant> current;
    private final ZoneId zone;

    public MutableControlClock() {
        this(DEFAULT_INITIAL_INSTANT, ZoneOffset.UTC);
    }

    public MutableControlClock(Instant initialInstant, ZoneId zone) {
        this.initialInstant = Objects.requireNonNull(initialInstant, "initialInstant");
        this.current = new AtomicReference<>(initialInstant);
        this.zone = Objects.requireNonNull(zone, "zone");
    }

    @Override
    public ZoneId getZone() {
        return zone;
    }

    @Override
    public Clock withZone(ZoneId zone) {
        return new MutableControlClock(current.get(), zone);
    }

    @Override
    public Instant instant() {
        return current.get();
    }

    public Instant advanceBy(Duration delta) {
        Objects.requireNonNull(delta, "delta");
        if (delta.isNegative()) {
            throw new IllegalArgumentException("Clock advance duration must not be negative: " + delta);
        }
        return current.updateAndGet(now -> now.plus(delta));
    }

    public void setInstant(Instant next) {
        Objects.requireNonNull(next, "next");
        current.set(next);
    }

    public void reset() {
        current.set(initialInstant);
    }
}
