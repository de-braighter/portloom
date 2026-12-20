package dev.portloom.runtime.spi;

/**
 * Idempotent inbound message deduplication SPI backing {@code idempotentBy}.
 */
public interface InboxStore {

    /**
     * Atomically records {@code (subscriptionId, idempotencyKey)} as seen.
     *
     * @return {@code true} if newly recorded (process message), {@code false} if duplicate (skip message)
     */
    boolean markIfAbsent(String subscriptionId, String idempotencyKey);
}
