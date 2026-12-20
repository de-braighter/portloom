"""OpenAPI 3.1 + x-portloom v1.0 parser, ISO-8601 duration utilities, and sanitizer."""

from __future__ import annotations

import copy
import json
import re
from dataclasses import dataclass, field
from datetime import timedelta
from enum import Enum
from pathlib import Path
from typing import Any

import yaml

EXTENSION_KEY = "x-portloom"


class _Yaml12Loader(yaml.SafeLoader):
    """SafeLoader disabling YAML 1.1 yes/no/on/off implicit booleans (keeps OpenAPI 'on:' as string)."""


# Keep only true/false (case-insensitive) as booleans, matching YAML 1.2 Core Schema and Go yaml.v3.
for _ch, _resolvers in list(_Yaml12Loader.yaml_implicit_resolvers.items()):
    _Yaml12Loader.yaml_implicit_resolvers[_ch] = [
        (tag, regexp) for tag, regexp in _resolvers if tag != "tag:yaml.org,2002:bool"
    ]
_Yaml12Loader.add_implicit_resolver(
    "tag:yaml.org,2002:bool",
    re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$"),
    list("tTfF"),
)


def _safe_load_yaml(data: bytes | str) -> Any:
    return yaml.load(data, Loader=_Yaml12Loader)

_ISO_DURATION_RE = re.compile(
    r"^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?"
    r"(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$"
)


def parse_iso_duration(raw: str) -> timedelta:
    """Parse an ISO-8601 duration like 'PT1.2S', 'PT24H', 'PT48H', or 'P2D'."""
    trimmed = raw.strip()
    if not trimmed or trimmed in ("P", "PT"):
        raise ValueError(f"invalid ISO-8601 duration {raw!r}")
    match = _ISO_DURATION_RE.match(trimmed)
    if not match:
        raise ValueError(f"invalid ISO-8601 duration {raw!r}")
    years, months, weeks, days, hours, minutes, seconds = match.groups()
    total_seconds = 0.0
    if years:
        total_seconds += int(years) * 365 * 24 * 3600
    if months:
        total_seconds += int(months) * 30 * 24 * 3600
    if weeks:
        total_seconds += int(weeks) * 7 * 24 * 3600
    if days:
        total_seconds += int(days) * 24 * 3600
    if hours:
        total_seconds += int(hours) * 3600
    if minutes:
        total_seconds += int(minutes) * 60
    if seconds:
        total_seconds += float(seconds)
    return timedelta(seconds=total_seconds)


def format_iso_duration(delta: timedelta) -> str:
    """Format a timedelta into canonical ISO-8601 notation (e.g. 'PT24H')."""
    total_us = int(round(delta.total_seconds() * 1_000_000))
    if total_us == 0:
        return "PT0S"
    sign = ""
    if total_us < 0:
        sign = "-"
        total_us = -total_us
    hours, rem = divmod(total_us, 3600 * 1_000_000)
    mins, rem = divmod(rem, 60 * 1_000_000)
    secs, us = divmod(rem, 1_000_000)
    parts = ["PT", sign]
    if hours:
        parts.append(f"{hours}H")
    if mins:
        parts.append(f"{mins}M")
    if secs or us:
        if us == 0:
            parts.append(f"{secs}S")
        else:
            frac = f"{us:06d}".rstrip("0")
            parts.append(f"{secs}.{frac}S")
    return "".join(parts)


def extract_schema_name(ref: str) -> str:
    """Strip any JSON pointer or upstream prefix from a schema reference."""
    if ref.startswith("#/components/schemas/"):
        return ref[len("#/components/schemas/") :]
    if ref.startswith("#/x-portloom/types/"):
        return ref[len("#/x-portloom/types/") :]
    if ":" in ref and not ref.startswith("#/"):
        return ref.split(":", 1)[1]
    return ref


@dataclass(slots=True)
class FilterRule:
    field: str = ""
    op: str = ""
    predicate_hook: str = ""


@dataclass(slots=True)
class PortableSchema:
    ref: str = ""
    type: str = ""
    nullable: bool = False
    format: str = ""
    description: str = ""
    enum: list[str] = field(default_factory=list)
    minimum: float | None = None
    maximum: float | None = None
    min_length: int | None = None
    max_length: int | None = None
    min_items: int | None = None
    max_items: int | None = None
    unique_items: bool = False
    pattern: str = ""
    items: PortableSchema | None = None
    required: list[str] = field(default_factory=list)
    additional_properties: bool | PortableSchema | None = None
    properties: dict[str, PortableSchema] = field(default_factory=dict)
    property_order: list[str] = field(default_factory=list)
    from_path: str = ""
    converter_hook: str = ""
    filter: FilterRule | None = None

    def has_required(self, prop: str) -> bool:
        return prop in self.required

    def effective_type(self) -> str:
        if self.type:
            return self.type
        if self.properties:
            return "object"
        return ""


@dataclass(slots=True)
class ContextSlot:
    name: str
    schema: PortableSchema | None = None
    source: str = ""
    provider_hook: str = ""
    required: bool = True


