"""Hook registry storing typed pure Python guards, deciders, mutators, and converters."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

from .. import spec, validator
from .desugar import expand_slice_flows

GuardFn = Callable[[dict[str, Any]], None]
DeciderFn = Callable[[dict[str, Any], dict[str, dict[str, Any] | None]], str]
MutatorFn = Callable[[dict[str, Any]], dict[str, Any]]
ConverterFn = Callable[[dict[str, Any]], dict[str, Any]]


@dataclass(slots=True)
class ConverterHooks:
    """Bidirectional converter functions between wire DTO fields and domain value object."""

    to_right: ConverterFn
    to_left: ConverterFn


class HookRegistry:
    """Registry of pure domain hooks validated against the x-portloom specification."""

    def __init__(self) -> None:
        self._guards: dict[str, GuardFn] = {}
        self._deciders: dict[str, DeciderFn] = {}
        self._decider_outcomes: dict[str, list[str]] = {}
        self._mutators: dict[str, MutatorFn] = {}
        self._converters: dict[str, ConverterHooks] = {}

    def register_guard(self, hook_id: str, fn: GuardFn) -> None:
        self._guards[hook_id] = fn

    def register_decider(self, hook_id: str, outcomes: list[str], fn: DeciderFn) -> None:
        self._deciders[hook_id] = fn
        self._decider_outcomes[hook_id] = list(outcomes)

    def register_mutator(self, hook_id: str, fn: MutatorFn) -> None:
        self._mutators[hook_id] = fn

    def register_converter(self, hook_id: str, converter: ConverterHooks) -> None:
        self._converters[hook_id] = converter

    def guard(self, hook_id: str) -> GuardFn | None:
        return self._guards.get(hook_id)

    def decider(self, hook_id: str) -> DeciderFn | None:
        return self._deciders.get(hook_id)

    def mutator(self, hook_id: str) -> MutatorFn | None:
        return self._mutators.get(hook_id)

    def converter(self, hook_id: str) -> ConverterHooks | None:
        return self._converters.get(hook_id)

    def validate_against(self, doc: spec.Document) -> None:
        """Ensure every declared hook is registered and decider outcomes match YAML branches."""
        missing: list[str] = []
        for sl_name in doc.extension.slice_order:
            sl = doc.extension.slices[sl_name]
            for fm in sl.model.map.values():
                if fm.converter_hook and fm.converter_hook not in self._converters:
                    missing.append(f"converter:{fm.converter_hook}")
            for flow in expand_slice_flows(sl, doc.extension.templates).values():
                for g_id in flow.when.guards:
                    if g_id not in self._guards:
                        missing.append(f"guard:{g_id}")
                if flow.decide:
                    if flow.decide not in self._deciders:
                        missing.append(f"decider:{flow.decide}")
                    elif flow.decide in self._decider_outcomes:
                        validator.check_outcome_exhaustiveness(
                            sl.name,
                            flow.name,
                            self._decider_outcomes[flow.decide],
                            flow.on,
                        )
                if flow.outcome is not None and flow.outcome.mutator:
                    if flow.outcome.mutator not in self._mutators:
                        missing.append(f"mutator:{flow.outcome.mutator}")
                for branch in flow.on.values():
                    if branch.mutator and branch.mutator not in self._mutators:
                        missing.append(f"mutator:{branch.mutator}")
        if missing:
            raise ValueError(f"missing registered Portloom hook(s): {sorted(set(missing))}")
