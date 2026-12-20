package dev.portloom.core.search;

import java.util.List;
import java.util.Objects;

/**
 * Driver-neutral search query combining filter AST, pagination slice, and sort order.
 */
public record SearchRequest(
        FilterExpression filter,
        PaginationSlice pagination,
        List<SortCriteria> sort) {

    public SearchRequest {
        filter = filter == null ? FilterExpression.empty() : filter;
        pagination = pagination == null ? PaginationSlice.firstPage(PaginationSlice.DEFAULT_PAGE_SIZE) : pagination;
        sort = sort == null ? List.of() : List.copyOf(sort);
    }

    public static SearchRequest all(PaginationSlice pagination) {
        return new SearchRequest(FilterExpression.empty(), pagination, List.of());
    }

    public SearchRequest withClampedSize(int maxPageSize) {
        if (maxPageSize < 1) {
            throw new IllegalArgumentException("maxPageSize must be >= 1");
        }
        int clamped = Math.min(pagination.size(), maxPageSize);
        return clamped == pagination.size()
                ? this
                : new SearchRequest(filter, new PaginationSlice(pagination.page(), clamped), sort);
    }

    public SearchRequest withDefaultSortIfEmpty(SortCriteria defaultSort) {
        Objects.requireNonNull(defaultSort, "defaultSort must not be null");
        return sort.isEmpty() ? new SearchRequest(filter, pagination, List.of(defaultSort)) : this;
    }
}
