package dev.portloom.core.search;

import java.util.List;
import java.util.Objects;
import java.util.function.Function;

/**
 * Paginated search result returned by {@code SearchOutPort}.
 */
public record SearchResponse<T>(
        List<T> items,
        int page,
        int size,
        long totalElements) {

    public SearchResponse {
        Objects.requireNonNull(items, "items must not be null");
        items = List.copyOf(items);
        if (page < 0) {
            throw new IllegalArgumentException("page must be >= 0");
        }
        if (size < 1) {
            throw new IllegalArgumentException("size must be >= 1");
        }
        if (totalElements < 0) {
            throw new IllegalArgumentException("totalElements must be >= 0");
        }
    }

    public int totalPages() {
        return totalElements == 0 ? 0 : (int) Math.ceil((double) totalElements / size);
    }

    public boolean hasNext() {
        return ((long) (page + 1) * size) < totalElements;
    }

    public <R> SearchResponse<R> map(Function<T, R> mapper) {
        Objects.requireNonNull(mapper, "mapper must not be null");
        return new SearchResponse<>(items.stream().map(mapper).toList(), page, size, totalElements);
    }
}
