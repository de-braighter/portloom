package dev.portloom.spec.model;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Root {@code x-portloom} v1.0 4-primitive extension metadata parsed from an OpenAPI 3.1 document.
 */
public record PortloomExtension(
        String version,
        Map<String, ContextSlotSpec> context,
        Map<String, PortableSchema> types,
        Map<String, FlowDefinitionSpec> templates,
        Map<String, UpstreamSpec> upstreams,
        Map<String, ChannelSpec> channels,
        Map<String, SliceSpec> slices,
        TriggersSpec triggers) {

    public PortloomExtension {
        context = context == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(context));
        types = types == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(types));
        templates = templates == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(templates));
        upstreams = upstreams == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(upstreams));
        channels = channels == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(channels));
        slices = slices == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(slices));
        triggers = triggers == null ? TriggersSpec.empty() : triggers;
    }

    public static PortloomExtension empty() {
        return new PortloomExtension(
                null, Map.of(), Map.of(), Map.of(), Map.of(), Map.of(), Map.of(), TriggersSpec.empty());
    }
}
