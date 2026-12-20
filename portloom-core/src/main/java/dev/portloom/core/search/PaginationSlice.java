package dev.portloom.core.search;

/**
 * Zero-based pagination slice passed to {@code SearchOutPort}.
 */
public record PaginationSlice(int page, int size) {

    public static final int DEFAULT_PAGE_SIZE = 20;

    public PaginationSlice {
        if (page < 0) {
            throw new IllegalArgumentException("page must be >= 0, got " + page);
        }
        if (size < 1) {
            throw new IllegalArgumentException("size must be >= 1, got " + size);
        }
    }

    public static PaginationSlice of(int page, int size) {
        return new PaginationSlice(page, size);
    }

    public static PaginationSlice firstPage(int size) {
        return new PaginationSlice(0, size);
    }

    public long offset() {
        return (long) page * size;
    }
}
