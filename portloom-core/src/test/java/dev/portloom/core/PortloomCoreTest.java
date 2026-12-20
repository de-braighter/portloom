package dev.portloom.core;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.exception.InvalidStateDomainException;
import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.exception.ResourceNotFoundException;
import dev.portloom.core.exception.UpstreamUnavailableException;
import dev.portloom.core.model.Versioned;
import dev.portloom.core.port.BiDirectionalConverter;
import dev.portloom.core.port.Guard;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.FilterOperator;
import dev.portloom.core.search.PaginationSlice;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SearchResponse;
import dev.portloom.core.search.SortCriteria;
import dev.portloom.core.search.SortDirection;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PortloomCoreTest {

    @Test
    void searchRequestClampsSizeAndAppliesDefaultSort() {
        SearchRequest request = new SearchRequest(
                FilterExpression.and(List.of(
                        FilterExpression.empty(),
                        FilterExpression.eq("status", "DRAFT"),
                        FilterExpression.comparison("lines.productId", FilterOperator.fromSpecName("eq"), UUID.randomUUID()))),
                PaginationSlice.of(1, 500),
                List.of());

        SearchRequest normalized = request
                .withClampedSize(100)
                .withDefaultSortIfEmpty(SortCriteria.desc("id"));

        assertEquals(100, normalized.pagination().size());
        assertEquals(100L, normalized.pagination().offset());
        assertEquals(List.of(new SortCriteria("id", SortDirection.DESC)), normalized.sort());
        assertTrue(normalized.filter() instanceof FilterExpression.And);
        assertEquals(2, ((FilterExpression.And) normalized.filter()).expressions().size());
    }

    @Test
    void searchResponseComputesPagesAndMapsItems() {
        SearchResponse<Integer> response = new SearchResponse<>(List.of(1, 2), 0, 2, 5);
        assertEquals(3, response.totalPages());
        assertTrue(response.hasNext());

        SearchResponse<String> mapped = response.map(String::valueOf);
        assertEquals(List.of("1", "2"), mapped.items());
        assertFalse(new SearchResponse<>(List.of(5), 2, 2, 5).hasNext());
    }

    @Test
    void domainExceptionsExposeStructuredMetadata() {
        DomainValidationException validation = DomainValidationException.of("Order", "lines", "must not be empty");
        assertEquals("DOMAIN_VALIDATION_FAILED", validation.errorCode());
        assertEquals(1, validation.violations().size());

        ResourceNotFoundException notFound = new ResourceNotFoundException("Order", "abc");
        assertEquals("RESOURCE_NOT_FOUND", notFound.errorCode());
        assertEquals("abc", notFound.resourceId());

        InvalidStateDomainException invalidState =
                new InvalidStateDomainException("Order", "submit", "APPROVED", List.of("DRAFT"));
        assertEquals("INVALID_STATE_TRANSITION", invalidState.errorCode());
        assertEquals(List.of("DRAFT"), invalidState.allowedStates());

        OptimisticLockConflictException conflict = new OptimisticLockConflictException("Order", "abc", 1, 2);
        assertEquals("OPTIMISTIC_LOCK_CONFLICT", conflict.errorCode());
        assertEquals(2L, conflict.actualVersion());

        UpstreamUnavailableException upstream = new UpstreamUnavailableException("scoringPartner", "timeout", null);
        assertEquals(503, upstream.statusCode());
        assertTrue(upstream.retryable());
    }

    @Test
    void portsAndVersionedValueWorkCleanly() {
        BiDirectionalConverter<String, Integer> converter = BiDirectionalConverter.of(Integer::parseInt, String::valueOf);
        assertEquals(42, converter.toRight("42"));
        assertEquals("42", converter.toLeft(42));

        Guard<String> nonBlank = value -> {
            if (value.isBlank()) {
                throw DomainValidationException.of("Item", "name", "must not be blank");
            }
        };
        assertThrows(DomainValidationException.class, () -> nonBlank.check("  "));

        Versioned<String> v0 = new Versioned<>("draft", 0);
        Versioned<String> v1 = v0.withNextVersion("submitted");
        assertEquals(1L, v1.version());
        assertEquals("submitted", v1.value());
    }
}
