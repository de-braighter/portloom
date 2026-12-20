package dev.portloom.spec.model;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Primitive 1: Universal expression-free structural projection &amp; mapping between any two schemas
 * (Wire &lt;-&gt; Domain, Upstream ACL -&gt; Domain, Domain -&gt; Document/Event, HTTP Request/Response).
 */
public record ProjectionSpec(
        String fromSchema,
        List<String> include,
        List<String> exclude,
        Map<String, PortableSchema> addFields,
        List<String> traits,
        Map<String, FieldMappingRuleSpec> map) {

    public ProjectionSpec {
        include = include == null ? List.of() : List.copyOf(include);
        exclude = exclude == null ? List.of() : List.copyOf(exclude);
        addFields = addFields == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(addFields));
        traits = traits == null ? List.of() : List.copyOf(traits);
        map = map == null
                ? Map.of()
                : Collections.unmodifiableMap(new LinkedHashMap<>(map));
    }

    public static ProjectionSpec empty() {
        return new ProjectionSpec(null, List.of(), List.of(), Map.of(), List.of(), Map.of());
    }

    public boolean isUpstreamSchemaRef() {
        return fromSchema != null && !fromSchema.startsWith("#") && fromSchema.indexOf(':') > 0;
    }

    public String upstreamName() {
        if (!isUpstreamSchemaRef()) {
            return null;
        }
        return fromSchema.substring(0, fromSchema.indexOf(':'));
    }

    public String upstreamSchemaName() {
        if (!isUpstreamSchemaRef()) {
            return null;
        }
        return fromSchema.substring(fromSchema.indexOf(':') + 1);
    }

    public boolean isUnmodifiedTypeAlias() {
        return fromSchema != null
                && fromSchema.startsWith("#/x-portloom/types/")
                && include.isEmpty()
                && exclude.isEmpty()
                && addFields.isEmpty()
                && map.isEmpty();
    }
}
