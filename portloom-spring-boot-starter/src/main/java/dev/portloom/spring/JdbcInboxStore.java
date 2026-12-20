package dev.portloom.spring;

import dev.portloom.runtime.spi.InboxStore;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.sql.Timestamp;
import java.time.Clock;

/**
 * Transactional SQL {@link InboxStore} backed by Spring {@link JdbcClient} and table {@code portloom_inbox}.
 * Uses {@code INSERT ... SELECT ... WHERE NOT EXISTS} so duplicate checks succeed without aborting
 * surrounding transactions on either H2 or PostgreSQL.
 */
public final class JdbcInboxStore implements InboxStore {

    private final JdbcClient jdbcClient;
    private final Clock clock;

    public JdbcInboxStore(JdbcClient jdbcClient, Clock clock) {
        this.jdbcClient = jdbcClient;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Override
    public boolean markIfAbsent(String subscriptionId, String idempotencyKey) {
        try {
            int inserted = jdbcClient.sql("""
                            INSERT INTO portloom_inbox (subscription_id, idempotency_key, processed_at)
                            SELECT :subscriptionId, :idempotencyKey, :processedAt
                            WHERE NOT EXISTS (
                                SELECT 1 FROM portloom_inbox
                                WHERE subscription_id = :subscriptionId
                                  AND idempotency_key = :idempotencyKey
                            )
                            """)
                    .param("subscriptionId", subscriptionId)
                    .param("idempotencyKey", idempotencyKey)
                    .param("processedAt", Timestamp.from(clock.instant()))
                    .update();
            return inserted > 0;
        } catch (DuplicateKeyException ignored) {
            return false;
        }
    }
}