@dataclass(slots=True)
class RetryPolicy:
    max_attempts: int = 3
    backoff: str = "exponential-jitter"
    initial_delay: timedelta = field(default_factory=lambda: timedelta(milliseconds=200))


@dataclass(slots=True)
class ResiliencePolicy:
    timeout: timedelta = field(default_factory=lambda: timedelta(seconds=2))
    retry: RetryPolicy | None = None


@dataclass(slots=True)
class Upstream:
    name: str
    spec: str = ""
    auth_profile: str = ""
    resilience: ResiliencePolicy | None = None


@dataclass(slots=True)
class Channel:
    name: str
    kind: str = ""
    envelope: str = "cloudevents-1.0"
    guaranteed: str = "outbox"


@dataclass(slots=True)
class FieldMapping:
    target: str
    from_path: str = ""
    fields: list[str] = field(default_factory=list)
    ignore: bool = False
    default_value: Any = None
    converter_hook: str = ""


@dataclass(slots=True)
class Projection:
    from_schema: str = ""
    include: list[str] = field(default_factory=list)
    exclude: list[str] = field(default_factory=list)
    add_fields: dict[str, PortableSchema] = field(default_factory=dict)
    add_order: list[str] = field(default_factory=list)
    traits: list[str] = field(default_factory=list)
    map: dict[str, FieldMapping] = field(default_factory=dict)

    def is_upstream_schema_ref(self) -> bool:
        return ":" in self.from_schema and not self.from_schema.startswith("#/")

    def upstream_name(self) -> str:
        return self.from_schema.split(":", 1)[0] if self.is_upstream_schema_ref() else ""

    def upstream_schema_name(self) -> str:
        return self.from_schema.split(":", 1)[1] if self.is_upstream_schema_ref() else self.from_schema


@dataclass(slots=True)
class RelationalColumnRule:
    column: str = ""
    references: str = ""
    length: int | None = None
    precision: int | None = None
    scale: int | None = None
    nullable: bool | None = None
    unique: bool | None = None
    converter_hook: str = ""


@dataclass(slots=True)
class RelationalChildTable:
    field_name: str
    table: str
    foreign_key: str
    order_by: str = ""


@dataclass(slots=True)
class RelationalBinding:
    table: str
    primary_key: str = "id"
    optimistic_lock_enabled: bool = True
    optimistic_lock_column: str = "version"
    columns: dict[str, RelationalColumnRule] = field(default_factory=dict)
    children: dict[str, RelationalChildTable] = field(default_factory=dict)
    child_order: list[str] = field(default_factory=list)


@dataclass(slots=True)
class DocumentBinding:
    collection: str
    document_id: str = "id"
    partition_key: str = ""
    optimistic_lock: bool = True
    schema_version: int = 1
    upcasters: dict[int, str] = field(default_factory=dict)
    ttl_field: str = ""
    projection: Projection = field(default_factory=Projection)


@dataclass(slots=True)
class HttpOp:
    name: str
    operation_id: str = ""
    method: str = ""
    path: str = ""
    idempotency_key_from: str = ""
    request: Projection = field(default_factory=Projection)
    response: Projection = field(default_factory=Projection)


@dataclass(slots=True)
class HttpBinding:
    upstream: str
    cache_ttl: timedelta | None = None
    error_hook: str = ""
    ops: dict[str, HttpOp] = field(default_factory=dict)
    op_order: list[str] = field(default_factory=list)


@dataclass(slots=True)
class SliceState:
    field: str
    initial: str
    terminal: list[str] = field(default_factory=list)

    def is_terminal(self, state: str) -> bool:
        return state in self.terminal


@dataclass(frozen=True, slots=True)
class FlowRef:
    slice: str
    flow: str = ""

    def __str__(self) -> str:
        return f"{self.slice}.{self.flow}" if self.flow else self.slice

    @classmethod
    def parse(cls, raw: str) -> FlowRef:
        if "." not in raw or raw.startswith(".") or raw.endswith("."):
            return cls(slice=raw)
        s, f = raw.split(".", 1)
        return cls(slice=s, flow=f)


class CommitMode(str, Enum):
    NONE = "none"
    INSERT = "insert"
    UPDATE = "update"
    UPSERT = "upsert"
    DELETE = "delete"


@dataclass(slots=True)
class EmitStep:
    channel: str
    event_type: str
    ordering_key_from: str = "id"
    projection: Projection = field(default_factory=Projection)
    projector_hook: str = ""


@dataclass(slots=True)
class FlowOutcome:
    to_state: str = ""
    mutator: str = ""
    commit: CommitMode = CommitMode.NONE
    emit: list[EmitStep] = field(default_factory=list)


@dataclass(slots=True)
class FlowWhen:
    state_in: list[str] = field(default_factory=list)
    guards: list[str] = field(default_factory=list)
    blocked_reason: str = ""


@dataclass(slots=True)
class LoadStep:
    slot: str
    call: FlowRef
    input_from: str = ""
    required: bool = True


