package dev.portloom.testkit;

import dev.portloom.runtime.spi.InboxStore;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Deterministic in-memory inbox deduplicating {@code (subscriptionId, idempotencyKey)} atomically.
 */
public final class InMemoryInboxStore implements InboxStore {

    private final Set<String> seen = ConcurrentHashMap.newKeySet();

    @Override
    public boolean markIfAbsent(String subscriptionId, String idempotencyKey) {
        return seen.add(subscriptionId + "::" + idempotencyKey);
    }

    public int processedCount() {
        return seen.size();
    }
}
