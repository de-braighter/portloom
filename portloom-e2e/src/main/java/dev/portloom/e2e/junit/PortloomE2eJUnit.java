package dev.portloom.e2e.junit;

import dev.portloom.e2e.engine.PortloomE2eConfig;
import dev.portloom.e2e.engine.PortloomE2eEngine;
import org.junit.jupiter.api.DynamicTest;

import java.util.stream.Stream;

/**
 * Thin JUnit 5 {@code @TestFactory} adapter turning every synthesized and scenario case
 * from {@link PortloomE2eEngine} into a native JUnit {@link DynamicTest}.
 */
public final class PortloomE2eJUnit {

    private PortloomE2eJUnit() {}

    public static Stream<DynamicTest> dynamicTests(PortloomE2eConfig config) {
        PortloomE2eEngine engine = new PortloomE2eEngine(config);
        return engine.buildSuite().stream()
                .map(testCase -> DynamicTest.dynamicTest(testCase.displayName(), testCase.executable()::run));
    }
}
