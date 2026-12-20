package dev.portloom.codegen;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * Writes generated Java source files while enforcing "Code wins over Generator":
 * if a handwritten file already exists at the same package/class path under {@code sourceDirectory},
 * generation is skipped for that type.
 */
public final class SourceWriter {

    private final CodegenConfig config;
    private final List<Path> generatedFiles = new ArrayList<>();
    private final List<String> skippedHandwritten = new ArrayList<>();

    public SourceWriter(CodegenConfig config) {
        this.config = config;
    }

    public boolean writeIfNotHandwritten(String packageName, String className, String source) {
        String relPackage = packageName.replace('.', '/');
        String fileName = className + ".java";
        if (config.sourceDirectory() != null) {
            Path handwritten = config.sourceDirectory().resolve(relPackage).resolve(fileName);
            if (Files.exists(handwritten)) {
                skippedHandwritten.add(packageName + "." + className);
                return false;
            }
        }
        Path target = config.outputDirectory().resolve(relPackage).resolve(fileName);
        try {
            Files.createDirectories(target.getParent());
            Files.writeString(target, source, StandardCharsets.UTF_8);
            generatedFiles.add(target);
            return true;
        } catch (IOException ex) {
            throw new IllegalStateException("Failed to write generated source: " + target, ex);
        }
    }

    public CodegenResult result() {
        return new CodegenResult(generatedFiles, skippedHandwritten);
    }
}
