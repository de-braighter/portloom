package dev.portloom.runtime.spi;

import dev.portloom.core.model.Versioned;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;

import java.util.Optional;

/**
 * Driver-neutral persistence SPI implemented by relational, document, and in-memory adapters.
 * Keeps optimistic-lock version metadata outside the immutable domain record.
 */
public interface PersistencePort {

    Versioned<Object> insert(Object entity);

    Optional<Versioned<Object>> readVersioned(Object id);

    Versioned<Object> updateVersioned(Object entity, long expectedVersion);

    Versioned<Object> upsert(Object entity);

    void delete(Object id);

    SearchResponse<Versioned<Object>> search(SearchRequest request);
}