@dataclass(slots=True)
class FlowDefinition:
    name: str
    input: Projection = field(default_factory=Projection)
    when: FlowWhen = field(default_factory=FlowWhen)
    load: dict[str, LoadStep] = field(default_factory=dict)
    load_order: list[str] = field(default_factory=list)
    decide: str = ""
    on: dict[str, FlowOutcome] = field(default_factory=dict)
    on_order: list[str] = field(default_factory=list)
    outcome: FlowOutcome | None = None
    out_override_hook: str = ""

    def is_decision_flow(self) -> bool:
        return bool(self.decide)

    def has_state_in(self) -> bool:
        return bool(self.when.state_in)

    def effective_outcome(self) -> FlowOutcome:
        return self.outcome if self.outcome is not None else FlowOutcome(commit=CommitMode.NONE)

    def is_creation_flow(self, state: SliceState | None) -> bool:
        eff = self.effective_outcome()
        if not self.has_state_in() and eff.commit == CommitMode.INSERT:
            return True
        return (
            state is not None
            and not self.has_state_in()
            and eff.to_state == state.initial
            and eff.commit != CommitMode.NONE
        )

    def contains_state(self, state: str) -> bool:
        return state in self.when.state_in


@dataclass(slots=True)
class TriggerTarget:
    flow: FlowRef = field(default_factory=lambda: FlowRef(""))
    key_from: str = ""
    projection: Projection = field(default_factory=Projection)


@dataclass(slots=True)
class MessageTrigger:
    id: str
    channel: str
    event_type: str
    idempotent_by: str = "eventId"
    resilience: ResiliencePolicy | None = None
    dead_letter_channel: str = ""
    target: TriggerTarget = field(default_factory=TriggerTarget)


@dataclass(slots=True)
class TimerRepeat:
    every: timedelta
    max_occurrences: int | None = None


@dataclass(slots=True)
class TimerTrigger:
    id: str
    in_states: list[str] = field(default_factory=list)
    after: timedelta | None = None
    at_field: str = ""
    repeat: TimerRepeat | None = None
    target: TriggerTarget = field(default_factory=TriggerTarget)


@dataclass(slots=True)
class Triggers:
    messages: list[MessageTrigger] = field(default_factory=list)
    timers: list[TimerTrigger] = field(default_factory=list)


@dataclass(slots=True)
class Slice:
    name: str
    key: str = "id"
    templates: list[str] = field(default_factory=list)
    model: Projection = field(default_factory=Projection)
    relational: RelationalBinding | None = None
    document: DocumentBinding | None = None
    http: HttpBinding | None = None
    state: SliceState | None = None
    flows: dict[str, FlowDefinition] = field(default_factory=dict)
    flow_order: list[str] = field(default_factory=list)


@dataclass(slots=True)
class Extension:
    version: str = ""
    context: dict[str, ContextSlot] = field(default_factory=dict)
    types: dict[str, PortableSchema] = field(default_factory=dict)
    type_order: list[str] = field(default_factory=list)
    templates: dict[str, FlowDefinition] = field(default_factory=dict)
    upstreams: dict[str, Upstream] = field(default_factory=dict)
    channels: dict[str, Channel] = field(default_factory=dict)
    slices: dict[str, Slice] = field(default_factory=dict)
    slice_order: list[str] = field(default_factory=list)
    triggers: Triggers = field(default_factory=Triggers)


@dataclass(slots=True)
class DefaultSort:
    field: str
    direction: str = "ASC"


@dataclass(slots=True)
class OperationBinding:
    flow: FlowRef
    key_param: str = "id"
    max_page_size: int = 100
    default_sort: DefaultSort | None = None
    include_allowed_flows: bool = False


@dataclass(slots=True)
class PathOperation:
    path: str
    method: str
    operation_id: str
    binding: OperationBinding
    required_scopes: list[str] = field(default_factory=list)
    has_security: bool = False
    request_schema_ref: str = ""
    request_required: bool = False
    response_schema_ref: str = ""
    success_status: int = 200
    path_param_schemas: dict[str, PortableSchema] = field(default_factory=dict)
    raw_operation: dict[str, Any] = field(default_factory=dict)
    search_filter_schemas: dict[str, PortableSchema] = field(default_factory=dict)


@dataclass(slots=True)
class UpstreamOperation:
    operation_id: str
    method: str
    path: str


@dataclass(slots=True)
class UpstreamDocument:
    operations_by_id: dict[str, UpstreamOperation] = field(default_factory=dict)
    component_schemas: dict[str, PortableSchema] = field(default_factory=dict)


