package dev.portloom.e2e.engine;

/**
 * Executable Black-Box E2E verification case synthesized from {@code openapi.yaml + x-portloom}
 * and {@code e2e.portloom.yaml}.
 */
public record E2eCase(
        String category,
        String name,
        ThrowingRunnable executable) {

    @FunctionalInterface
    public interface ThrowingRunnable {
        void run() throws Exception;
    }

    public String displayName() {
        return "[" + category + "] " + name;
    }
}
