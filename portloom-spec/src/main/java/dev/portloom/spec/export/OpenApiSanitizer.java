package dev.portloom.spec.export;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.portloom.spec.model.PortloomDocument;

import java.util.Iterator;
import java.util.Map;

/**
 * Produces a public OpenAPI 3.1 document with all {@code x-portloom} keys recursively stripped
 * so internal persistence, package, upstream, and hook details never leak externally.
 */
public final class OpenApiSanitizer {

    public static final String EXTENSION_KEY = "x-portloom";

    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    private OpenApiSanitizer() {}

    public static JsonNode sanitize(PortloomDocument document) {
        return stripNode(document.rawTree());
    }

    public static JsonNode sanitize(JsonNode root) {
        return stripNode(root);
    }

    public static String toPrettyJson(PortloomDocument document) {
        try {
            return JSON_MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(sanitize(document));
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException("Failed to serialize sanitized OpenAPI JSON", ex);
        }
    }

    private static JsonNode stripNode(JsonNode node) {
        if (node == null) {
            return null;
        }
        if (node.isObject()) {
            ObjectNode copy = JSON_MAPPER.createObjectNode();
            Iterator<Map.Entry<String, JsonNode>> fields = node.fields();
            while (fields.hasNext()) {
                Map.Entry<String, JsonNode> entry = fields.next();
                if (EXTENSION_KEY.equals(entry.getKey())) {
                    continue;
                }
                copy.set(entry.getKey(), stripNode(entry.getValue()));
            }
            return copy;
        }
        if (node.isArray()) {
            ArrayNode copy = JSON_MAPPER.createArrayNode();
            for (JsonNode element : node) {
                copy.add(stripNode(element));
            }
            return copy;
        }
        return node.deepCopy();
    }
}
