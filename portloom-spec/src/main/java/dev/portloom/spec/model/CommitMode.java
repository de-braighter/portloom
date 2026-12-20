package dev.portloom.spec.model;

/**
 * Commit mode executed after a flow or FSM transition.
 */
public enum CommitMode {
    NONE,
    INSERT,
    UPDATE,
    UPSERT,
    DELETE;

    public static CommitMode fromSpec(String raw, CommitMode defaultMode) {
        if (raw == null || raw.isBlank()) {
            return defaultMode;
        }
        return switch (raw) {
            case "none" -> NONE;
            case "insert" -> INSERT;
            case "update" -> UPDATE;
            case "upsert" -> UPSERT;
            case "delete" -> DELETE;
            default -> throw new IllegalArgumentException("Unknown commit mode: " + raw);
        };
    }
}
