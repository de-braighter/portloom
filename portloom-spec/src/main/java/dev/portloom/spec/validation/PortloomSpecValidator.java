package dev.portloom.spec.validation;

import dev.portloom.spec.model.PortloomDocument;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * Combined validator running Draft 2020-12 JSON Schema checks and all 7 semantic graph invariants.
 */
public final class PortloomSpecValidator {

    private final SchemaValidator schemaValidator;
    private final SemanticInvariantValidator semanticValidator;

    public PortloomSpecValidator() {
        this.schemaValidator = new SchemaValidator();
        this.semanticValidator = new SemanticInvariantValidator();
    }

    public PortloomSpecValidator(Path schemaFile) {
        this.schemaValidator = new SchemaValidator(schemaFile);
        this.semanticValidator = new SemanticInvariantValidator();
    }

    public ValidationReport validate(PortloomDocument document) {
        List<ValidationIssue> issues = new ArrayList<>();
        issues.addAll(schemaValidator.validate(document.rawTree()));
        issues.addAll(semanticValidator.validate(document));
        return new ValidationReport(issues);
    }
}
