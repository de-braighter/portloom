package dev.portloom.codegen;

import dev.portloom.spec.model.FieldMappingRuleSpec;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.LoadStepSpec;
import dev.portloom.spec.model.PortableSchema;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.validation.SemanticInvariantValidator;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Generates strongly typed Java 21 hook interfaces ({@code *Guard}, {@code *Decider} with nested {@code Outcome} enum,
 * {@code *Mutator}, and {@code *Converter}) from language-neutral {@code kebab-case} hook IDs across all slice flows.
 */
public final class HookSourceEmitter {

    private final CodegenConfig config;
    private final JavaTypeMapper typeMapper;
    private final SourceWriter writer;
    private final Set<String> emittedHooks = new HashSet<>();

    public HookSourceEmitter(CodegenConfig config, JavaTypeMapper typeMapper, SourceWriter writer) {
        this.config = config;
        this.typeMapper = typeMapper;
        this.writer = writer;
    }

    public void emitAll(PortloomDocument doc) {
        for (SliceSpec slice : doc.extension().slices().values()) {
            String sliceModelFqn = config.modelPackage() + "." + NamingConventions.toPascalCase(slice.name());
            emitConvertersForSlice(doc, slice);
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                for (String guardId : flow.guards()) {
                    emitGuard(guardId, sliceModelFqn);
                }
                if (flow.outcome() != null && flow.outcome().mutator() != null) {
                    emitMutator(flow.outcome().mutator(), slice.name(), sliceModelFqn);
                }
                if (flow.isDecisionFlow()) {
                    emitDecider(doc, slice, flow, sliceModelFqn);
                    for (FlowOutcomeSpec branch : flow.on().values()) {
                        if (branch.mutator() != null) {
                            emitMutator(branch.mutator(), slice.name(), sliceModelFqn);
                        }
                    }
                }
            }
        }
    }

    private void emitGuard(String hookId, String sliceModelFqn) {
        String className = NamingConventions.hookClassName(hookId, "Guard");
        if (!emittedHooks.add(className)) {
            return;
        }
        String source = "package " + config.hooksPackage() + ";\n\n"
                + "import dev.portloom.core.port.Guard;\n\n"
                + "/**\n * Generated guard hook contract for '" + hookId + "'.\n */\n"
                + "@FunctionalInterface\n"
                + "public interface " + className + " extends Guard<" + sliceModelFqn + "> {\n"
                + "}\n";
        writer.writeIfNotHandwritten(config.hooksPackage(), className, source);
    }

    private void emitMutator(String hookId, String sliceName, String sliceModelFqn) {
        String className = NamingConventions.hookClassName(hookId, "Mutator");
        if (!emittedHooks.add(className)) {
            return;
        }
        String paramName = NamingConventions.toCamelCase(sliceName);
        String source = "package " + config.hooksPackage() + ";\n\n"
                + "/**\n * Generated pure mutator hook contract for '" + hookId + "'.\n */\n"
                + "@FunctionalInterface\n"
                + "public interface " + className + " {\n"
                + "    " + sliceModelFqn + " mutate(" + sliceModelFqn + " " + paramName + ");\n"
                + "}\n";
        writer.writeIfNotHandwritten(config.hooksPackage(), className, source);
    }

    private void emitDecider(PortloomDocument doc, SliceSpec slice, FlowDefinitionSpec flow, String sliceModelFqn) {
        String className = NamingConventions.hookClassName(flow.decide(), "Decider");
        if (!emittedHooks.add(className)) {
            return;
        }
        List<String> params = new ArrayList<>();
        params.add(sliceModelFqn + " " + NamingConventions.toCamelCase(slice.name()));
        for (LoadStepSpec step : flow.load().values()) {
            String slotType = resolveLoadSlotJavaType(doc, step);
            params.add(slotType + " " + NamingConventions.toCamelCase(step.slot()));
        }

        List<String> outcomes = new ArrayList<>(flow.on().keySet());
        StringBuilder sb = new StringBuilder();
        sb.append("package ").append(config.hooksPackage()).append(";\n\n");
        sb.append("/**\n * Generated pure decision hook contract for '").append(flow.decide()).append("'.\n */\n");
        sb.append("@FunctionalInterface\n");
        sb.append("public interface ").append(className).append(" {\n\n");
        sb.append("    enum Outcome {\n");
        for (int i = 0; i < outcomes.size(); i++) {
            sb.append("        ").append(outcomes.get(i));
            if (i < outcomes.size() - 1) {
                sb.append(",");
            }
            sb.append("\n");
        }
        sb.append("    }\n\n");
        sb.append("    Outcome decide(").append(String.join(", ", params)).append(");\n");
        sb.append("}\n");
        writer.writeIfNotHandwritten(config.hooksPackage(), className, sb.toString());
    }

    private void emitConvertersForSlice(PortloomDocument doc, SliceSpec slice) {
        PortableSchema wireSchema = slice.model().fromSchema() == null
                ? null
                : doc.resolveSchemaRef(slice.model().fromSchema());
        Map<String, PortableSchema> domainFields = SemanticInvariantValidator.resolveDomainFields(doc, slice);

        slice.model().map().forEach((targetField, rule) -> {
            if (rule.converterHook() == null || rule.converterHook().isBlank()) {
                return;
            }
            emitConverter(rule.converterHook(), targetField, rule, wireSchema, domainFields);
        });
    }

    private void emitConverter(
            String hookId,
            String targetField,
            FieldMappingRuleSpec rule,
            PortableSchema wireSchema,
            Map<String, PortableSchema> domainFields) {
        String className = NamingConventions.hookClassName(hookId, "Converter");
        if (!emittedHooks.add(className)) {
            return;
        }
        PortableSchema targetSchema = domainFields.get(targetField);
        String targetType = typeMapper.resolveFieldType(targetSchema, targetField, true, true);

        StringBuilder sb = new StringBuilder();
        sb.append("package ").append(config.hooksPackage()).append(";\n\n");
        sb.append("import dev.portloom.core.port.BiDirectionalConverter;\n\n");
        sb.append("/**\n * Generated bidirectional converter hook contract for '").append(hookId).append("'.\n */\n");

        if (rule.isBundle()) {
            List<String> bundleComponents = new ArrayList<>();
            for (String wireField : rule.fields()) {
                PortableSchema fieldSchema = wireSchema == null ? null : wireSchema.properties().get(wireField);
                String fieldType = typeMapper.resolveFieldType(fieldSchema, wireField, true, true);
                bundleComponents.add(fieldType + " " + wireField);
            }
            sb.append("public interface ").append(className)
                    .append(" extends BiDirectionalConverter<").append(className).append(".Fields, ")
                    .append(targetType).append("> {\n\n");
            sb.append("    record Fields(").append(String.join(", ", bundleComponents)).append(") {}\n");
            sb.append("}\n");
        } else {
            sb.append("public interface ").append(className)
                    .append(" extends BiDirectionalConverter<Object, ").append(targetType).append("> {\n");
            sb.append("}\n");
        }
        writer.writeIfNotHandwritten(config.hooksPackage(), className, sb.toString());
    }

    private String resolveLoadSlotJavaType(PortloomDocument doc, LoadStepSpec step) {
        if (step.call() == null) {
            return "Object";
        }
        SliceSpec target = doc.extension().slices().get(step.call().slice());
        String baseType;
        if (target != null && target.model().isUnmodifiedTypeAlias()) {
            String typeName = PortloomDocument.extractSchemaName(target.model().fromSchema());
            baseType = config.typesPackage() + "." + NamingConventions.toPascalCase(typeName);
        } else {
            baseType = config.modelPackage() + "." + NamingConventions.toPascalCase(step.call().slice());
        }
        return step.required() ? baseType : "java.util.Optional<" + baseType + ">";
    }
}
