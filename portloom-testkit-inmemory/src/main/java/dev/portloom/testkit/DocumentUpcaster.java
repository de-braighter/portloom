package dev.portloom.testkit;

import java.util.Map;

/**
 * Upgrades a historical document payload from {@code schemaVersion = v} to {@code v + 1} on read.
 */
@FunctionalInterface
public interface DocumentUpcaster {
    Map<String, Object> upcast(Map<String, Object> document);
}
