package dev.portloom.spec.parser;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.dataformat.yaml.YAMLFactory;
import dev.portloom.core.search.SortDirection;
import dev.portloom.spec.model.AdapterBindingSpec;
import dev.portloom.spec.model.ChannelSpec;
import dev.portloom.spec.model.CircuitBreakerPolicySpec;
import dev.portloom.spec.model.CommitMode;
import dev.portloom.spec.model.ContextSlotSpec;
import dev.portloom.spec.model.DocumentBindingSpec;
import dev.portloom.spec.model.EmitStepSpec;
import dev.portloom.spec.model.FieldMappingRuleSpec;
import dev.portloom.spec.model.FilterRuleSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.FlowRef;
import dev.portloom.spec.model.FlowWhenSpec;
import dev.portloom.spec.model.HttpBindingSpec;
import dev.portloom.spec.model.IndexSpec;
import dev.portloom.spec.model.LoadStepSpec;
import dev.portloom.spec.model.MessageTriggerSpec;
import dev.portloom.spec.model.OperationBindingSpec;
import dev.portloom.spec.model.PathOperationSpec;
import dev.portloom.spec.model.PortableSchema;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.PortloomExtension;
import dev.portloom.spec.model.ProjectionSpec;
import dev.portloom.spec.model.PropertyExtensionSpec;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.RelationalChildTableSpec;
import dev.portloom.spec.model.RelationalColumnRuleSpec;
import dev.portloom.spec.model.ResiliencePolicySpec;
import dev.portloom.spec.model.RetryPolicySpec;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.model.SliceStateSpec;
import dev.portloom.spec.model.TimerTriggerSpec;
import dev.portloom.spec.model.TriggerTargetSpec;
import dev.portloom.spec.model.TriggersSpec;
import dev.portloom.spec.model.UpstreamDocument;
import dev.portloom.spec.model.UpstreamSpec;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

/**
 * Parses OpenAPI 3.1 YAML/JSON documents containing the 4-primitive {@code x-portloom} v1.0 extension
 * ({@code Projection}, {@code AdapterBinding}, {@code FlowDefinition}, {@code Triggers}) into an immutable metamodel.
 */
public final class PortloomSpecParser {

    private static final Set<String> HTTP_METHODS =
            Set.of("get", "post", "put", "patch", "delete", "head", "options");

    private final ObjectMapper yamlMapper;
    private final ObjectMapper jsonMapper;

    public PortloomSpecParser() {
        this.yamlMapper = new ObjectMapper(new YAMLFactory());
        this.jsonMapper = new ObjectMapper();
    }

    public PortloomDocument parseFile(Path file) {
        if (file == null || !Files.exists(file)) {
            throw new SpecParseException("Specification file does not exist: " + file);
        }
        try (InputStream in = Files.newInputStream(file)) {
            Path normalized = file.toAbsolutePath().normalize();
            String fileName = normalized.getFileName().toString().toLowerCase(Locale.ROOT);
            JsonNode root = readTree(in, fileName);
            Path baseDir = normalized.getParent();
            return parseTree(root, baseDir, rel -> loadRelativeFile(baseDir, rel));
        } catch (IOException ex) {
            throw new SpecParseException("Failed to read specification file: " + file, ex);
        }
    }

    public PortloomDocument parseClasspath(String resourcePath) {
        String normalized = resourcePath.startsWith("/") ? resourcePath.substring(1) : resourcePath;
        int lastSlash = normalized.lastIndexOf('/');
        String parentDir = lastSlash >= 0 ? normalized.substring(0, lastSlash) : "";
        try (InputStream in = getResourceStream(normalized)) {
            if (in == null) {
                throw new SpecParseException("Classpath specification resource not found: " + resourcePath);
            }
            JsonNode root = readTree(in, normalized.toLowerCase(Locale.ROOT));
            return parseTree(root, null, rel -> loadRelativeClasspath(parentDir, rel));
        } catch (IOException ex) {
            throw new SpecParseException("Failed to read classpath specification: " + resourcePath, ex);
        }
    }

    public PortloomDocument parseString(String yamlOrJson, Path baseDirectory) {
        try {
            String trimmed = yamlOrJson.stripLeading();
            JsonNode root = trimmed.startsWith("{")
                    ? jsonMapper.readTree(yamlOrJson)
                    : yamlMapper.readTree(yamlOrJson);
            return parseTree(root, baseDirectory, rel -> loadRelativeFile(baseDirectory, rel));
        } catch (IOException ex) {
            throw new SpecParseException("Failed to parse specification string", ex);
        }
    }