@dataclass(slots=True)
class Document:
    openapi: str = ""
    title: str = ""
    version: str = ""
    extension: Extension = field(default_factory=Extension)
    component_schemas: dict[str, PortableSchema] = field(default_factory=dict)
    component_order: list[str] = field(default_factory=list)
    path_operations: list[PathOperation] = field(default_factory=list)
    upstream_documents: dict[str, UpstreamDocument] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict)

    def resolve_schema_ref(self, ref: str) -> PortableSchema | None:
        if not ref:
            return None
        if ref.startswith("#/components/schemas/"):
            return self.component_schemas.get(ref[len("#/components/schemas/") :])
        if ref.startswith("#/x-portloom/types/"):
            return self.extension.types.get(ref[len("#/x-portloom/types/") :])
        if ":" in ref and not ref.startswith("#/"):
            up_name, schema_name = ref.split(":", 1)
            up = self.upstream_documents.get(up_name)
            return up.component_schemas.get(schema_name) if up is not None else None
        return self.component_schemas.get(ref) or self.extension.types.get(ref)


def parse_file(path: str | Path) -> Document:
    """Parse an OpenAPI 3.1 + x-portloom v1.0 YAML file and resolve relative upstream specs."""
    file_path = Path(path)
    return parse_bytes(file_path.read_bytes(), file_path.parent)


def parse_bytes(data: bytes | str, base_dir: Path | str | None = None) -> Document:
    """Parse OpenAPI 3.1 + x-portloom v1.0 YAML content."""
    raw = _safe_load_yaml(data)
    if not isinstance(raw, dict):
        raise ValueError("root OpenAPI document must be a mapping")

    info = raw.get("info") if isinstance(raw.get("info"), dict) else {}
    doc = Document(
        openapi=str(raw.get("openapi") or ""),
        title=str(info.get("title") or ""),
        version=str(info.get("version") or ""),
        raw=raw,
    )

    components = raw.get("components")
    if isinstance(components, dict) and isinstance(components.get("schemas"), dict):
        for name, schema_raw in components["schemas"].items():
            parsed = _parse_schema(schema_raw)
            if parsed is not None:
                doc.component_schemas[str(name)] = parsed
                doc.component_order.append(str(name))

    ext_raw = raw.get(EXTENSION_KEY)
    if not isinstance(ext_raw, dict):
        raise ValueError(f"missing required {EXTENSION_KEY!r} root extension")
    doc.extension = _parse_extension(ext_raw)

    base = Path(base_dir) if base_dir is not None else None
    for name, up in doc.extension.upstreams.items():
        if not up.spec:
            continue
        up_path = Path(up.spec)
        if not up_path.is_absolute() and base is not None:
            up_path = base / up.spec
        doc.upstream_documents[name] = _parse_upstream_file(up_path)

    global_security = raw.get("security")
    paths = raw.get("paths")
    if isinstance(paths, dict):
        for path_pattern, path_item in paths.items():
            if not isinstance(path_item, dict):
                continue
            shared_params = _parse_path_params(path_item.get("parameters"))
            for method_key, op_raw in path_item.items():
                method_lower = str(method_key).lower()
                if method_lower not in {"get", "post", "put", "patch", "delete"}:
                    continue
                if not isinstance(op_raw, dict):
                    continue
                op_ext = op_raw.get(EXTENSION_KEY)
                if not isinstance(op_ext, dict):
                    continue
                doc.path_operations.append(
                    _parse_path_operation(
                        str(path_pattern),
                        method_lower.upper(),
                        op_raw,
                        op_ext,
                        shared_params,
                        global_security,
                        doc,
                    )
                )

    return doc


def sanitize_document(doc: Document | None) -> dict[str, Any]:
    """Recursively strip all 'x-portloom' keys from the OpenAPI document."""
    if doc is None or not isinstance(doc.raw, dict):
        return {}
    stripped = _strip_ext(doc.raw)
    return stripped if isinstance(stripped, dict) else {}


def sanitized_json(doc: Document | None) -> bytes:
    """Encode sanitized OpenAPI 3.1 contract as pretty-printed UTF-8 JSON bytes."""
    return json.dumps(sanitize_document(doc), indent=2, ensure_ascii=False).encode("utf-8")


def _strip_ext(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _strip_ext(v) for k, v in value.items() if k != EXTENSION_KEY}
    if isinstance(value, list):
        return [_strip_ext(item) for item in value]
    return copy.deepcopy(value)


