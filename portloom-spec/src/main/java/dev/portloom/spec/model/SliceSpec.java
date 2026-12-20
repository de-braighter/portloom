package dev.portloom.spec.model;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Vertical domain slice definition uniting {@code model} ({@link ProjectionSpec}),
 * {@code binding} ({@link AdapterBindingSpec}), optional {@code state} ({@link SliceStateSpec}),
 * {@code templates}, and {@code flows} ({@link FlowDefinitionSpec}).
 */
public record SliceSpec(
        String name,
        String key,
        List<String> templates,
        ProjectionSpec model,
        AdapterBindingSpec binding,
        SliceStateSpec state,
        Map<String, FlowDefinitionSpec> flows) {

    public SliceSpec {
        key = (key == null || key.isBlank()) ? "id" : key;
        templates = templates == null ? List.of() : List.copyOf(templates);
        model = model == null ? ProjectionSpec.empty() : model;
        flows = flows == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(flows));
    }

    public boolean isRemoteHttpSlice() {
        return binding instanceof HttpBindingSpec;
    }

    public HttpBindingSpec httpBinding() {
        return binding instanceof HttpBindingSpec http ? http : null;
    }

    public RelationalBindingSpec relationalBinding() {
        return binding instanceof RelationalBindingSpec rel ? rel : null;
    }

    public DocumentBindingSpec documentBinding() {
        return binding instanceof DocumentBindingSpec doc ? doc : null;
    }
}
