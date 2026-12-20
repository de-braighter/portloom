"""Semantic validator enforcing all 7 x-portloom v1.0 invariants."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Any

from . import spec


@dataclass(slots=True)
class Issue:
    code: str
    pointer: str
    message: str


@dataclass(slots=True)
class Report:
    issues: list[Issue] = field(default_factory=list)

    def valid(self) -> bool:
        return not self.issues

    def add(self, code: str, pointer: str, message: str) -> None:
        self.issues.append(Issue(code=code, pointer=pointer, message=message))

    def format(self) -> str:
        return "\n".join(f"[{i.code}] {i.pointer}: {i.message}" for i in self.issues)


def validate_document(doc: spec.Document | None) -> Report:
    """Validate all 7 semantic invariants of x-portloom v1.0."""
    report = Report()
    if doc is None:
        report.add("DOC_NIL", "#", "document is None")
        return report
    if doc.extension.version != "1.0":
        report.add(
            "UNSUPPORTED_VERSION",
            "#/x-portloom/version",
            f"expected version '1.0', got {doc.extension.version!r}",
        )
    if not doc.extension.slices:
        report.add("EMPTY_SLICES", "#/x-portloom/slices", "at least one slice must be declared")

    _check_referential_integrity(doc, report)
    _check_fsm_reachability_and_dead_ends(doc, report)
    _check_timer_consistency(doc, report)
    _check_outcome_branch_presence(doc, report)
    _check_http_retry_idempotency(doc, report)
    _check_public_contract_leak_guard(doc, report)
    _check_hook_signature_coherence(doc, report)
    return report


def check_outcome_exhaustiveness(
    slice_name: str,
    flow_name: str,
    code_outcomes: list[str],
    yaml_on: dict[str, spec.FlowOutcome],
) -> None:
    code_set = set(code_outcomes)
    yaml_set = set(yaml_on.keys())
    missing = sorted(code_set - yaml_set)
    extra = sorted(yaml_set - code_set)
    if missing or extra:
        raise ValueError(
            f"outcome exhaustiveness violation for {slice_name}.{flow_name}: "
            f"missingInYaml={missing}, extraInYaml={extra}"
        )


def resolve_projection_fields(
    doc: spec.Document,
    proj: spec.Projection,
) -> tuple[dict[str, spec.PortableSchema], list[str]]:
    fields: dict[str, spec.PortableSchema] = {}
    order: list[str] = []
    if proj.from_schema:
        base = doc.resolve_schema_ref(proj.from_schema)
        if base is not None:
            include = set(proj.include)
            exclude = set(proj.exclude)
            keys = base.property_order or sorted(base.properties.keys())
            for name in keys:
                if include and name not in include:
                    continue
                if name in exclude:
                    continue
                fields[name] = base.properties[name]
                order.append(name)
    add_keys = proj.add_order or sorted(proj.add_fields.keys())
    for name in add_keys:
        if name not in fields:
            order.append(name)
        fields[name] = proj.add_fields[name]
    return fields, order


def available_flows(sl: spec.Slice) -> set[str]:
    flows = set(sl.flows.keys())
    for tpl in sl.templates:
        if tpl == "crud.all":
            flows.update({"create", "read", "update", "delete", "search", "upsert"})
        elif tpl.startswith("crud."):
            flows.add(tpl[len("crud.") :])
        elif tpl.startswith("custom."):
            flows.add(tpl)
    if sl.http is not None:
        flows.update(sl.http.ops.keys())
    return flows


def _check_referential_integrity(doc: spec.Document, report: Report) -> None:
    ext = doc.extension
    for slice_name in ext.slice_order:
        sl = ext.slices[slice_name]
        base = f"#/x-portloom/slices/{sl.name}"
        _check_projection(doc, sl.model, f"{base}/model", report)

        if sl.http is not None:
            if sl.http.upstream not in ext.upstreams:
                report.add(
                    "INV1_UNKNOWN_UPSTREAM",
                    f"{base}/binding/http/upstream",
                    f"HTTP binding references unknown upstream '{sl.http.upstream}'",
                )
            else:
                up_doc = doc.upstream_documents.get(sl.http.upstream)
                for op_name in sl.http.op_order:
                    op = sl.http.ops[op_name]
                    op_ptr = f"{base}/binding/http/ops/{op_name}"
                    if up_doc is not None and op.operation_id:
                        if op.operation_id not in up_doc.operations_by_id:
                            report.add(
                                "INV1_UNKNOWN_UPSTREAM_OPERATION",
                                f"{op_ptr}/operationId",
                                f"Upstream '{sl.http.upstream}' does not define operationId '{op.operation_id}'",
                            )
                    _check_projection(doc, op.request, f"{op_ptr}/request", report)
                    _check_projection(doc, op.response, f"{op_ptr}/response", report)

        if sl.document is not None:
            _check_projection(doc, sl.document.projection, f"{base}/binding/document/projection", report)

        for fname in sl.flow_order:
            flow = sl.flows[fname]
            f_base = f"{base}/flows/{fname}"
            _check_projection(doc, flow.input, f"{f_base}/input", report)
            for slot in flow.load_order:
                step = flow.load[slot]
                _check_flow_ref_exists(ext, step.call, f"{f_base}/load/{slot}/call", report)
            if flow.outcome is not None:
                _check_emits(doc, flow.outcome.emit, f"{f_base}/outcome/emit", report)
            for branch_key in flow.on_order:
                if branch_key in flow.on:
                    _check_emits(doc, flow.on[branch_key].emit, f"{f_base}/on/{branch_key}/emit", report)

    for msg in ext.triggers.messages:
        base = f"#/x-portloom/triggers/messages/{msg.id}"
        if msg.channel not in ext.channels:
            report.add("INV1_UNKNOWN_CHANNEL", f"{base}/channel", f"unknown channel '{msg.channel}'")
        if msg.dead_letter_channel and msg.dead_letter_channel not in ext.channels:
            report.add(
                "INV1_UNKNOWN_CHANNEL",
                f"{base}/deadLetterChannel",
                f"unknown deadLetterChannel '{msg.dead_letter_channel}'",
            )
        _check_flow_ref_exists(ext, msg.target.flow, f"{base}/target/flow", report)
        _check_projection(doc, msg.target.projection, f"{base}/target/projection", report)

    for tim in ext.triggers.timers:
        base = f"#/x-portloom/triggers/timers/{tim.id}"
        _check_flow_ref_exists(ext, tim.target.flow, f"{base}/target/flow", report)
        _check_projection(doc, tim.target.projection, f"{base}/target/projection", report)

    for path_op in doc.path_operations:
        base = f"#/paths/{path_op.path}/{path_op.method.lower()}/x-portloom"
        _check_flow_ref_exists(ext, path_op.binding.flow, f"{base}/flow", report)


def _check_projection(doc: spec.Document, proj: spec.Projection, pointer: str, report: Report) -> None:
    if proj.from_schema:
        if proj.is_upstream_schema_ref():
            up_name = proj.upstream_name()
            if up_name not in doc.extension.upstreams:
                report.add("INV1_UNKNOWN_UPSTREAM", f"{pointer}/fromSchema", f"unknown upstream '{up_name}'")
            elif up_name in doc.upstream_documents:
                up_doc = doc.upstream_documents[up_name]
                if proj.upstream_schema_name() not in up_doc.component_schemas:
                    report.add(
                        "INV1_UNKNOWN_SCHEMA",
                        f"{pointer}/fromSchema",
                        f"upstream '{up_name}' does not define schema '{proj.upstream_schema_name()}'",
                    )
        elif doc.resolve_schema_ref(proj.from_schema) is None:
            report.add("INV1_UNKNOWN_SCHEMA", f"{pointer}/fromSchema", f"unknown schema '{proj.from_schema}'")
    for name, schema in proj.add_fields.items():
        _check_schema_refs(doc, schema, f"{pointer}/addFields/{name}", report)


def _check_schema_refs(doc: spec.Document, schema: spec.PortableSchema | None, pointer: str, report: Report) -> None:
    if schema is None:
        return
    if schema.ref and doc.resolve_schema_ref(schema.ref) is None:
        report.add("INV1_UNKNOWN_SCHEMA", f"{pointer}/$ref", f"unknown schema reference '{schema.ref}'")
    if schema.items is not None:
        _check_schema_refs(doc, schema.items, f"{pointer}/items", report)
    for name, prop in schema.properties.items():
        _check_schema_refs(doc, prop, f"{pointer}/properties/{name}", report)


def _check_flow_ref_exists(ext: spec.Extension, ref: spec.FlowRef, pointer: str, report: Report) -> None:
    if not ref.slice:
        return
    sl = ext.slices.get(ref.slice)
    if sl is None:
        report.add("INV1_UNKNOWN_SLICE", pointer, f"FlowRef '{ref}' references unknown slice '{ref.slice}'")
        return
    if ref.flow not in available_flows(sl):
        report.add("INV1_UNKNOWN_FLOW", pointer, f"slice '{sl.name}' does not define flow '{ref.flow}'")


def _check_emits(doc: spec.Document, emits: list[spec.EmitStep], pointer: str, report: Report) -> None:
    for idx, emit in enumerate(emits):
        ptr = f"{pointer}[{idx}]"
        if emit.channel not in doc.extension.channels:
            report.add("INV1_UNKNOWN_CHANNEL", f"{ptr}/channel", f"unknown channel '{emit.channel}'")
        _check_projection(doc, emit.projection, f"{ptr}/projection", report)


def _check_fsm_reachability_and_dead_ends(doc: spec.Document, report: Report) -> None:
    for slice_name in doc.extension.slice_order:
        sl = doc.extension.slices[slice_name]
        if sl.state is None:
            continue
        base = f"#/x-portloom/slices/{sl.name}/state"
        all_states: set[str] = {sl.state.initial, *sl.state.terminal}
        adjacency: dict[str, list[str]] = {}
        has_outgoing: set[str] = set()

        for flow in sl.flows.values():
            targets = _collect_targets(flow)
            for st in flow.when.state_in:
                all_states.add(st)
                has_outgoing.add(st)
                adjacency.setdefault(st, []).extend(targets)
            all_states.update(targets)

        for tim in doc.extension.triggers.timers:
            if tim.target.flow.slice != sl.name:
                continue
            for st in tim.in_states:
                all_states.add(st)
                if tim.target.flow.flow in sl.flows:
                    has_outgoing.add(st)

        reachable: set[str] = {sl.state.initial}
        queue: deque[str] = deque([sl.state.initial])
        for flow in sl.flows.values():
            if flow.is_creation_flow(sl.state):
                for target in _collect_targets(flow):
                    if target not in reachable:
                        reachable.add(target)
                        queue.append(target)
        while queue:
            curr = queue.popleft()
            for nxt in adjacency.get(curr, []):
                if nxt not in reachable:
                    reachable.add(nxt)
                    queue.append(nxt)

        for st in sorted(all_states):
            if st not in reachable:
                report.add(
                    "INV2_FSM_UNREACHABLE_STATE",
                    base,
                    f"state '{st}' in slice '{sl.name}' is unreachable from initial state '{sl.state.initial}'",
                )
            if not sl.state.is_terminal(st) and st not in has_outgoing:
                report.add(
                    "INV2_FSM_DEAD_END_STATE",
                    base,
                    f"non-terminal state '{st}' in slice '{sl.name}' has no outgoing flow or timer",
                )


def _collect_targets(flow: spec.FlowDefinition) -> list[str]:
    out: list[str] = []
    if flow.outcome is not None and flow.outcome.to_state:
        out.append(flow.outcome.to_state)
    for branch in flow.on.values():
        if branch.to_state:
            out.append(branch.to_state)
    return out


def _check_timer_consistency(doc: spec.Document, report: Report) -> None:
    for tim in doc.extension.triggers.timers:
        sl = doc.extension.slices.get(tim.target.flow.slice)
        if sl is None:
            continue
        base = f"#/x-portloom/triggers/timers/{tim.id}"
        flow = sl.flows.get(tim.target.flow.flow)
        if flow is not None and sl.state is not None:
            for st in tim.in_states:
                if not flow.contains_state(st):
                    report.add(
                        "INV3_TIMER_INVALID_STATE",
                        f"{base}/inStates",
                        f"timer state '{st}' is not in flow '{tim.target.flow}' allowed when.stateIn {flow.when.state_in}",
                    )
        if tim.at_field:
            fields, _ = resolve_projection_fields(doc, sl.model)
            fs = _resolve_field_path_schema(doc, fields, tim.at_field)
            if fs is None:
                report.add(
                    "INV3_TIMER_UNKNOWN_AT_FIELD",
                    f"{base}/atField",
                    f"timer atField '{tim.at_field}' does not exist on slice '{sl.name}'",
                )
            elif fs.format != "date-time":
                report.add(
                    "INV3_TIMER_INVALID_AT_FIELD_FORMAT",
                    f"{base}/atField",
                    f"timer atField '{tim.at_field}' must have format 'date-time' (found {fs.format!r})",
                )


def _check_outcome_branch_presence(doc: spec.Document, report: Report) -> None:
    for sl in doc.extension.slices.values():
        for flow in sl.flows.values():
            if flow.is_decision_flow() and not flow.on:
                report.add(
                    "INV4_EMPTY_DECIDE_OUTCOMES",
                    f"#/x-portloom/slices/{sl.name}/flows/{flow.name}/on",
                    f"decision flow '{sl.name}.{flow.name}' must declare at least one outcome branch under 'on'",
                )


def _check_http_retry_idempotency(doc: spec.Document, report: Report) -> None:
    for sl in doc.extension.slices.values():
        if sl.http is None:
            continue
        up = doc.extension.upstreams.get(sl.http.upstream)
        if up is None or up.resilience is None or up.resilience.retry is None or up.resilience.retry.max_attempts <= 1:
            continue
        for op in sl.http.ops.values():
            method = _resolve_upstream_method(doc, sl.http.upstream, op)
            if method in {"POST", "PATCH"} and not op.idempotency_key_from.strip():
                report.add(
                    "INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY",
                    f"#/x-portloom/slices/{sl.name}/binding/http/ops/{op.name}",
                    f"HTTP operation uses {method} against retrying upstream '{sl.http.upstream}' without 'idempotencyKeyFrom'",
                )


def _check_public_contract_leak_guard(doc: spec.Document, report: Report) -> None:
    comp = doc.raw.get("components")
    if isinstance(comp, dict) and isinstance(comp.get("schemas"), dict):
        _scan_for_portloom_ref(comp["schemas"], "#/components/schemas", report)
    if isinstance(doc.raw.get("paths"), dict):
        _scan_for_portloom_ref(doc.raw["paths"], "#/paths", report)


def _scan_for_portloom_ref(value: Any, pointer: str, report: Report) -> None:
    if isinstance(value, dict):
        for k, v in value.items():
            if k == "$ref" and isinstance(v, str) and v.startswith("#/x-portloom/"):
                report.add(
                    "INV6_PUBLIC_SCHEMA_LEAK",
                    f"{pointer}/$ref",
                    f"public OpenAPI contract must not reference internal extension schema '{v}'",
                )
            else:
                _scan_for_portloom_ref(v, f"{pointer}/{k}", report)
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            _scan_for_portloom_ref(item, f"{pointer}[{idx}]", report)


def _check_hook_signature_coherence(doc: spec.Document, report: Report) -> None:
    for name, slot in doc.extension.context.items():
        if slot.schema is None or (slot.schema.ref and doc.resolve_schema_ref(slot.schema.ref) is None):
            report.add(
                "INV7_UNRESOLVED_CONTEXT_SCHEMA",
                f"#/x-portloom/context/{name}/schema",
                f"context slot '{name}' schema cannot be resolved",
            )
    for sl in doc.extension.slices.values():
        fields, _ = resolve_projection_fields(doc, sl.model)
        for flow in sl.flows.values():
            base_ptr = f"#/x-portloom/slices/{sl.name}/flows/{flow.name}/load"
            for step in flow.load.values():
                ptr = f"{base_ptr}/{step.slot}"
                if step.input_from and step.input_from != sl.name:
                    prefix = f"{sl.name}."
                    rel_path = step.input_from[len(prefix) :] if step.input_from.startswith(prefix) else step.input_from
                    if _resolve_field_path_schema(doc, fields, rel_path) is None:
                        report.add(
                            "INV7_UNRESOLVED_LOAD_INPUT_PATH",
                            f"{ptr}/inputFrom",
                            f"load step inputFrom '{step.input_from}' cannot be resolved on slice '{sl.name}'",
                        )
                target = doc.extension.slices.get(step.call.slice)
                if target is not None and target.model.from_schema:
                    if doc.resolve_schema_ref(target.model.from_schema) is None:
                        report.add(
                            "INV7_UNRESOLVED_CALL_RESPONSE",
                            f"{ptr}/call",
                            f"target slice '{target.name}' model schema cannot be resolved",
                        )


def _resolve_field_path_schema(
    doc: spec.Document,
    root_fields: dict[str, spec.PortableSchema],
    path: str,
) -> spec.PortableSchema | None:
    parts = path.split(".")
    curr = root_fields.get(parts[0])
    for part in parts[1:]:
        if curr is None:
            return None
        if curr.ref:
            curr = doc.resolve_schema_ref(curr.ref)
        if curr is None:
            return None
        if curr.effective_type() == "array" and curr.items is not None:
            curr = curr.items
            if curr.ref:
                curr = doc.resolve_schema_ref(curr.ref)
        if curr is None:
            return None
        curr = curr.properties.get(part)
    if curr is not None and curr.ref:
        return doc.resolve_schema_ref(curr.ref)
    return curr


def _resolve_upstream_method(doc: spec.Document, upstream_name: str, op: spec.HttpOp) -> str:
    if op.method:
        return op.method.upper()
    up_doc = doc.upstream_documents.get(upstream_name)
    if up_doc is not None and op.operation_id in up_doc.operations_by_id:
        return up_doc.operations_by_id[op.operation_id].method.upper()
    return ""
