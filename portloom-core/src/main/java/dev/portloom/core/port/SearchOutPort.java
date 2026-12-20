package dev.portloom.core.port;

import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;

/**
 * Generic outbound port for driver-neutral filtered and paginated queries.
 */
@FunctionalInterface
public interface SearchOutPort<T> {
    SearchResponse<T> search(SearchRequest request);
}
