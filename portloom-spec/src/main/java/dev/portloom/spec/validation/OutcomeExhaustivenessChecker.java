package dev.portloom.spec.validation;

import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Cross-boundary exhaustiveness verifier ensuring a Java {@code Decider.Outcome} enum
 * matches the exact set of {@code on:} branch keys declared in {@code x-portloom}.
 */
public final class OutcomeExhaustivenessChecker {

    private OutcomeExhaustivenessChecker() {}

    public static void verify(String sliceName, String transitionName, Class<?> outcomeType, Set<String> declaredOutcomes) {
        if (!outcomeType.isEnum()) {
            throw new IllegalStateException(
                    "Decision hook outcome type for " + sliceName + "." + transitionName
                            + " must be an enum, got: " + outcomeType.getName());
        }
        Set<String> enumValues = Arrays.stream(outcomeType.getEnumConstants())
                .map(c -> ((Enum<?>) c).name())
                .collect(Collectors.toCollection(LinkedHashSet::new));

        Set<String> missingInYaml = new LinkedHashSet<>(enumValues);
        missingInYaml.removeAll(declaredOutcomes);

        Set<String> extraInYaml = new LinkedHashSet<>(declaredOutcomes);
        extraInYaml.removeAll(enumValues);

        if (!missingInYaml.isEmpty() || !extraInYaml.isEmpty()) {
            throw new IllegalStateException(
                    "Outcome exhaustiveness violation for " + sliceName + "." + transitionName
                            + ": enum=" + enumValues + ", yamlOn=" + declaredOutcomes
                            + ", missingInYaml=" + missingInYaml
                            + ", extraInYaml=" + extraInYaml);
        }
    }
}
