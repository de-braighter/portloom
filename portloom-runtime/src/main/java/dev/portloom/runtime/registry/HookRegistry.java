package dev.portloom.runtime.registry;

import dev.portloom.core.port.BiDirectionalConverter;
import dev.portloom.core.port.CurrentActorOutPort;
import dev.portloom.core.port.Guard;
import dev.portloom.spec.model.FlowDefinitionSpec;
import dev.portloom.spec.model.FlowOutcomeSpec;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.model.SliceSpec;
import dev.portloom.spec.validation.OutcomeExhaustivenessChecker;

import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Registry binding logical {@code kebab-case} {@code HookId}s to framework-free Java hook instances.
 * Compiles {@link MethodHandle}s for deciders and mutators at startup and verifies {@code Outcome}
 * enum exhaustiveness against YAML {@code on:} branches across all flows (stateful and stateless).
 */
public final class HookRegistry {

    private final Map<String, Guard<?>> guards = new LinkedHashMap<>();
    private final Map<String, Object> deciders = new LinkedHashMap<>();
    private final Map<String, MethodHandle> deciderHandles = new LinkedHashMap<>();
    private final Map<String, Object> mutators = new LinkedHashMap<>();
    private final Map<String, MethodHandle> mutatorHandles = new LinkedHashMap<>();
    private final Map<String, BiDirectionalConverter<?, ?>> converters = new LinkedHashMap<>();
    private CurrentActorOutPort<?> currentActorPort;

    public HookRegistry registerGuard(String hookId, Guard<?> guard) {
        guards.put(hookId, guard);
        return this;
    }

    public HookRegistry registerGuardIfAbsent(String hookId, Guard<?> guard) {
        guards.putIfAbsent(hookId, guard);
        return this;
    }

    public HookRegistry registerDecider(String hookId, Object decider) {
        deciders.put(hookId, decider);
        deciderHandles.remove(hookId);
        return this;
    }

    public HookRegistry registerDeciderIfAbsent(String hookId, Object decider) {
        deciders.putIfAbsent(hookId, decider);
        return this;
    }

    public HookRegistry registerMutator(String hookId, Object mutator) {
        mutators.put(hookId, mutator);
        mutatorHandles.remove(hookId);
        return this;
    }

    public HookRegistry registerMutatorIfAbsent(String hookId, Object mutator) {
        mutators.putIfAbsent(hookId, mutator);
        return this;
    }

    public HookRegistry registerConverter(String hookId, BiDirectionalConverter<?, ?> converter) {
        converters.put(hookId, converter);
        return this;
    }

    public HookRegistry registerConverterIfAbsent(String hookId, BiDirectionalConverter<?, ?> converter) {
        converters.putIfAbsent(hookId, converter);
        return this;
    }

    public HookRegistry registerActorPort(CurrentActorOutPort<?> actorPort) {
        this.currentActorPort = actorPort;
        return this;
    }

    public boolean hasGuard(String hookId) {
        return guards.containsKey(hookId);
    }

    public boolean hasDecider(String hookId) {
        return deciders.containsKey(hookId);
    }

    public boolean hasMutator(String hookId) {
        return mutators.containsKey(hookId);
    }

    public boolean hasConverter(String hookId) {
        return converters.containsKey(hookId);
    }

    @SuppressWarnings("unchecked")
    public Guard<Object> guard(String hookId) {
        Guard<?> guard = guards.get(hookId);
        if (guard == null) {
            throw new IllegalStateException("Guard hook '" + hookId + "' is not registered");
        }
        return (Guard<Object>) guard;
    }

    public MethodHandle deciderHandle(String hookId) {
        MethodHandle handle = deciderHandles.get(hookId);
        if (handle == null) {
            Object target = deciders.get(hookId);
            if (target == null) {
                throw new IllegalStateException("Decider hook '" + hookId + "' is not registered");
            }
            handle = compileSingleMethodHandle(target, "decide", hookId);
            deciderHandles.put(hookId, handle);
        }
        return handle;
    }

    public MethodHandle mutatorHandle(String hookId) {
        MethodHandle handle = mutatorHandles.get(hookId);
        if (handle == null) {
            Object target = mutators.get(hookId);
            if (target == null) {
                throw new IllegalStateException("Mutator hook '" + hookId + "' is not registered");
            }
            handle = compileSingleMethodHandle(target, "mutate", hookId);
            mutatorHandles.put(hookId, handle);
        }
        return handle;
    }

    public Map<String, BiDirectionalConverter<?, ?>> converters() {
        return Collections.unmodifiableMap(converters);
    }

    public Object currentActor() {
        return currentActorPort == null ? null : currentActorPort.currentActor();
    }

    public void validateAgainst(PortloomDocument document) {
        for (SliceSpec slice : document.extension().slices().values()) {
            slice.model().map().forEach((field, rule) -> {
                if (rule.converterHook() != null && !converters.containsKey(rule.converterHook())) {
                    throw new IllegalStateException("Missing converter hook '" + rule.converterHook()
                            + "' for slice '" + slice.name() + "' field '" + field + "'");
                }
            });
            for (FlowDefinitionSpec flow : slice.flows().values()) {
                for (String guardId : flow.guards()) {
                    if (!guards.containsKey(guardId)) {
                        throw new IllegalStateException("Missing guard hook '" + guardId
                                + "' for flow " + slice.name() + "." + flow.name());
                    }
                }
                if (flow.outcome() != null && flow.outcome().mutator() != null) {
                    mutatorHandle(flow.outcome().mutator());
                }
                if (flow.isDecisionFlow()) {
                    Object decider = deciders.get(flow.decide());
                    if (decider == null) {
                        throw new IllegalStateException("Missing decider hook '" + flow.decide()
                                + "' for flow " + slice.name() + "." + flow.name());
                    }
                    Method decideMethod = findMethod(decider.getClass(), "decide", flow.decide());
                    OutcomeExhaustivenessChecker.verify(
                            slice.name(), flow.name(), decideMethod.getReturnType(), flow.on().keySet());
                    deciderHandles.put(flow.decide(), compileMethodHandle(decider, decideMethod));
                    for (FlowOutcomeSpec branch : flow.on().values()) {
                        if (branch.mutator() != null) {
                            mutatorHandle(branch.mutator());
                        }
                    }
                }
            }
        }
    }

    private static MethodHandle compileSingleMethodHandle(Object target, String preferredName, String hookId) {
        Method method = findMethod(target.getClass(), preferredName, hookId);
        return compileMethodHandle(target, method);
    }

    private static MethodHandle compileMethodHandle(Object target, Method method) {
        try {
            method.setAccessible(true);
            return MethodHandles.lookup().unreflect(method).bindTo(target);
        } catch (IllegalAccessException ex) {
            throw new IllegalStateException("Failed to bind MethodHandle for " + target.getClass().getName()
                    + "." + method.getName(), ex);
        }
    }

    private static Method findMethod(Class<?> targetClass, String preferredName, String hookId) {
        return Arrays.stream(targetClass.getMethods())
                .filter(m -> m.getName().equals(preferredName) && m.getDeclaringClass() != Object.class
                        && !m.isBridge() && !m.isSynthetic())
                .findFirst()
                .orElseThrow(() -> new IllegalStateException(
                        "Hook '" + hookId + "' class " + targetClass.getName()
                                + " does not declare public method '" + preferredName + "'"));
    }
}
