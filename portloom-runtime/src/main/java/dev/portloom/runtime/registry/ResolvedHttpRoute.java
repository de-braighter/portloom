package dev.portloom.runtime.registry;

import dev.portloom.core.search.SortCriteria;
import dev.portloom.runtime.mapper.RecordMapper;
import dev.portloom.spec.model.FilterRuleSpec;
import dev.portloom.spec.model.OperationBindingSpec;

import java.util.Map;

/**
 * Immutable runtime HTTP route metadata normalized at startup from OpenAPI {@code paths}.
 * Every HTTP route targets one canonical {@code FlowRef} through {@code FlowExecutor}.
 */
public record ResolvedHttpRoute(
        String path,
        String method,
        String operationId,
        OperationBindingSpec binding,
        Class<?> requestDtoType,
        Class<?> responseDtoType,
        Class<?> domainModelType,
        boolean asymmetricDto,
        boolean searchRoute,
        int successStatus,
        RecordMapper domainMapper,
        Map<String, FilterRuleSpec> filterSpecs,
        int maxPageSize,
        SortCriteria defaultSort) {

    public ResolvedHttpRoute {
        filterSpecs = filterSpecs == null ? Map.of() : Map.copyOf(filterSpecs);
    }
}
