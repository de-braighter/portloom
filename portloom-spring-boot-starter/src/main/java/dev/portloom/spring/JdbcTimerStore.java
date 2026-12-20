package dev.portloom.spring;

import dev.portloom.runtime.spi.ScheduledTimer;
import dev.portloom.runtime.spi.TimerStore;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;

/**
 * Transactional SQL {@link TimerStore} backed by Spring {@link JdbcClient} and table {@code portloom_timers}.
 * Preserves the original aggregate ID type ({@link UUID}, {@link Long}, {@link String}, etc.) across restarts.
 */
public final class JdbcTimerStore implements TimerStore {

    private final JdbcClient jdbcClient;

    public JdbcTimerStore(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    @Override
    public void arm(ScheduledTimer timer) {
        jdbcClient.sql("""
                        INSERT INTO portloom_timers (
                            timer_id, slice_name, aggregate_id, aggregate_id_type, timer_name, flow_name,
                            in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
                        ) VALUES (
                            :timerId, :sliceName, :aggregateId, :aggregateIdType, :timerName, :flowName,
                            :inStates, :dueAt, :repeatEvery, :maxOccurrences, :occurrencesFired, :cancelled, :completed
                        )
                        """)
                .param("timerId", timer.timerId())
                .param("sliceName", timer.sliceName())
                .param("aggregateId", timer.aggregateId().toString())
                .param("aggregateIdType", timer.aggregateId().getClass().getName())
                .param("timerName", timer.timerName())
                .param("flowName", timer.flowName())
                .param("inStates", String.join(",", timer.inStates()))
                .param("dueAt", Timestamp.from(timer.dueAt()))
                .param("repeatEvery", timer.repeatEvery() == null ? null : timer.repeatEvery().toString())
                .param("maxOccurrences", timer.maxOccurrences())
                .param("occurrencesFired", timer.occurrencesFired())
                .param("cancelled", timer.cancelled())
                .param("completed", timer.completed())
                .update();
    }

    @Override
    public void cancelTimersLeavingState(String sliceName, Object aggregateId, String newState) {
        List<ScheduledTimer> active = activeTimersFor(sliceName, aggregateId);
        for (ScheduledTimer timer : active) {
            if (!timer.inStates().contains(newState)) {
                update(timer.cancel());
            }
        }
    }

    @Override
    public List<ScheduledTimer> findDue(Instant now) {
        return jdbcClient.sql("""
                        SELECT timer_id, slice_name, aggregate_id, aggregate_id_type, timer_name, flow_name,
                               in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
                        FROM portloom_timers
                        WHERE cancelled = FALSE AND completed = FALSE AND due_at <= :now
                        ORDER BY due_at ASC, timer_id ASC
                        """)
                .param("now", Timestamp.from(now))
                .query((rs, rowNum) -> readTimer(rs))
                .list();
    }

    @Override
    public void update(ScheduledTimer timer) {
        jdbcClient.sql("""
                        UPDATE portloom_timers
                        SET due_at = :dueAt,
                            occurrences_fired = :occurrencesFired,
                            cancelled = :cancelled,
                            completed = :completed
                        WHERE timer_id = :timerId
                        """)
                .param("dueAt", Timestamp.from(timer.dueAt()))
                .param("occurrencesFired", timer.occurrencesFired())
                .param("cancelled", timer.cancelled())
                .param("completed", timer.completed())
                .param("timerId", timer.timerId())
                .update();
    }

    @Override
    public List<ScheduledTimer> activeTimersFor(String sliceName, Object aggregateId) {
        return jdbcClient.sql("""
                        SELECT timer_id, slice_name, aggregate_id, aggregate_id_type, timer_name, flow_name,
                               in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
                        FROM portloom_timers
                        WHERE cancelled = FALSE AND completed = FALSE
                          AND slice_name = :sliceName AND aggregate_id = :aggregateId
                        ORDER BY due_at ASC, timer_id ASC
                        """)
                .param("sliceName", sliceName)
                .param("aggregateId", aggregateId.toString())
                .query((rs, rowNum) -> readTimer(rs))
                .list();
    }

    private static ScheduledTimer readTimer(ResultSet rs) throws SQLException {
        String idRaw = rs.getString("aggregate_id");
        String idType = rs.getString("aggregate_id_type");
        Object aggregateId = restoreId(idRaw, idType);

        String statesRaw = rs.getString("in_states");
        List<String> inStates = (statesRaw == null || statesRaw.isBlank())
                ? List.of()
                : Arrays.asList(statesRaw.split(","));

        String repeatRaw = rs.getString("repeat_every");
        Duration repeatEvery = (repeatRaw == null || repeatRaw.isBlank()) ? null : Duration.parse(repeatRaw);
        int maxOccRaw = rs.getInt("max_occurrences");
        Integer maxOccurrences = rs.wasNull() ? null : maxOccRaw;

        return new ScheduledTimer(
                rs.getString("timer_id"),
                rs.getString("slice_name"),
                aggregateId,
                rs.getString("timer_name"),
                rs.getString("flow_name"),
                inStates,
                rs.getTimestamp("due_at").toInstant(),
                repeatEvery,
                maxOccurrences,
                rs.getInt("occurrences_fired"),
                rs.getBoolean("cancelled"),
                rs.getBoolean("completed"));
    }

    private static Object restoreId(String raw, String typeName) {
        if (UUID.class.getName().equals(typeName)) {
            return UUID.fromString(raw);
        }
        if (Long.class.getName().equals(typeName)) {
            return Long.parseLong(raw);
        }
        if (Integer.class.getName().equals(typeName)) {
            return Integer.parseInt(raw);
        }
        return raw;
    }
}
