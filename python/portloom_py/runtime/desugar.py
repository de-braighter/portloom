"""Macro desugaring expanding crud.* presets, custom templates, and HTTP ops into flows."""

from __future__ import annotations

import copy

from .. import spec

ALL_CRUD_VERBS = ("create", "read", "update", "delete", "search", "upsert")


def expand_slice_flows(
    sl: spec.Slice,
    custom_templates: dict[str, spec.FlowDefinition] | None = None,
) -> dict[str, spec.FlowDefinition]:
    """Expand crud.* / custom.* presets and binding.http.ops into canonical FlowDefinitions."""
    out: dict[str, spec.FlowDefinition] = {}
    templates = custom_templates or {}

    for tpl in sl.templates:
        if tpl == "crud.all":
            for verb in ALL_CRUD_VERBS:
                out[verb] = _build_crud_flow(sl, verb)
        elif tpl.startswith("crud."):
            verb = tpl[len("crud.") :]
            out[verb] = _build_crud_flow(sl, verb)
        elif tpl in templates:
            copied = copy.deepcopy(templates[tpl])
            copied.name = tpl
            out[tpl] = copied

    if sl.http is not None:
        for op_name in sl.http.op_order:
            op = sl.http.ops[op_name]
            if op.name not in out:
                out[op.name] = spec.FlowDefinition(
                    name=op.name,
                    input=op.request,
                    outcome=spec.FlowOutcome(commit=spec.CommitMode.NONE),
                )

    for name, flow in sl.flows.items():
        out[name] = flow
    return out


def _build_crud_flow(sl: spec.Slice, verb: str) -> spec.FlowDefinition:
    commit = {
        "create": spec.CommitMode.INSERT,
        "update": spec.CommitMode.UPDATE,
        "upsert": spec.CommitMode.UPSERT,
        "delete": spec.CommitMode.DELETE,
    }.get(verb, spec.CommitMode.NONE)
    initial_state = sl.state.initial if (verb == "create" and sl.state is not None) else ""
    return spec.FlowDefinition(
        name=verb,
        outcome=spec.FlowOutcome(to_state=initial_state, commit=commit),
    )
