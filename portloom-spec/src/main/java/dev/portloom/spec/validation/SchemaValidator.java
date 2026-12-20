package dev.portloom.spec.validation;

import com.fasterxml.jackson.databind.JsonNode;
import com.networknt.schema.JsonSchema;
import com.networknt.schema.JsonSchemaFactory;
import com.networknt.schema.SpecVersion;
import com.networknt.schema.ValidationMessage;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Validates all three {@code x-portloom} v1.0 embedding points against the Draft 2020-12 JSON Schema:
 * root {@code #/x-portloom}, {@code paths.*.*.x-portloom}, and {@code components.schemas.*.properties.*.x-portloom}.
 */
public final class SchemaValidator {

    private static final String SCHEMA_RESOURCE = "schemas/v1/x-portloom.schema.json";
    private static final Set<String> HTTP_METHODS =
            Set.of("get", "post", "put", "patch", "delete", "head", "options");

    private final JsonSchema rootSchema;
    private final JsonSchema operationSchema;
    private final JsonSchema propertySchema;

    public SchemaValidator() {
        this(loadBundledSchemaNode());
    }

    public SchemaValidator(Path schemaFile) {
        this(readSchemaFile(schemaFile));
    }

    private SchemaValidator(JsonNode schemaNode) {
        JsonSchemaFactory factory = JsonSchemaFactory.getInstance(SpecVersion.VersionFlag.V202012);
        this.rootSchema = factory.getSchema(schemaNode);
        this.operationSchema = factory.getSchema(
                createRefWrapper("#/$defs/OperationBindingExtension", schemaNode));
        this.propertySchema = factory.getSchema(
                createRefWrapper("#/$defs/PropertyExtension", schemaNode));
    }

    public List<ValidationIssue> validate(JsonNode openApiRoot) {
        List<ValidationIssue> issues = new ArrayList<>();
        JsonNode extNode = openApiRoot.get("x-portloom");
        if (extNode == null || !extNode.isObject()) {
            issues.add(ValidationIssue.error("SCHEMA_MISSING_ROOT", "#/x-portloom",
                    "Missing required root 'x-portloom' object"));
            return issues;
        }
        collectMessages(rootSchema.validate(extNode), "#/x-portloom", issues);

        JsonNode paths = openApiRoot.path("paths");
        if (paths.isObject()) {
            paths.fields().forEachRemaining(pathEntry -> {
                JsonNode pathItem = pathEntry.getValue();
                if (!pathItem.isObject()) {
                    return;
                }
                pathItem.fields().forEachRemaining(methodEntry -> {
                    String method = methodEntry.getKey().toLowerCase(Locale.ROOT);
                    if (!HTTP_METHODS.contains(method)) {
                        return;
                    }
                    JsonNode opExt = methodEntry.getValue().get("x-portloom");
                    if (opExt != null) {
                        String pointer = "#/paths/" + escapePointer(pathEntry.getKey()) + "/" + method + "/x-portloom";
                        collectMessages(operationSchema.validate(opExt), pointer, issues);
                    }
                });
            });
        }

        JsonNode schemas = openApiRoot.path("components").path("schemas");
        if (schemas.isObject()) {
            schemas.fields().forEachRemaining(schemaEntry -> {
                JsonNode props = schemaEntry.getValue().path("properties");
                if (!props.isObject()) {
                    return;
                }
                Iterator<Map.Entry<String, JsonNode>> iter = props.fields();
                while (iter.hasNext()) {
                    Map.Entry<String, JsonNode> propEntry = iter.next();
                    JsonNode propExt = propEntry.getValue().get("x-portloom");
                    if (propExt != null) {
                        String pointer = "#/components/schemas/" + schemaEntry.getKey()
                                + "/properties/" + propEntry.getKey() + "/x-portloom";
                        collectMessages(propertySchema.validate(propExt), pointer, issues);
                    }
                }
            });
        }
        return issues;
    }

    private static void collectMessages(Set<ValidationMessage> messages, String basePointer, List<ValidationIssue> out) {
        for (ValidationMessage message : messages) {
            String location = message.getInstanceLocation() == null ? "" : message.getInstanceLocation().toString();
            String pointer = location.isEmpty() || "$".equals(location) ? basePointer : basePointer + "/" + location;
            out.add(ValidationIssue.error("JSON_SCHEMA_VIOLATION", pointer, message.getMessage()));
        }
    }

    private static JsonNode createRefWrapper(String ref, JsonNode rootSchemaNode) {
        var mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        var wrapper = mapper.createObjectNode();
        wrapper.put("$schema", "https://json-schema.org/draft/2020-12/schema");
        wrapper.put("$ref", ref);
        wrapper.set("$defs", rootSchemaNode.get("$defs"));
        return wrapper;
    }

    private static JsonNode loadBundledSchemaNode() {
        ClassLoader loader = Thread.currentThread().getContextClassLoader();
        if (loader == null) {
            loader = SchemaValidator.class.getClassLoader();
        }
        try (InputStream in = loader.getResourceAsStream(SCHEMA_RESOURCE)) {
            if (in == null) {
                throw new IllegalStateException("Bundled schema resource not found: " + SCHEMA_RESOURCE);
            }
            return new com.fasterxml.jackson.databind.ObjectMapper().readTree(in);
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to load bundled schema resource: " + SCHEMA_RESOURCE, ex);
        }
    }

    private static JsonNode readSchemaFile(Path schemaFile) {
        try (InputStream in = Files.newInputStream(schemaFile)) {
            return new com.fasterxml.jackson.databind.ObjectMapper().readTree(in);
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to read schema file: " + schemaFile, ex);
        }
    }

    private static String escapePointer(String segment) {
        return segment.replace("~", "~0").replace("/", "~1");
    }
}