    private JsonNode readTree(InputStream in, String lowerName) throws IOException {
        return lowerName.endsWith(".json") ? jsonMapper.readTree(in) : yamlMapper.readTree(in);
    }

    private PortloomDocument parseTree(
            JsonNode root,
            Path baseDirectory,
            Function<String, JsonNode> upstreamLoader) {
        if (root == null || !root.isObject()) {
            throw new SpecParseException("OpenAPI specification root must be a YAML/JSON object");
        }
        String openApiVersion = textOrNull(root, "openapi");
        JsonNode info = root.get("info");
        String title = info == null ? null : textOrNull(info, "title");
        String apiVersion = info == null ? null : textOrNull(info, "version");

        Map<String, PortableSchema> componentSchemas = parseSchemaMap(root.path("components").path("schemas"));
        JsonNode extNode = root.get("x-portloom");
        PortloomExtension extension = extNode == null || !extNode.isObject()
                ? PortloomExtension.empty()
                : parseExtension(extNode);

        List<PathOperationSpec> pathOperations = parsePathOperations(root.path("paths"));
        Map<String, UpstreamDocument> upstreamDocs = loadUpstreamDocuments(extension.upstreams(), upstreamLoader);

        return new PortloomDocument(
                openApiVersion,
                title,
                apiVersion,
                baseDirectory,
                root,
                extension,
                componentSchemas,
                pathOperations,
                upstreamDocs);
    }

    private Map<String, UpstreamDocument> loadUpstreamDocuments(
            Map<String, UpstreamSpec> upstreams,
            Function<String, JsonNode> upstreamLoader) {
        Map<String, UpstreamDocument> result = new LinkedHashMap<>();
        for (UpstreamSpec upstream : upstreams.values()) {
            if (upstream.spec() == null || upstream.spec().isBlank()) {
                continue;
            }
            JsonNode upstreamRoot = upstreamLoader.apply(upstream.spec());
            if (upstreamRoot == null || !upstreamRoot.isObject()) {
                continue;
            }
            Map<String, PortableSchema> schemas = parseSchemaMap(upstreamRoot.path("components").path("schemas"));
            Map<String, UpstreamDocument.UpstreamOperation> ops = new LinkedHashMap<>();
            JsonNode paths = upstreamRoot.path("paths");
            if (paths.isObject()) {
                paths.fields().forEachRemaining(pathEntry -> {
                    JsonNode pathItem = pathEntry.getValue();
                    if (!pathItem.isObject()) {
                        return;
                    }
                    pathItem.fields().forEachRemaining(methodEntry -> {
                        String method = methodEntry.getKey().toLowerCase(Locale.ROOT);
                        if (!HTTP_METHODS.contains(method) || !methodEntry.getValue().isObject()) {
                            return;
                        }
                        String opId = textOrNull(methodEntry.getValue(), "operationId");
                        if (opId != null && !opId.isBlank()) {
                            ops.put(opId, new UpstreamDocument.UpstreamOperation(
                                    opId, method.toUpperCase(Locale.ROOT), pathEntry.getKey()));
                        }
                    });
                });
            }
            result.put(upstream.name(), new UpstreamDocument(upstream.name(), upstream.spec(), schemas, ops));
        }
        return result;
    }

    private JsonNode loadRelativeFile(Path baseDir, String relative) {
        if (baseDir == null || relative == null || relative.startsWith("http://") || relative.startsWith("https://")) {
            return null;
        }
        Path resolved = baseDir.resolve(relative).normalize();
        if (!Files.exists(resolved)) {
            throw new SpecParseException("Referenced upstream OpenAPI spec not found: " + resolved);
        }
        try (InputStream in = Files.newInputStream(resolved)) {
            return readTree(in, resolved.getFileName().toString().toLowerCase(Locale.ROOT));
        } catch (IOException ex) {
            throw new SpecParseException("Failed to read upstream OpenAPI spec: " + resolved, ex);
        }
    }

