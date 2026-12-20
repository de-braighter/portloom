package dev.portloom.codegen;

import dev.portloom.spec.model.PortableSchema;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.validation.SemanticInvariantValidator;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Generates immutable Java 21 value objects, DTOs, slice domain records (with {@code with*} copy methods),
 * and strongly typed hook interfaces from a validated 4-primitive {@link PortloomDocument}.
 */
public final class JavaCodeGenerator {

    public CodegenResult generate(PortloomDocument document, CodegenConfig config) {
        JavaTypeMapper typeMapper = new JavaTypeMapper(config);
        RecordSourceEmitter recordEmitter = new RecordSourceEmitter(typeMapper);
        SourceWriter writer = new SourceWriter(config);

        // 1. x-portloom.types (internal domain value objects / enums)
        document.extension().types().forEach((name, schema) -> {
            String className = NamingConventions.toPascalCase(name);
            String source = emitSchemaType(recordEmitter, config.typesPackage(), className, schema, false,
                    "Generated internal domain type from x-portloom.types." + name);
            writer.writeIfNotHandwritten(config.typesPackage(), className, source);
        });

        // 2. components.schemas (public wire DTOs)
        document.componentSchemas().forEach((name, schema) -> {
            String className = NamingConventions.toPascalCase(name);
            String source = emitSchemaType(recordEmitter, config.dtoPackage(), className, schema, false,
                    "Generated DTO record from components.schemas." + name);
            writer.writeIfNotHandwritten(config.dtoPackage(), className, source);
        });

        // 3. slices.*.model (domain aggregates / ACL projections with with* copy methods)
        for (SliceSpec slice : document.extension().slices().values()) {
            String className = NamingConventions.toPascalCase(slice.name());
            Map<String, PortableSchema> fields = SemanticInvariantValidator.resolveDomainFields(document, slice);
            List<String> required = resolveDomainRequiredFields(document, slice, fields);
            String source = recordEmitter.emitRecord(
                    config.modelPackage(),
                    className,
                    fields,
                    required,
                    true,
                    "Generated immutable domain model for slice '" + slice.name() + "'.");
            writer.writeIfNotHandwritten(config.modelPackage(), className, source);
        }

        // 4. Strongly typed Hook interfaces
        new HookSourceEmitter(config, typeMapper, writer).emitAll(document);

        return writer.result();
    }

    private String emitSchemaType(
            RecordSourceEmitter recordEmitter,
            String pkg,
            String className,
            PortableSchema schema,
            boolean withCopyMethods,
            String comment) {
        if (!schema.enumValues().isEmpty()) {
            return recordEmitter.emitTopLevelEnum(pkg, className, schema.enumValues(), comment);
        }
        return recordEmitter.emitRecord(
                pkg,
                className,
                schema.properties(),
                schema.required(),
                withCopyMethods,
                comment);
    }

    private List<String> resolveDomainRequiredFields(
            PortloomDocument doc,
            SliceSpec slice,
            Map<String, PortableSchema> fields) {
        PortableSchema base = slice.model().fromSchema() == null
                ? null
                : doc.resolveSchemaRef(slice.model().fromSchema());
        List<String> required = new ArrayList<>();
        if (base != null) {
            for (String req : base.required()) {
                if (fields.containsKey(req)) {
                    required.add(req);
                }
            }
        }
        for (String added : slice.model().addFields().keySet()) {
            if (!required.contains(added)) {
                required.add(added);
            }
        }
        return required;
    }
}