def _parse_extension(raw: dict[str, Any]) -> Extension:
    ext = Extension(version=str(raw.get("version") or ""))

    ctx_raw = raw.get("context")
    if isinstance(ctx_raw, dict):
        for name, slot_raw in ctx_raw.items():
            if not isinstance(slot_raw, dict):
                continue
            ext.context[str(name)] = ContextSlot(
                name=str(name),
                schema=_parse_schema(slot_raw.get("schema")),
                source=str(slot_raw.get("source") or ""),
                provider_hook=str(slot_raw.get("providerHook") or ""),
                required=bool(slot_raw["required"]) if "required" in slot_raw else True,
            )

    types_raw = raw.get("types")
    if isinstance(types_raw, dict):
        for name, schema_raw in types_raw.items():
            parsed = _parse_schema(schema_raw)
            if parsed is not None:
                ext.types[str(name)] = parsed
                ext.type_order.append(str(name))

    tpl_raw = raw.get("templates")
    if isinstance(tpl_raw, dict):
        for name, flow_raw in tpl_raw.items():
            if isinstance(flow_raw, dict):
                ext.templates[str(name)] = _parse_flow(str(name), flow_raw)

    up_raw = raw.get("upstreams")
    if isinstance(up_raw, dict):
        for name, item in up_raw.items():
            if not isinstance(item, dict):
                continue
            ext.upstreams[str(name)] = Upstream(
                name=str(name),
                spec=str(item.get("spec") or ""),
                auth_profile=str(item.get("authProfile") or ""),
                resilience=_parse_resilience(item.get("resilience")),
            )

    ch_raw = raw.get("channels")
    if isinstance(ch_raw, dict):
        for name, item in ch_raw.items():
            if not isinstance(item, dict):
                continue
            ext.channels[str(name)] = Channel(
                name=str(name),
                kind=str(item.get("kind") or ""),
                envelope=str(item.get("envelope") or "cloudevents-1.0"),
                guaranteed=str(item.get("guaranteed") or "outbox"),
            )

    slices_raw = raw.get("slices")
    if isinstance(slices_raw, dict):
        for name, sl_raw in slices_raw.items():
            if isinstance(sl_raw, dict):
                ext.slices[str(name)] = _parse_slice(str(name), sl_raw)
                ext.slice_order.append(str(name))

    trg_raw = raw.get("triggers")
    if isinstance(trg_raw, dict):
        ext.triggers = _parse_triggers(trg_raw)

    return ext


def _parse_slice(name: str, raw: dict[str, Any]) -> Slice:
    sl = Slice(
        name=name,
        key=str(raw.get("key") or "id"),
        templates=[str(t) for t in (raw.get("templates") or [])],
        model=_parse_projection(raw.get("model")),
    )

    binding = raw.get("binding")
    if isinstance(binding, dict):
        if isinstance(binding.get("relational"), dict):
            sl.relational = _parse_relational_binding(binding["relational"])
        elif isinstance(binding.get("document"), dict):
            sl.document = _parse_document_binding(binding["document"])
        elif isinstance(binding.get("http"), dict):
            sl.http = _parse_http_binding(binding["http"])

    state_raw = raw.get("state")
    if isinstance(state_raw, dict):
        sl.state = SliceState(
            field=str(state_raw.get("field") or ""),
            initial=str(state_raw.get("initial") or ""),
            terminal=[str(t) for t in (state_raw.get("terminal") or [])],
        )

    flows_raw = raw.get("flows")
    if isinstance(flows_raw, dict):
        for fname, f_raw in flows_raw.items():
            if isinstance(f_raw, dict):
                sl.flows[str(fname)] = _parse_flow(str(fname), f_raw)
                sl.flow_order.append(str(fname))

    return sl


def _parse_projection(raw: Any) -> Projection:
    if not isinstance(raw, dict):
        return Projection()
    proj = Projection(
        from_schema=str(raw.get("fromSchema") or ""),
        include=[str(x) for x in (raw.get("include") or [])],
        exclude=[str(x) for x in (raw.get("exclude") or [])],
        traits=[str(x) for x in (raw.get("traits") or [])],
    )
    add_raw = raw.get("addFields")
    if isinstance(add_raw, dict):
        for fname, fschema in add_raw.items():
            parsed = _parse_schema(fschema)
            if parsed is not None:
                proj.add_fields[str(fname)] = parsed
                proj.add_order.append(str(fname))

    map_raw = raw.get("map")
    if isinstance(map_raw, dict):
        for target, m_raw in map_raw.items():
            if not isinstance(m_raw, dict):
                continue
            proj.map[str(target)] = FieldMapping(
                target=str(target),
                from_path=str(m_raw.get("from") or ""),
                fields=[str(f) for f in (m_raw.get("fields") or [])],
                ignore=bool(m_raw.get("ignore", False)),
                default_value=m_raw.get("defaultValue"),
                converter_hook=str(m_raw.get("converterHook") or ""),
            )
    return proj


def _parse_relational_binding(raw: dict[str, Any]) -> RelationalBinding:
    lock_enabled = True
    lock_col = "version"
    lock_val = raw.get("optimisticLock")
    if isinstance(lock_val, bool):
        lock_enabled = lock_val
        lock_col = "version" if lock_val else ""
    elif isinstance(lock_val, str) and lock_val.strip():
        lock_enabled = True
        lock_col = lock_val.strip()

    rb = RelationalBinding(
        table=str(raw.get("table") or ""),
        primary_key=str(raw.get("primaryKey") or "id"),
        optimistic_lock_enabled=lock_enabled,
        optimistic_lock_column=lock_col,
    )
    cols_raw = raw.get("columns")
    if isinstance(cols_raw, dict):
        for key, c_raw in cols_raw.items():
            if not isinstance(c_raw, dict):
                continue
            rb.columns[str(key)] = RelationalColumnRule(
                column=str(c_raw.get("column") or ""),
                references=str(c_raw.get("references") or ""),
                length=_opt_int(c_raw.get("length")),
                precision=_opt_int(c_raw.get("precision")),
                scale=_opt_int(c_raw.get("scale")),
                nullable=c_raw.get("nullable") if isinstance(c_raw.get("nullable"), bool) else None,
                unique=c_raw.get("unique") if isinstance(c_raw.get("unique"), bool) else None,
                converter_hook=str(c_raw.get("converterHook") or ""),
            )

    children_raw = raw.get("children")
    if isinstance(children_raw, dict):
        for key, ch_raw in children_raw.items():
            if not isinstance(ch_raw, dict):
                continue
            rb.children[str(key)] = RelationalChildTable(
                field_name=str(key),
                table=str(ch_raw.get("table") or ""),
                foreign_key=str(ch_raw.get("foreignKey") or ""),
                order_by=str(ch_raw.get("orderBy") or ""),
            )
            rb.child_order.append(str(key))
    return rb


