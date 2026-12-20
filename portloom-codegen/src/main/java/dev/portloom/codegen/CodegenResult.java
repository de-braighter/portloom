package dev.portloom.codegen;

import java.nio.file.Path;
import java.util.List;

/**
 * Summary of generated and skipped (handwritten-override) source files.
 */
public record CodegenResult(
        List<Path> generatedFiles,
        List<String> skippedHandwritten) {

    public CodegenResult {
        generatedFiles = List.copyOf(generatedFiles);
        skippedHandwritten = List.copyOf(skippedHandwritten);
    }
}
