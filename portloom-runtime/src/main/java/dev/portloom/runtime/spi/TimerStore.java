package dev.portloom.runtime.spi;

import java.time.Instant;
import java.util.List;

/**
 * Storage SPI for transactional FSM deadlines and recurring reminders.
 */
public interface TimerStore {

    void arm(ScheduledTimer timer);

    void cancelTimersLeavingState(String sliceName, Object aggregateId, String newState);

    List<ScheduledTimer> findDue(Instant now);

    void update(ScheduledTimer timer);

    List<ScheduledTimer> activeTimersFor(String sliceName, Object aggregateId);
}