def _parse_document_binding(raw: dict[str, Any]) -> DocumentBinding:
    upcasters: dict[int, str] = {}
    up_raw = raw.get("upcasters")
    if isinstance(up_raw, dict):
        for k, v in up_raw.items():
            try:
                upcasters[int(k)] = str(v)
            except (TypeError, ValueError):
                pass
    return DocumentBinding(
        collection=str(raw.get("collection") or ""),
        document_id=str(raw.get("documentId") or "id"),
        partition_key=str(raw.get("partitionKey") or ""),
        optimistic_lock=bool(raw["optimisticLock"]) if "optimisticLock" in raw else True,
        schema_version=int(raw.get("schemaVersion") or 1),
        upcasters=upcasters,
        ttl_field=str(raw.get("ttlField") or ""),
        projection=_parse_projection(raw.get("projection")),
    )


def _parse_http_binding(raw: dict[str, Any]) -> HttpBinding:
    ttl_raw = raw.get("cacheTtl")
    hb = HttpBinding(
        upstream=str(raw.get("upstream") or ""),
        cache_ttl=parse_iso_duration(str(ttl_raw)) if ttl_raw else None,
        error_hook=str(raw.get("errorHook") or ""),
    )
    ops_raw = raw.get("ops")
    if isinstance(ops_raw, dict):
        for name, op_raw in ops_raw.items():
            if not isinstance(op_raw, dict):
                continue
            hb.ops[str(name)] = HttpOp(
                name=str(name),
                operation_id=str(op_raw.get("operationId") or ""),
                method=str(op_raw.get("method") or "").upper(),
                path=str(op_raw.get("path") or ""),
                idempotency_key_from=str(op_raw.get("idempotencyKeyFrom") or ""),
                request=_parse_projection(op_raw.get("request")),
                response=_parse_projection(op_raw.get("response")),
            )
            hb.op_order.append(str(name))
    return hb


def _parse_flow(name: str, raw: dict[str, Any]) -> FlowDefinition:
    flow = FlowDefinition(
        name=name,
        input=_parse_projection(raw.get("input")),
        decide=str(raw.get("decide") or ""),
        out_override_hook=str(raw.get("outOverrideHook") or ""),
    )
    when_raw = raw.get("when")
    if isinstance(when_raw, dict):
        flow.when = FlowWhen(
            state_in=[str(s) for s in (when_raw.get("stateIn") or [])],
            guards=[str(g) for g in (when_raw.get("guards") or [])],
            blocked_reason=str(when_raw.get("blockedReason") or ""),
        )
    load_raw = raw.get("load")
    if isinstance(load_raw, dict):
        for slot, step_raw in load_raw.items():
            if not isinstance(step_raw, dict):
                continue
            flow.load[str(slot)] = LoadStep(
                slot=str(slot),
                call=FlowRef.parse(str(step_raw.get("call") or "")),
                input_from=str(step_raw.get("inputFrom") or ""),
                required=bool(step_raw["required"]) if "required" in step_raw else True,
            )
            flow.load_order.append(str(slot))
    on_raw = raw.get("on")
    if isinstance(on_raw, dict):
        for key, oc_raw in on_raw.items():
            if isinstance(oc_raw, dict):
                flow.on[str(key)] = _parse_outcome(oc_raw)
                flow.on_order.append(str(key))
    out_raw = raw.get("outcome")
    if isinstance(out_raw, dict):
        flow.outcome = _parse_outcome(out_raw)
    return flow


def _parse_outcome(raw: dict[str, Any]) -> FlowOutcome:
    commit_raw = str(raw.get("commit") or CommitMode.NONE.value)
    commit = CommitMode(commit_raw)
    emits: list[EmitStep] = []
    for item in raw.get("emit") or []:
        if not isinstance(item, dict):
            continue
        emits.append(
            EmitStep(
                channel=str(item.get("channel") or ""),
                event_type=str(item.get("eventType") or ""),
                ordering_key_from=str(item.get("orderingKeyFrom") or "id"),
                projection=_parse_projection(item.get("projection")),
                projector_hook=str(item.get("projectorHook") or ""),
            )
        )
    return FlowOutcome(
        to_state=str(raw.get("toState") or ""),
        mutator=str(raw.get("mutator") or ""),
        commit=commit,
        emit=emits,
    )


