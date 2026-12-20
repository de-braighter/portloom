package dev.portloom.maven;

import dev.portloom.codegen.CodegenConfig;
import dev.portloom.codegen.CodegenResult;
import dev.portloom.codegen.JavaCodeGenerator;
import dev.portloom.spec.export.MermaidStateDiagramGenerator;
import dev.portloom.spec.export.OpenApiSanitizer;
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
import org.apache.maven.project.MavenProject;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * Validates {@code x-portloom} v1.0, generates immutable Java 21 records and typed hook interfaces
 * (honoring "Code wins over Generator"), and optionally exports sanitized OpenAPI JSON and Mermaid FSM diagrams.
 */
@Mojo(name = "generate", defaultPhase = LifecyclePhase.GENERATE_SOURCES, threadSafe = true)
public final class GenerateMojo extends AbstractMojo {

    @Parameter(defaultValue = "${project}", readonly = true, required = true)
    private MavenProject project;

    @Parameter(property = "portloom.specFile", required = true)
    private File specFile;

    @Parameter(property = "portloom.basePackage", required = true)
    private String basePackage;

    @Parameter(property = "portloom.sourceDirectory", defaultValue = "${project.basedir}/src/main/java")
    private File sourceDirectory;

    @Parameter(
            property = "portloom.outputDirectory",
            defaultValue = "${project.build.directory}/generated-sources/portloom")
    private File outputDirectory;

    @Parameter(property = "portloom.publicOpenApiOutput")
    private File publicOpenApiOutput;

    @Parameter(property = "portloom.stateDiagramsOutput")
    private File stateDiagramsOutput;

    @Override
    public void execute() throws MojoExecutionException, MojoFailureException {
        try {
            PortloomDocument document = new PortloomSpecParser().parseFile(specFile.toPath());
            ValidationReport report = new PortloomSpecValidator().validate(document);
            if (!report.isValid()) {
                throw new MojoFailureException("Portloom specification validation failed:"
                        + System.lineSeparator() + report.format());
            }

            CodegenConfig config = new CodegenConfig(
                    basePackage,
                    sourceDirectory == null ? null : sourceDirectory.toPath(),
                    outputDirectory.toPath());
            CodegenResult result = new JavaCodeGenerator().generate(document, config);
            project.addCompileSourceRoot(outputDirectory.getAbsolutePath());

            getLog().info("Portloom generated " + result.generatedFiles().size()
                    + " source file(s), skipped " + result.skippedHandwritten().size()
                    + " handwritten override(s).");
            for (String skipped : result.skippedHandwritten()) {
                getLog().info("Code wins over generator — skipped: " + skipped);
            }

            writeOptionalExports(document);
        } catch (SpecParseException ex) {
            throw new MojoExecutionException("Failed to parse Portloom specification: " + ex.getMessage(), ex);
        } catch (IOException ex) {
            throw new MojoExecutionException("Failed to write Portloom export artifact: " + ex.getMessage(), ex);
        }
    }

    private void writeOptionalExports(PortloomDocument document) throws IOException {
        if (publicOpenApiOutput != null) {
            Path target = publicOpenApiOutput.toPath();
            Files.createDirectories(target.getParent());
            Files.writeString(target, OpenApiSanitizer.toPrettyJson(document), StandardCharsets.UTF_8);
        }
        if (stateDiagramsOutput != null) {
            Path target = stateDiagramsOutput.toPath();
            Files.createDirectories(target.getParent());
            Files.writeString(target, MermaidStateDiagramGenerator.generateAll(document), StandardCharsets.UTF_8);
        }
    }
}
