package dev.portloom.runtime.spi;

import java.util.function.Supplier;

/**
 * Optional driver-provided atomic transaction boundary (e.g. Spring {@code TransactionTemplate})
 * wrapping the outermost {@link UnitOfWork} execution so aggregate writes, child tables,
 * outbox events, inbox deduplication, and timer mutations commit or roll back atomically.
 */
@FunctionalInterface
public interface TransactionBoundary {

    <T> T runInTransaction(Supplier<T> work);

    static TransactionBoundary none() {
        return Supplier::get;
    }
}