    private JsonNode loadRelativeClasspath(String parentDir, String relative) {
        if (relative == null || relative.startsWith("http://") || relative.startsWith("https://")) {
            return null;
        }
        String cleaned = relative.startsWith("./") ? relative.substring(2) : relative;
        String joined = parentDir.isEmpty() ? cleaned : parentDir + "/" + cleaned;
        try (InputStream in = getResourceStream(joined)) {
            if (in == null) {
                throw new SpecParseException("Referenced classpath upstream OpenAPI spec not found: " + joined);
            }
            return readTree(in, joined.toLowerCase(Locale.ROOT));
        } catch (IOException ex) {
            throw new SpecParseException("Failed to read classpath upstream spec: " + joined, ex);
        }
    }

    private InputStream getResourceStream(String path) {
        ClassLoader loader = Thread.currentThread().getContextClassLoader();
        if (loader == null) {
            loader = PortloomSpecParser.class.getClassLoader();
        }
        return loader.getResourceAsStream(path);
    }

    private PortloomExtension parseExtension(JsonNode node) {
        String version = textOrNull(node, "version");
        Map<String, ContextSlotSpec> context = parseContext(node.path("context"));
        Map<String, PortableSchema> types = parseSchemaMap(node.path("types"));
        Map<String, FlowDefinitionSpec> templates = parseFlows(node.path("templates"));
        Map<String, UpstreamSpec> upstreams = parseUpstreams(node.path("upstreams"));
        Map<String, ChannelSpec> channels = parseChannels(node.path("channels"));
        Map<String, SliceSpec> slices = parseSlices(node.path("slices"));
        TriggersSpec triggers = parseTriggers(node.path("triggers"));
        return new PortloomExtension(version, context, types, templates, upstreams, channels, slices, triggers);
    }

