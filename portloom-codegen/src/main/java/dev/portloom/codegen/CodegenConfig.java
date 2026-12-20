package dev.portloom.codegen;

import java.nio.file.Path;
import java.util.Objects;

/**
 * Target configuration controlling Java 21 code generation paths and base package.
 */
public record CodegenConfig(
        String basePackage,
        Path sourceDirectory,
        Path outputDirectory) {

    public CodegenConfig {
        Objects.requireNonNull(basePackage, "basePackage must not be null");
        if (basePackage.isBlank()) {
            throw new IllegalArgumentException("basePackage must not be blank");
        }
        Objects.requireNonNull(outputDirectory, "outputDirectory must not be null");
    }

    public String typesPackage() {
        return basePackage + ".types";
    }

    public String dtoPackage() {
        return basePackage + ".dto";
    }

    public String modelPackage() {
        return basePackage + ".model";
    }

    public String hooksPackage() {
        return basePackage + ".hooks";
    }
}
