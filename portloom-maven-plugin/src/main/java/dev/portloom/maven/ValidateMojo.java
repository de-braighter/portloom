package dev.portloom.maven;

import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.parser.PortloomSpecParser;
import dev.portloom.spec.parser.SpecParseException;
import dev.portloom.spec.validation.PortloomSpecValidator;
import dev.portloom.spec.validation.ValidationReport;
import org.apache.maven.plugin.AbstractMojo;
import org.apache.maven.plugin.MojoExecutionException;
import org.apache.maven.plugin.MojoFailureException;
import org.apache.maven.plugins.annotations.LifecyclePhase;
import org.apache.maven.plugins.annotations.Mojo;
import org.apache.maven.plugins.annotations.Parameter;

import java.io.File;

/**
 * Validates an OpenAPI 3.1 specification with {@code x-portloom} v1.0 against the Draft 2020-12
 * JSON Schema and all 7 semantic graph invariants.
 */
@Mojo(name = "validate", defaultPhase = LifecyclePhase.VALIDATE, threadSafe = true)
public final class ValidateMojo extends AbstractMojo {

    @Parameter(property = "portloom.specFile", required = true)
    private File specFile;

    @Parameter(property = "portloom.failOnWarnings", defaultValue = "false")
    private boolean failOnWarnings;

    @Override
    public void execute() throws MojoExecutionException, MojoFailureException {
        try {
            PortloomDocument document = new PortloomSpecParser().parseFile(specFile.toPath());
            ValidationReport report = new PortloomSpecValidator().validate(document);
            if (!report.isValid()) {
                throw new MojoFailureException("Portloom specification validation failed:"
                        + System.lineSeparator() + report.format());
            }
            if (failOnWarnings && report.hasWarnings()) {
                throw new MojoFailureException("Portloom specification validation emitted warnings:"
                        + System.lineSeparator() + report.format());
            }
            getLog().info("Portloom spec valid: " + specFile.getName());
        } catch (SpecParseException ex) {
            throw new MojoExecutionException("Failed to parse Portloom specification: " + ex.getMessage(), ex);
        }
    }
}