def _parse_triggers(raw: dict[str, Any]) -> Triggers:
    triggers = Triggers()
    for item in raw.get("messages") or []:
        if not isinstance(item, dict):
            continue
        triggers.messages.append(
            MessageTrigger(
                id=str(item.get("id") or ""),
                channel=str(item.get("channel") or ""),
                event_type=str(item.get("eventType") or ""),
                idempotent_by=str(item.get("idempotentBy") or "eventId"),
                resilience=_parse_resilience(item.get("resilience")),
                dead_letter_channel=str(item.get("deadLetterChannel") or ""),
                target=_parse_trigger_target(item.get("target")),
            )
        )
    for item in raw.get("timers") or []:
        if not isinstance(item, dict):
            continue
        repeat = None
        rep_raw = item.get("repeat")
        if isinstance(rep_raw, dict):
            repeat = TimerRepeat(
                every=parse_iso_duration(str(rep_raw.get("every") or "")),
                max_occurrences=_opt_int(rep_raw.get("maxOccurrences")),
            )
        after_raw = item.get("after")
        triggers.timers.append(
            TimerTrigger(
                id=str(item.get("id") or ""),
                in_states=[str(s) for s in (item.get("inStates") or [])],
                after=parse_iso_duration(str(after_raw)) if after_raw else None,
                at_field=str(item.get("atField") or ""),
                repeat=repeat,
                target=_parse_trigger_target(item.get("target")),
            )
        )
    return triggers


def _parse_trigger_target(raw: Any) -> TriggerTarget:
    if not isinstance(raw, dict):
        return TriggerTarget()
    return TriggerTarget(
        flow=FlowRef.parse(str(raw.get("flow") or "")),
        key_from=str(raw.get("keyFrom") or ""),
        projection=_parse_projection(raw.get("projection")),
    )


def _parse_resilience(raw: Any) -> ResiliencePolicy | None:
    if not isinstance(raw, dict):
        return None
    timeout_raw = raw.get("timeout")
    timeout = parse_iso_duration(str(timeout_raw)) if timeout_raw else timedelta(seconds=2)
    retry = None
    retry_raw = raw.get("retry")
    if isinstance(retry_raw, dict):
        init_raw = retry_raw.get("initialDelay")
        retry = RetryPolicy(
            max_attempts=int(retry_raw["maxAttempts"]) if "maxAttempts" in retry_raw else 3,
            backoff=str(retry_raw.get("backoff") or "exponential-jitter"),
            initial_delay=parse_iso_duration(str(init_raw)) if init_raw else timedelta(milliseconds=200),
        )
    return ResiliencePolicy(timeout=timeout, retry=retry)


def _parse_schema(raw: Any) -> PortableSchema | None:
    if not isinstance(raw, dict):
        return None
    schema_type = ""
    nullable = False
    t_val = raw.get("type")
    if isinstance(t_val, str):
        schema_type = t_val
        if t_val == "null":
            nullable = True
    elif isinstance(t_val, list):
        for elem in t_val:
            if elem == "null":
                nullable = True
            elif not schema_type and isinstance(elem, str):
                schema_type = elem

    ap_raw = raw.get("additionalProperties")
    ap: bool | PortableSchema | None = None
    if isinstance(ap_raw, bool):
        ap = ap_raw
    elif isinstance(ap_raw, dict):
        ap = _parse_schema(ap_raw)

    s = PortableSchema(
        ref=str(raw.get("$ref") or ""),
        type=schema_type,
        nullable=nullable,
        format=str(raw.get("format") or ""),
        description=str(raw.get("description") or ""),
        enum=[str(e) for e in (raw.get("enum") or [])],
        minimum=_opt_float(raw.get("minimum")),
        maximum=_opt_float(raw.get("maximum")),
        min_length=_opt_int(raw.get("minLength")),
        max_length=_opt_int(raw.get("maxLength")),
        min_items=_opt_int(raw.get("minItems")),
        max_items=_opt_int(raw.get("maxItems")),
        unique_items=bool(raw.get("uniqueItems", False)),
        pattern=str(raw.get("pattern") or ""),
        items=_parse_schema(raw.get("items")),
        required=[str(r) for r in (raw.get("required") or [])],
        additional_properties=ap,
    )

    props_raw = raw.get("properties")
    if isinstance(props_raw, dict):
        for pname, pval in props_raw.items():
            parsed = _parse_schema(pval)
            if parsed is not None:
                s.properties[str(pname)] = parsed
                s.property_order.append(str(pname))

    p_ext = raw.get(EXTENSION_KEY)
    if isinstance(p_ext, dict):
        s.from_path = str(p_ext.get("from") or "")
        s.converter_hook = str(p_ext.get("converterHook") or "")
        f_raw = p_ext.get("filter")
        if isinstance(f_raw, dict):
            s.filter = FilterRule(
                field=str(f_raw.get("field") or ""),
                op=str(f_raw.get("op") or ""),
                predicate_hook=str(f_raw.get("predicateHook") or ""),
            )
    return s


