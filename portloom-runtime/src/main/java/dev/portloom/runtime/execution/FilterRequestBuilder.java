package dev.portloom.runtime.execution;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.FilterOperator;
import dev.portloom.core.search.PaginationSlice;
import dev.portloom.core.search.SearchRequest;
import dev.portloom.core.search.SortCriteria;
import dev.portloom.core.search.SortDirection;
import dev.portloom.runtime.registry.ResolvedHttpRoute;
import dev.portloom.spec.model.FilterRuleSpec;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Builds a validated closed-world {@link SearchRequest} from incoming filter properties,
 * rejecting any undeclared filter key with {@link DomainValidationException}.
 */
public final class FilterRequestBuilder {

    private FilterRequestBuilder() {}

    public static SearchRequest build(
            ResolvedHttpRoute route,
            Map<String, Object> rawFilters,
            int page,
            int size,
            String sortField,
            String sortDir) {
        List<FilterExpression> expressions = new ArrayList<>();
        if (rawFilters != null) {
            for (Map.Entry<String, Object> entry : rawFilters.entrySet()) {
                Object val = entry.getValue();
                if (val == null) {
                    continue;
                }
                FilterRuleSpec rule = route.filterSpecs().get(entry.getKey());
                if (rule == null) {
                    throw DomainValidationException.of(
                            route.binding().flow().slice(), entry.getKey(), "is not an allowed search filter");
                }
                String targetField = (rule.field() == null || rule.field().isBlank()) ? entry.getKey() : rule.field();
                FilterOperator op = rule.op() == null
                        ? FilterOperator.EQ
                        : FilterOperator.fromSpecName(rule.op());
                expressions.add(FilterExpression.comparison(targetField, op, val));
            }
        }

        List<SortCriteria> sort = new ArrayList<>();
        if (sortField != null && !sortField.isBlank()) {
            SortDirection dir = sortDir == null || sortDir.isBlank()
                    ? SortDirection.ASC
                    : SortDirection.valueOf(sortDir.toUpperCase());
            sort.add(new SortCriteria(sortField, dir));
        }
        SearchRequest request = new SearchRequest(
                FilterExpression.and(expressions),
                PaginationSlice.of(Math.max(0, page), Math.max(1, size)),
                sort);
        request = request.withClampedSize(route.maxPageSize());
        if (route.defaultSort() != null) {
            request = request.withDefaultSortIfEmpty(route.defaultSort());
        }
        return request;
    }
}
