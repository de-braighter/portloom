package dev.portloom.spec.parser;

/**
 * Thrown when an OpenAPI 3.1 / {@code x-portloom} YAML or JSON document cannot be parsed.
 */
public final class SpecParseException extends RuntimeException {

    public SpecParseException(String message) {
        super(message);
    }

    public SpecParseException(String message, Throwable cause) {
        super(message, cause);
    }
}