def _parse_upstream_file(path: Path) -> UpstreamDocument:
    raw = _safe_load_yaml(path.read_bytes())
    if not isinstance(raw, dict):
        raise ValueError(f"empty or invalid upstream yaml: {path}")
    up = UpstreamDocument()
    paths = raw.get("paths")
    if isinstance(paths, dict):
        for p, item in paths.items():
            if not isinstance(item, dict):
                continue
            for method_key, op_raw in item.items():
                if not isinstance(op_raw, dict):
                    continue
                op_id = str(op_raw.get("operationId") or "")
                if op_id:
                    up.operations_by_id[op_id] = UpstreamOperation(
                        operation_id=op_id,
                        method=str(method_key).upper(),
                        path=str(p),
                    )
    comps = raw.get("components")
    if isinstance(comps, dict) and isinstance(comps.get("schemas"), dict):
        for name, schema_raw in comps["schemas"].items():
            parsed = _parse_schema(schema_raw)
            if parsed is not None:
                up.component_schemas[str(name)] = parsed
    return up


def _parse_path_operation(
    path_pattern: str,
    method: str,
    op_raw: dict[str, Any],
    op_ext: dict[str, Any],
    shared_params: dict[str, PortableSchema],
    global_security: Any,
    doc: Document,
) -> PathOperation:
    default_sort = None
    ds_raw = op_ext.get("defaultSort")
    if isinstance(ds_raw, dict) and ds_raw.get("field"):
        default_sort = DefaultSort(
            field=str(ds_raw["field"]),
            direction=str(ds_raw.get("direction") or "ASC").upper(),
        )

    param_schemas = dict(shared_params)
    param_schemas.update(_parse_path_params(op_raw.get("parameters")))

    has_security = False
    required_scopes: list[str] = []
    sec_raw = op_raw["security"] if "security" in op_raw else global_security
    if isinstance(sec_raw, list) and sec_raw:
        has_security = True
        for req in sec_raw:
            if not isinstance(req, dict):
                continue
            for scopes in req.values():
                if isinstance(scopes, list):
                    required_scopes.extend(str(s) for s in scopes)

    req_schema_ref = ""
    req_required = False
    rb_raw = op_raw.get("requestBody")
    if isinstance(rb_raw, dict):
        req_required = bool(rb_raw.get("required", False))
        schema_ref = _extract_json_schema_ref(rb_raw)
        req_schema_ref = schema_ref

    success_status = 200
    resp_schema_ref = ""
    responses = op_raw.get("responses")
    if isinstance(responses, dict):
        codes: list[int] = []
        for k in responses:
            try:
                c = int(k)
            except (TypeError, ValueError):
                continue
            if 200 <= c < 300:
                codes.append(c)
        if codes:
            codes.sort()
            success_status = codes[0]
            resp_obj = responses.get(str(success_status)) or responses.get(success_status)
            if isinstance(resp_obj, dict):
                resp_schema_ref = _extract_json_schema_ref(resp_obj)

    search_filter_schemas: dict[str, PortableSchema] = {}
    if req_schema_ref:
        req_schema = doc.resolve_schema_ref(req_schema_ref)
        if req_schema is not None:
            search_filter_schemas = dict(req_schema.properties)

    return PathOperation(
        path=path_pattern,
        method=method,
        operation_id=str(op_raw.get("operationId") or ""),
        binding=OperationBinding(
            flow=FlowRef.parse(str(op_ext.get("flow") or "")),
            key_param=str(op_ext.get("keyParam") or "id"),
            max_page_size=int(op_ext["maxPageSize"]) if "maxPageSize" in op_ext else 100,
            default_sort=default_sort,
            include_allowed_flows=bool(op_ext.get("includeAllowedFlows", False)),
        ),
        required_scopes=required_scopes,
        has_security=has_security,
        request_schema_ref=req_schema_ref,
        request_required=req_required,
        response_schema_ref=resp_schema_ref,
        success_status=success_status,
        path_param_schemas=param_schemas,
        raw_operation=op_raw,
        search_filter_schemas=search_filter_schemas,
    )


def _extract_json_schema_ref(container: dict[str, Any]) -> str:
    content = container.get("content")
    if not isinstance(content, dict):
        return ""
    app_json = content.get("application/json")
    if not isinstance(app_json, dict):
        return ""
    schema = app_json.get("schema")
    if not isinstance(schema, dict):
        return ""
    return str(schema.get("$ref") or "")


def _parse_path_params(raw_params: Any) -> dict[str, PortableSchema]:
    out: dict[str, PortableSchema] = {}
    if not isinstance(raw_params, list):
        return out
    for p in raw_params:
        if not isinstance(p, dict) or p.get("in") != "path":
            continue
        name = str(p.get("name") or "")
        if not name:
            continue
        schema = _parse_schema(p.get("schema"))
        if schema is not None:
            out[name] = schema
    return out


def _opt_int(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _opt_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None