    private Map<String, ContextSlotSpec> parseContext(JsonNode node) {
        Map<String, ContextSlotSpec> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode slot = entry.getValue();
            boolean required = !slot.has("required") || slot.path("required").asBoolean(true);
            result.put(entry.getKey(), new ContextSlotSpec(
                    entry.getKey(),
                    parseSchema(slot.path("schema")),
                    textOrNull(slot, "source"),
                    textOrNull(slot, "providerHook"),
                    required));
        });
        return result;
    }

    private Map<String, UpstreamSpec> parseUpstreams(JsonNode node) {
        Map<String, UpstreamSpec> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode u = entry.getValue();
            result.put(entry.getKey(), new UpstreamSpec(
                    entry.getKey(),
                    textOrNull(u, "spec"),
                    textOrNull(u, "authProfile"),
                    parseResilience(u.get("resilience"))));
        });
        return result;
    }

    private ResiliencePolicySpec parseResilience(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        Duration timeout = node.has("timeout") ? parseDuration(node.path("timeout").asText()) : Duration.ofSeconds(2);
        RetryPolicySpec retry = parseRetry(node.get("retry"));
        CircuitBreakerPolicySpec cb = null;
        JsonNode cbNode = node.get("circuitBreaker");
        if (cbNode != null && cbNode.isObject()) {
            cb = new CircuitBreakerPolicySpec(
                    cbNode.path("failureRateThreshold").asDouble(50.0),
                    cbNode.has("openDuration") ? parseDuration(cbNode.path("openDuration").asText()) : Duration.ofSeconds(15));
        }
        return new ResiliencePolicySpec(timeout, retry, cb);
    }

    private RetryPolicySpec parseRetry(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        return new RetryPolicySpec(
                node.path("maxAttempts").asInt(3),
                node.path("backoff").asText("exponential-jitter"),
                node.has("initialDelay") ? parseDuration(node.path("initialDelay").asText()) : Duration.ofMillis(200));
    }

    private Map<String, ChannelSpec> parseChannels(JsonNode node) {
        Map<String, ChannelSpec> channels = new LinkedHashMap<>();
        if (!node.isObject()) {
            return channels;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode ch = entry.getValue();
            channels.put(entry.getKey(), new ChannelSpec(
                    entry.getKey(),
                    textOrNull(ch, "kind"),
                    textOrNull(ch, "envelope"),
                    textOrNull(ch, "guaranteed")));
        });
        return channels;
    }

    private Map<String, SliceSpec> parseSlices(JsonNode node) {
        Map<String, SliceSpec> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode s = entry.getValue();
            result.put(entry.getKey(), new SliceSpec(
                    entry.getKey(),
                    textOrNull(s, "key"),
                    stringList(s.path("templates")),
                    parseProjection(s.get("model")),
                    parseBinding(s.get("binding")),
                    parseSliceState(s.get("state")),
                    parseFlows(s.path("flows"))));
        });
        return result;
    }

    private ProjectionSpec parseProjection(JsonNode node) {
        if (node == null || !node.isObject()) {
            return ProjectionSpec.empty();
        }
        return new ProjectionSpec(
                textOrNull(node, "fromSchema"),
                stringList(node.path("include")),
                stringList(node.path("exclude")),
                parseSchemaMap(node.path("addFields")),
                stringList(node.path("traits")),
                parseMappingRuleMap(node.path("map")));
    }

    private AdapterBindingSpec parseBinding(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        if (node.has("relational")) {
            return parseRelational(node.get("relational"));
        }
        if (node.has("document")) {
            return parseDocument(node.get("document"));
        }
        if (node.has("http")) {
            return parseHttpBinding(node.get("http"));
        }
        return null;
    }

    private RelationalBindingSpec parseRelational(JsonNode node) {
        boolean lockEnabled = true;
        String lockColumn = "version";
        if (node.has("optimisticLock")) {
            JsonNode lockNode = node.get("optimisticLock");
            if (lockNode.isBoolean()) {
                lockEnabled = lockNode.asBoolean();
                lockColumn = lockEnabled ? "version" : null;
            } else {
                lockEnabled = true;
                lockColumn = lockNode.asText();
            }
        }
        Map<String, RelationalColumnRuleSpec> columns = parseColumnRuleMap(node.path("columns"));
        Map<String, RelationalChildTableSpec> children = new LinkedHashMap<>();
        JsonNode chNode = node.path("children");
        if (chNode.isObject()) {
            chNode.fields().forEachRemaining(entry -> {
                JsonNode c = entry.getValue();
                children.put(entry.getKey(), new RelationalChildTableSpec(
                        textOrNull(c, "table"),
                        textOrNull(c, "foreignKey"),
                        textOrNull(c, "orderBy")));
            });
        }
        return new RelationalBindingSpec(
                textOrNull(node, "table"),
                textOrNull(node, "primaryKey"),
                lockEnabled,
                lockColumn,
                columns,
                children,
                parseIndexes(node.path("indexes")));
    }

    private Map<String, RelationalColumnRuleSpec> parseColumnRuleMap(JsonNode node) {
        Map<String, RelationalColumnRuleSpec> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode r = entry.getValue();
            result.put(entry.getKey(), new RelationalColumnRuleSpec(
                    textOrNull(r, "column"),
                    textOrNull(r, "references"),
                    r.has("length") ? r.get("length").asInt() : null,
                    r.has("precision") ? r.get("precision").asInt() : null,
                    r.has("scale") ? r.get("scale").asInt() : null,
                    r.has("nullable") ? r.get("nullable").asBoolean() : null,
                    r.has("unique") ? r.get("unique").asBoolean() : null,
                    textOrNull(r, "converterHook")));
        });
        return result;
    }

    private DocumentBindingSpec parseDocument(JsonNode node) {
        Map<Integer, String> upcasters = new LinkedHashMap<>();
        JsonNode upNode = node.path("upcasters");
        if (upNode.isObject()) {
            upNode.fields().forEachRemaining(e -> upcasters.put(Integer.parseInt(e.getKey()), e.getValue().asText()));
        }
        return new DocumentBindingSpec(
                textOrNull(node, "collection"),
                textOrNull(node, "documentId"),
                textOrNull(node, "partitionKey"),
                !node.has("optimisticLock") || node.get("optimisticLock").asBoolean(true),
                node.path("schemaVersion").asInt(1),
                upcasters,
                textOrNull(node, "ttlField"),
                parseIndexes(node.path("indexes")),
                parseProjection(node.get("projection")));
    }

    private List<IndexSpec> parseIndexes(JsonNode node) {
        List<IndexSpec> result = new ArrayList<>();
        if (node.isArray()) {
            for (JsonNode idx : node) {
                result.add(new IndexSpec(
                        stringList(idx.path("fields")),
                        idx.path("unique").asBoolean(false)));
            }
        }
        return result;
    }

    private HttpBindingSpec parseHttpBinding(JsonNode node) {
        Map<String, HttpBindingSpec.HttpOpSpec> ops = new LinkedHashMap<>();
        JsonNode opsNode = node.path("ops");
        if (opsNode.isObject()) {
            opsNode.fields().forEachRemaining(e -> {
                JsonNode op = e.getValue();
                ops.put(e.getKey(), new HttpBindingSpec.HttpOpSpec(
                        e.getKey(),
                        textOrNull(op, "operationId"),
                        textOrNull(op, "method"),
                        textOrNull(op, "path"),
                        textOrNull(op, "idempotencyKeyFrom"),
                        parseProjection(op.get("request")),
                        parseProjection(op.get("response"))));
            });
        }
        Duration cacheTtl = node.has("cacheTtl") ? parseDuration(node.get("cacheTtl").asText()) : null;
        return new HttpBindingSpec(
                textOrNull(node, "upstream"),
                cacheTtl,
                textOrNull(node, "errorHook"),
                ops);
    }

    private SliceStateSpec parseSliceState(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        return new SliceStateSpec(
                textOrNull(node, "field"),
                textOrNull(node, "initial"),
                stringList(node.path("terminal")));
    }

    private Map<String, FlowDefinitionSpec> parseFlows(JsonNode node) {
        Map<String, FlowDefinitionSpec> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode f = entry.getValue();
            if (!f.isObject()) {
                return;
            }
            JsonNode whenNode = f.get("when");
            FlowWhenSpec when = (whenNode == null || !whenNode.isObject())
                    ? FlowWhenSpec.empty()
                    : new FlowWhenSpec(
                            stringList(whenNode.path("stateIn")),
                            stringList(whenNode.path("guards")),
                            textOrNull(whenNode, "blockedReason"));

            Map<String, FlowOutcomeSpec> on = new LinkedHashMap<>();
            JsonNode onNode = f.path("on");
            if (onNode.isObject()) {
                onNode.fields().forEachRemaining(branchEntry ->
                        on.put(branchEntry.getKey(), parseFlowOutcome(branchEntry.getValue())));
            }
            FlowOutcomeSpec outcome = f.has("outcome") ? parseFlowOutcome(f.get("outcome")) : null;

            result.put(entry.getKey(), new FlowDefinitionSpec(
                    entry.getKey(),
                    parseProjection(f.get("input")),
                    when,
                    parseLoadSteps(f.path("load")),
                    textOrNull(f, "decide"),
                    on,
                    outcome,
                    textOrNull(f, "outOverrideHook")));
        });
        return result;
    }

    private FlowOutcomeSpec parseFlowOutcome(JsonNode node) {
        if (node == null || !node.isObject()) {
            return FlowOutcomeSpec.none();
        }
        return new FlowOutcomeSpec(
                textOrNull(node, "toState"),
                textOrNull(node, "mutator"),
                CommitMode.fromSpec(textOrNull(node, "commit"), CommitMode.NONE),
                parseEmitList(node.path("emit")));
    }

    private Map<String, LoadStepSpec> parseLoadSteps(JsonNode node) {
        Map<String, LoadStepSpec> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode l = entry.getValue();
            boolean required = !l.has("required") || l.get("required").asBoolean(true);
            String rawCall = textOrNull(l, "call");
            FlowRef call = rawCall == null ? null : parseFlowRefSafely(rawCall);
            result.put(entry.getKey(), new LoadStepSpec(
                    entry.getKey(),
                    call,
                    textOrNull(l, "inputFrom"),
                    required));
        });
        return result;
    }

    private List<EmitStepSpec> parseEmitList(JsonNode node) {
        List<EmitStepSpec> result = new ArrayList<>();
        if (node.isArray()) {
            for (JsonNode e : node) {
                result.add(new EmitStepSpec(
                        textOrNull(e, "channel"),
                        textOrNull(e, "eventType"),
                        textOrNull(e, "orderingKeyFrom"),
                        parseProjection(e.get("projection")),
                        textOrNull(e, "projectorHook")));
            }
        }
        return result;
    }

    private TriggersSpec parseTriggers(JsonNode node) {
        if (!node.isObject()) {
            return TriggersSpec.empty();
        }
        List<MessageTriggerSpec> messages = new ArrayList<>();
        JsonNode msgNode = node.path("messages");
        if (msgNode.isArray()) {
            for (JsonNode m : msgNode) {
                messages.add(new MessageTriggerSpec(
                        textOrNull(m, "id"),
                        textOrNull(m, "channel"),
                        textOrNull(m, "eventType"),
                        textOrNull(m, "idempotentBy"),
                        parseResilience(m.get("resilience")),
                        textOrNull(m, "deadLetterChannel"),
                        parseTriggerTarget(m.path("target"))));
            }
        }
        List<TimerTriggerSpec> timers = new ArrayList<>();
        JsonNode timerNode = node.path("timers");
        if (timerNode.isArray()) {
            for (JsonNode t : timerNode) {
                TimerTriggerSpec.RepeatSpec repeat = null;
                if (t.has("repeat") && t.get("repeat").isObject()) {
                    JsonNode r = t.get("repeat");
                    repeat = new TimerTriggerSpec.RepeatSpec(
                            parseDuration(r.path("every").asText()),
                            r.has("maxOccurrences") ? r.get("maxOccurrences").asInt() : null);
                }
                timers.add(new TimerTriggerSpec(
                        textOrNull(t, "id"),
                        stringList(t.path("inStates")),
                        t.has("after") ? parseDuration(t.get("after").asText()) : null,
                        textOrNull(t, "atField"),
                        repeat,
                        parseTriggerTarget(t.path("target"))));
            }
        }
        return new TriggersSpec(messages, timers);
    }

    private TriggerTargetSpec parseTriggerTarget(JsonNode node) {
        String rawFlow = textOrNull(node, "flow");
        FlowRef flow = rawFlow == null ? null : parseFlowRefSafely(rawFlow);
        return new TriggerTargetSpec(flow, textOrNull(node, "keyFrom"), parseProjection(node.get("projection")));
    }

    private Map<String, FieldMappingRuleSpec> parseMappingRuleMap(JsonNode node) {
        Map<String, FieldMappingRuleSpec> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode m = entry.getValue();
            Object defVal = m.has("defaultValue") ? jsonNodeToJava(m.get("defaultValue")) : null;
            result.put(entry.getKey(), new FieldMappingRuleSpec(
                    textOrNull(m, "from"),
                    stringList(m.path("fields")),
                    m.path("ignore").asBoolean(false),
                    defVal,
                    textOrNull(m, "converterHook")));
        });
        return result;
    }

    private List<PathOperationSpec> parsePathOperations(JsonNode pathsNode) {
        List<PathOperationSpec> result = new ArrayList<>();
        if (!pathsNode.isObject()) {
            return result;
        }
        pathsNode.fields().forEachRemaining(pathEntry -> {
            JsonNode pathItem = pathEntry.getValue();
            if (!pathItem.isObject()) {
                return;
            }
            pathItem.fields().forEachRemaining(methodEntry -> {
                String method = methodEntry.getKey().toLowerCase(Locale.ROOT);
                if (!HTTP_METHODS.contains(method) || !methodEntry.getValue().isObject()) {
                    return;
                }
                JsonNode op = methodEntry.getValue();
                if (!op.has("x-portloom") || !op.get("x-portloom").isObject()) {
                    return;
                }
                String reqRef = extractSchemaRef(op.path("requestBody").path("content").path("application/json").path("schema"));
                int successStatus = 200;
                String respRef = null;
                JsonNode responses = op.path("responses");
                if (responses.isObject()) {
                    var iter = responses.fields();
                    while (iter.hasNext()) {
                        var respEntry = iter.next();
                        if (respEntry.getKey().startsWith("2")) {
                            successStatus = Integer.parseInt(respEntry.getKey());
                            respRef = extractSchemaRef(
                                    respEntry.getValue().path("content").path("application/json").path("schema"));
                            break;
                        }
                    }
                }
                result.add(new PathOperationSpec(
                        pathEntry.getKey(),
                        method.toUpperCase(Locale.ROOT),
                        textOrNull(op, "operationId"),
                        reqRef,
                        respRef,
                        successStatus,
                        parseOperationBinding(op.get("x-portloom"))));
            });
        });
        return result;
    }

    private OperationBindingSpec parseOperationBinding(JsonNode node) {
        OperationBindingSpec.SortDefaultSpec defaultSort = null;
        if (node.has("defaultSort") && node.get("defaultSort").isObject()) {
            JsonNode ds = node.get("defaultSort");
            String dirText = textOrNull(ds, "direction");
            SortDirection dir = dirText == null ? SortDirection.ASC : SortDirection.valueOf(dirText);
            defaultSort = new OperationBindingSpec.SortDefaultSpec(textOrNull(ds, "field"), dir);
        }
        String rawFlow = textOrNull(node, "flow");
        FlowRef flow = rawFlow == null ? null : parseFlowRefSafely(rawFlow);
        return new OperationBindingSpec(
                flow,
                textOrNull(node, "keyParam"),
                node.path("maxPageSize").asInt(100),
                defaultSort,
                node.path("includeAllowedFlows").asBoolean(false));
    }

    private Map<String, PortableSchema> parseSchemaMap(JsonNode node) {
        Map<String, PortableSchema> result = new LinkedHashMap<>();
        if (!node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(e -> result.put(e.getKey(), parseSchema(e.getValue())));
        return result;
    }

    private PortableSchema parseSchema(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        String type = null;
        List<String> types = List.of();
        JsonNode typeNode = node.get("type");
        if (typeNode != null) {
            if (typeNode.isTextual()) {
                type = typeNode.asText();
            } else if (typeNode.isArray()) {
                types = stringList(typeNode);
            }
        }
        Boolean addPropsAllowed = null;
        PortableSchema addPropsSchema = null;
        JsonNode addProps = node.get("additionalProperties");
        if (addProps != null) {
            if (addProps.isBoolean()) {
                addPropsAllowed = addProps.asBoolean();
            } else if (addProps.isObject()) {
                addPropsSchema = parseSchema(addProps);
            }
        }
        Map<String, PortableSchema> props = new LinkedHashMap<>();
        Map<String, PropertyExtensionSpec> propExts = new LinkedHashMap<>();
        JsonNode propsNode = node.path("properties");
        if (propsNode.isObject()) {
            propsNode.fields().forEachRemaining(entry -> {
                props.put(entry.getKey(), parseSchema(entry.getValue()));
                JsonNode ext = entry.getValue().get("x-portloom");
                if (ext != null && ext.isObject()) {
                    FilterRuleSpec filter = null;
                    if (ext.has("filter") && ext.get("filter").isObject()) {
                        JsonNode fn = ext.get("filter");
                        filter = new FilterRuleSpec(
                                textOrNull(fn, "field"),
                                textOrNull(fn, "op"),
                                textOrNull(fn, "predicateHook"));
                    }
                    propExts.put(entry.getKey(), new PropertyExtensionSpec(
                            textOrNull(ext, "from"),
                            textOrNull(ext, "converterHook"),
                            filter));
                }
            });
        }
        return new PortableSchema(
                textOrNull(node, "$ref"),
                type,
                types,
                textOrNull(node, "format"),
                textOrNull(node, "description"),
                stringList(node.path("enum")),
                node.has("default") ? jsonNodeToJava(node.get("default")) : null,
                node.has("minimum") ? node.get("minimum").numberValue() : null,
                node.has("maximum") ? node.get("maximum").numberValue() : null,
                node.has("minLength") ? node.get("minLength").asInt() : null,
                node.has("maxLength") ? node.get("maxLength").asInt() : null,
                textOrNull(node, "pattern"),
                node.has("items") ? parseSchema(node.get("items")) : null,
                node.has("uniqueItems") ? node.get("uniqueItems").asBoolean() : null,
                stringList(node.path("required")),
                addPropsAllowed,
                addPropsSchema,
                props,
                propExts);
    }

    private static FlowRef parseFlowRefSafely(String raw) {
        try {
            return FlowRef.parse(raw);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static String extractSchemaRef(JsonNode schemaNode) {
        if (schemaNode == null || !schemaNode.isObject()) {
            return null;
        }
        return textOrNull(schemaNode, "$ref");
    }

    private static String textOrNull(JsonNode node, String field) {
        if (node == null || !node.has(field) || node.get(field).isNull()) {
            return null;
        }
        return node.get(field).asText();
    }

    private static List<String> stringList(JsonNode node) {
        if (node == null || !node.isArray()) {
            return List.of();
        }
        List<String> list = new ArrayList<>();
        for (JsonNode item : node) {
            list.add(item.asText());
        }
        return list;
    }

    private static Duration parseDuration(String raw) {
        try {
            return Duration.parse(raw);
        } catch (RuntimeException ex) {
            throw new SpecParseException("Invalid ISO-8601 duration: '" + raw + "'", ex);
        }
    }

    private Object jsonNodeToJava(JsonNode node) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (node.isTextual()) {
            return node.asText();
        }
        if (node.isBoolean()) {
            return node.asBoolean();
        }
        if (node.isIntegralNumber()) {
            return node.longValue();
        }
        if (node.isFloatingPointNumber()) {
            return node.doubleValue();
        }
        return jsonMapper.convertValue(node, Object.class);
    }
}
