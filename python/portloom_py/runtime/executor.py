"""Universal 5-step flow kernel: when -> parallel load -> decide/mutate -> atomic commit + timers + outbox -> response."""

from __future__ import annotations

import copy
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from typing import Any

from .. import core, errors, spec
from .desugar import expand_slice_flows
from .hooks import HookRegistry
from .mapper import map_projection_by_schema, map_wire_to_domain, read_path, server_owned_fields
from .ports import (
    Clock,
    HttpBindingInvoker,
    InboxStore,
    OutboxStore,
    PersistencePort,
    RealClock,
    TimerStore,
    UnitOfWork,
    UnsupportedHttpBindingInvoker,
)


@dataclass(slots=True)
class FlowResult:
    """Result envelope produced by Engine.execute_flow."""

    value: dict[str, Any] | None = None
    search_page: core.SearchResponse | None = None
    version: int = 0
    allowed_flows: list[str] = field(default_factory=list)
    blocked_flows: dict[str, str] = field(default_factory=dict)
    events: list[core.EventEnvelope] = field(default_factory=list)


@dataclass(slots=True)
class _OutcomeResolution:
    aggregate: dict[str, Any]
    target_state: str
    commit: spec.CommitMode
    emits: list[spec.EmitStep]


class Engine:
    """Executes HTTP routes, CRUD presets, HTTP bindings, message triggers, and timers through one kernel."""

    def __init__(
        self,
        doc: spec.Document,
        hooks: HookRegistry | None = None,
        clock: Clock | None = None,
        uow: UnitOfWork | None = None,
        outbox: OutboxStore | None = None,
        inbox: InboxStore | None = None,
        timers: TimerStore | None = None,
        http_invoker: HttpBindingInvoker | None = None,
        persistence: dict[str, PersistencePort] | None = None,
    ) -> None:
        self.document = doc
        self.hooks = hooks if hooks is not None else HookRegistry()
        self.clock = clock if clock is not None else RealClock()
        self.uow = uow
        self.outbox = outbox
        self.inbox = inbox
        self.timers = timers
        self.http_invoker = http_invoker if http_invoker is not None else UnsupportedHttpBindingInvoker()
        self.persistence = dict(persistence or {})
        self.expanded_flows: dict[str, dict[str, spec.FlowDefinition]] = {
            name: expand_slice_flows(sl, doc.extension.templates)
            for name, sl in doc.extension.slices.items()
        }
        self.op_ids_by_flow_key: dict[str, str] = {
            str(op.binding.flow): op.operation_id
            for op in doc.path_operations
            if op.operation_id
        }

    def allowed_http_operation_ids(self, slice_name: str, flow_names: list[str]) -> list[str]:
        return [
            self.op_ids_by_flow_key[f"{slice_name}.{fn}"]
            for fn in flow_names
            if f"{slice_name}.{fn}" in self.op_ids_by_flow_key
        ]

    def blocked_http_operation_ids(self, slice_name: str, blocked: dict[str, str]) -> dict[str, str]:
        return {
            self.op_ids_by_flow_key[f"{slice_name}.{fn}"]: reason
            for fn, reason in blocked.items()
            if f"{slice_name}.{fn}" in self.op_ids_by_flow_key
        }

    def run_tx(self, fn: Any) -> Any:
        if self.uow is None:
            return fn()
        return self.uow.run_in_tx(fn)

    def execute_flow(
        self,
        ref: spec.FlowRef,
        key: str = "",
        input_data: dict[str, Any] | None = None,
        search_req: core.SearchRequest | None = None,
        exec_ctx: core.ExecutionContext | None = None,
    ) -> FlowResult:
        ctx = exec_ctx if exec_ctx is not None else core.ExecutionContext()
        sl = self.document.extension.slices.get(ref.slice)
        if sl is None:
            raise errors.not_found_error("slice", ref.slice)
        flow = self.expanded_flows.get(ref.slice, {}).get(ref.flow)
        if flow is None:
            raise errors.not_found_error("flow", str(ref))

        if sl.http is not None:
            return self._execute_http_binding_flow(sl, flow, key, input_data, search_req, ctx, required=True)

        if not ctx.is_system and ctx.security_enabled and "tenantId" in sl.model.add_fields:
            self._require_verified_tenant(sl, ctx)

        if _is_pure_search_flow(flow):
            port = self._require_persistence(sl.name)
            req = search_req if search_req is not None else core.SearchRequest()
            req = self._apply_tenant_filter(sl, req, ctx)
            return FlowResult(search_page=port.search(req))

        if _is_pure_read_flow(flow):
            port = self._require_persistence(sl.name)
            loaded = port.read_versioned(key)
            if loaded is None:
                raise errors.not_found_error(sl.name, key)
            self._enforce_tenant_access(sl, key, loaded.value, ctx)
            self._run_guards(flow.when.guards, loaded.value)
            allowed, blocked = self._evaluate_flow_availability(sl, loaded.value)
            return FlowResult(
                value=loaded.value,
                version=loaded.version,
                allowed_flows=allowed,
                blocked_flows=blocked,
            )

        if flow.is_creation_flow(sl.state) or (not key and flow.effective_outcome().commit == spec.CommitMode.INSERT):
            return self._execute_creation_flow(sl, flow, input_data, ctx)

        return self._execute_existing_or_stateless_flow(sl, flow, key, input_data, ctx)

    def _execute_http_binding_flow(
        self,
        sl: spec.Slice,
        flow: spec.FlowDefinition,
        key: str,
        input_data: dict[str, Any] | None,
        search_req: core.SearchRequest | None,
        exec_ctx: core.ExecutionContext,
        required: bool,
    ) -> FlowResult:
        assert sl.http is not None
        op = sl.http.ops.get(flow.name)
        if op is None:
            raise ValueError(f"HTTP binding slice '{sl.name}' does not define op '{flow.name}'")

        req_payload: Any = input_data
        if search_req is not None:
            req_payload = search_req
        elif op.request.from_schema and input_data is not None:
            req_payload = map_projection_by_schema(self.document, op.request.from_schema, input_data)

        idemp_key = ""
        if op.idempotency_key_from:
            val = read_path(input_data, op.idempotency_key_from)
            if val is not None:
                idemp_key = str(val)
            elif key:
                idemp_key = key

        raw, found = self.http_invoker.invoke(
            sl.name,
            flow.name,
            sl.http,
            op,
            key,
            req_payload,
            idemp_key,
            exec_ctx,
        )
        if not found:
            if required:
                raise errors.not_found_error(sl.name, key or flow.name)
            return FlowResult()
        if isinstance(raw, core.SearchResponse):
            return FlowResult(search_page=raw)
        if isinstance(raw, dict):
            self._run_guards(flow.when.guards, raw)
            return FlowResult(value=raw)
        return FlowResult(value=None)

    def _execute_creation_flow(
        self,
        sl: spec.Slice,
        flow: spec.FlowDefinition,
        input_data: dict[str, Any] | None,
        exec_ctx: core.ExecutionContext,
    ) -> FlowResult:
        defaults: dict[str, Any] = {sl.key: str(uuid.uuid4())}
        if sl.state is not None:
            defaults[sl.state.field] = flow.effective_outcome().to_state or sl.state.initial
        if "tenantId" in sl.model.add_fields:
            if exec_ctx.security_enabled and not exec_ctx.is_system:
                defaults["tenantId"] = self._require_verified_tenant(sl, exec_ctx)
            else:
                raw_tid = (exec_ctx.actor or {}).get("tenantId")
                tid = raw_tid.strip() if isinstance(raw_tid, str) else ""
                defaults["tenantId"] = tid or "00000000-0000-0000-0000-000000000000"

        aggregate = map_wire_to_domain(sl, self.hooks, input_data, defaults)
        loaded_slots = self._execute_loads_concurrently(sl, aggregate, flow, exec_ctx)
        self._run_guards(flow.when.guards, aggregate)
        resolved = self._resolve_outcome(flow, aggregate, loaded_slots)
        for k, v in defaults.items():
            resolved.aggregate[k] = copy.deepcopy(v)
        if sl.state is not None and resolved.target_state:
            resolved.aggregate[sl.state.field] = resolved.target_state

        def commit_tx() -> FlowResult:
            saved = core.Versioned(value=resolved.aggregate, version=0)
            if resolved.commit != spec.CommitMode.NONE:
                saved = self._apply_commit(sl, resolved.commit, resolved.aggregate, 0)
            agg_id = str(saved.value[sl.key])
            if sl.state is not None and resolved.target_state and self.timers is not None:
                self._arm_timers_for_state(sl, agg_id, resolved.target_state)
            events = self._stage_emits(saved.value, resolved.emits, exec_ctx)
            allowed, blocked = self._evaluate_flow_availability(sl, saved.value)
            return FlowResult(
                value=saved.value,
                version=saved.version,
                allowed_flows=allowed,
                blocked_flows=blocked,
                events=events,
            )

        return self.run_tx(commit_tx)

    def _execute_existing_or_stateless_flow(
        self,
        sl: spec.Slice,
        flow: spec.FlowDefinition,
        key: str,
        input_data: dict[str, Any] | None,
        exec_ctx: core.ExecutionContext,
    ) -> FlowResult:
        loaded: core.Versioned | None = None
        current_state = ""

        if key:
            port = self._require_persistence(sl.name)
            loaded = port.read_versioned(key)
            if loaded is None:
                raise errors.not_found_error(sl.name, key)
            self._enforce_tenant_access(sl, key, loaded.value, exec_ctx)
            if exec_ctx.if_match is not None and exec_ctx.if_match != loaded.version:
                raise errors.optimistic_lock_error(sl.name, key, exec_ctx.if_match, loaded.version)
            if _is_pure_crud_update_flow(flow) and not exec_ctx.is_system and input_data is not None:
                preserved = {
                    owned_key: copy.deepcopy(loaded.value[owned_key])
                    for owned_key in server_owned_fields(sl)
                    if owned_key in loaded.value
                }
                current = map_wire_to_domain(sl, self.hooks, input_data, preserved)
            else:
                current = copy.deepcopy(loaded.value)
            if sl.state is not None:
                current_state = str(current.get(sl.state.field) or "")
                if flow.has_state_in() and not flow.contains_state(current_state):
                    raise errors.invalid_state_error(sl.name, flow.name, current_state, flow.when.state_in)
        else:
            current = map_wire_to_domain(sl, self.hooks, input_data, None)
            if sl.state is not None:
                raw_state = current.get(sl.state.field)
                current_state = str(raw_state) if raw_state is not None else ""
                if flow.has_state_in() and not flow.contains_state(current_state):
                    raise errors.invalid_state_error(sl.name, flow.name, current_state, flow.when.state_in)

        loaded_slots = self._execute_loads_concurrently(sl, current, flow, exec_ctx)
        self._run_guards(flow.when.guards, current)
        resolved = self._resolve_outcome(flow, current, loaded_slots)
        if loaded is not None:
            for owned_key in server_owned_fields(sl):
                if owned_key in loaded.value:
                    resolved.aggregate[owned_key] = copy.deepcopy(loaded.value[owned_key])
        if sl.state is not None and resolved.target_state:
            resolved.aggregate[sl.state.field] = resolved.target_state

        expected_version = loaded.version if loaded is not None else 0

        def commit_tx() -> FlowResult:
            saved = core.Versioned(value=resolved.aggregate, version=expected_version)
            if resolved.commit == spec.CommitMode.NONE:
                if loaded is not None:
                    saved = loaded
            else:
                saved = self._apply_commit(sl, resolved.commit, resolved.aggregate, expected_version)
            if (
                sl.state is not None
                and key
                and resolved.target_state
                and resolved.target_state != current_state
                and self.timers is not None
            ):
                self.timers.cancel_timers_leaving_state(sl.name, key, resolved.target_state)
                self._arm_timers_for_state(sl, key, resolved.target_state)
            events = self._stage_emits(saved.value, resolved.emits, exec_ctx)
            allowed, blocked = self._evaluate_flow_availability(sl, saved.value)
            return FlowResult(
                value=saved.value,
                version=saved.version,
                allowed_flows=allowed,
                blocked_flows=blocked,
                events=events,
            )

        return self.run_tx(commit_tx)

    def _resolve_outcome(
        self,
        flow: spec.FlowDefinition,
        current: dict[str, Any],
        loaded_slots: dict[str, dict[str, Any] | None],
    ) -> _OutcomeResolution:
        next_agg = copy.deepcopy(current)
        if flow.is_decision_flow():
            decider = self.hooks.decider(flow.decide)
            if decider is None:
                raise ValueError(f"decider hook '{flow.decide}' is not registered")
            outcome_key = decider(next_agg, loaded_slots)
            branch = flow.on.get(outcome_key)
            if branch is None:
                raise ValueError(f"decider '{flow.decide}' returned undeclared outcome '{outcome_key}'")
            if branch.mutator:
                mut = self.hooks.mutator(branch.mutator)
                if mut is None:
                    raise ValueError(f"mutator hook '{branch.mutator}' is not registered")
                next_agg = mut(next_agg)
            return _OutcomeResolution(
                aggregate=next_agg,
                target_state=branch.to_state,
                commit=branch.commit,
                emits=branch.emit,
            )

        oc = flow.effective_outcome()
        if oc.mutator:
            mut = self.hooks.mutator(oc.mutator)
            if mut is None:
                raise ValueError(f"mutator hook '{oc.mutator}' is not registered")
            next_agg = mut(next_agg)
        return _OutcomeResolution(
            aggregate=next_agg,
            target_state=oc.to_state,
            commit=oc.commit,
            emits=oc.emit,
        )

    def _execute_loads_concurrently(
        self,
        source_slice: spec.Slice,
        aggregate: dict[str, Any],
        flow: spec.FlowDefinition,
        exec_ctx: core.ExecutionContext,
    ) -> dict[str, dict[str, Any] | None]:
        if not flow.load:
            return {}
        if len(flow.load) == 1:
            step = next(iter(flow.load.values()))
            return {step.slot: self._execute_single_load(source_slice, aggregate, step, exec_ctx)}

        results: dict[str, dict[str, Any] | None] = {}
        with ThreadPoolExecutor(max_workers=len(flow.load_order)) as pool:
            futures = {
                pool.submit(self._execute_single_load, source_slice, aggregate, flow.load[slot], exec_ctx): slot
                for slot in flow.load_order
            }
            first_error: BaseException | None = None
            for fut in as_completed(futures):
                slot = futures[fut]
                try:
                    results[slot] = fut.result()
                except BaseException as exc:
                    if first_error is None:
                        first_error = exc
            if first_error is not None:
                raise first_error
        return results

    def _execute_single_load(
        self,
        source_slice: spec.Slice,
        aggregate: dict[str, Any],
        step: spec.LoadStep,
        exec_ctx: core.ExecutionContext,
    ) -> dict[str, Any] | None:
        target_slice = self.document.extension.slices.get(step.call.slice)
        if target_slice is None:
            raise errors.not_found_error("slice", step.call.slice)
        target_flow = self.expanded_flows.get(target_slice.name, {}).get(step.call.flow)
        if target_flow is None:
            raise errors.not_found_error("flow", str(step.call))

        key_for_call = ""
        input_obj: dict[str, Any] | None = aggregate
        if step.input_from and step.input_from != source_slice.name:
            prefix = f"{source_slice.name}."
            rel = step.input_from[len(prefix) :] if step.input_from.startswith(prefix) else step.input_from
            raw_val = read_path(aggregate, rel)
            if isinstance(raw_val, dict):
                input_obj = raw_val
            elif raw_val is not None:
                key_for_call = str(raw_val)
                input_obj = None

        if target_slice.http is not None:
            res = self._execute_http_binding_flow(
                target_slice,
                target_flow,
                key_for_call,
                input_obj,
                None,
                exec_ctx,
                required=step.required,
            )
            return res.value

        port = self._require_persistence(target_slice.name)
        if not key_for_call and input_obj is not None and input_obj.get(target_slice.key) is not None:
            key_for_call = str(input_obj[target_slice.key])
        loaded = port.read_versioned(key_for_call)
        if loaded is None:
            if step.required:
                raise errors.not_found_error(target_slice.name, key_for_call)
            return None
        return loaded.value

    def _apply_commit(
        self,
        sl: spec.Slice,
        mode: spec.CommitMode,
        aggregate: dict[str, Any],
        expected_version: int,
    ) -> core.Versioned:
        port = self._require_persistence(sl.name)
        if mode == spec.CommitMode.INSERT:
            return port.insert(aggregate)
        if mode == spec.CommitMode.UPDATE:
            return port.update_versioned(aggregate, expected_version)
        if mode == spec.CommitMode.UPSERT:
            return port.upsert(aggregate)
        if mode == spec.CommitMode.DELETE:
            port.delete(str(aggregate[sl.key]))
            return core.Versioned(value=aggregate, version=expected_version + 1)
        return core.Versioned(value=aggregate, version=expected_version)

    def _arm_timers_for_state(self, sl: spec.Slice, aggregate_id: str, state: str) -> None:
        assert self.timers is not None
        now = self.clock.now()
        for tim in self.document.extension.triggers.timers:
            if tim.target.flow.slice != sl.name or state not in tim.in_states:
                continue
            if tim.after is not None:
                due_at = now + tim.after
            elif tim.at_field:
                raise ValueError(f"timer '{tim.id}' atField is not supported in this runtime build")
            else:
                due_at = now
            self.timers.arm(
                core.ScheduledTimer(
                    timer_id=str(uuid.uuid4()),
                    slice_name=sl.name,
                    aggregate_id=aggregate_id,
                    timer_name=tim.id,
                    flow_name=tim.target.flow.flow,
                    in_states=list(tim.in_states),
                    due_at=due_at,
                    repeat_every=tim.repeat.every if tim.repeat is not None else None,
                    has_repeat=tim.repeat is not None,
                    max_occurrences=tim.repeat.max_occurrences if tim.repeat is not None else None,
                )
            )

    def _stage_emits(
        self,
        aggregate: dict[str, Any],
        emits: list[spec.EmitStep],
        exec_ctx: core.ExecutionContext,
    ) -> list[core.EventEnvelope]:
        if not emits or self.outbox is None:
            return []
        now = self.clock.now()
        staged: list[core.EventEnvelope] = []
        for emit in emits:
            payload = (
                map_projection_by_schema(self.document, emit.projection.from_schema, aggregate)
                if emit.projection.from_schema
                else copy.deepcopy(aggregate)
            )
            ord_key_val = read_path(aggregate, emit.ordering_key_from) if emit.ordering_key_from else None
            env = core.EventEnvelope(
                event_id=str(uuid.uuid4()),
                event_type=emit.event_type,
                channel=emit.channel,
                ordering_key=str(ord_key_val) if ord_key_val is not None else "",
                correlation_id=exec_ctx.correlation_id,
                traceparent=exec_ctx.traceparent,
                occurred_at=now,
                payload=payload,
            )
            self.outbox.append(env)
            staged.append(env)
        return staged

    def _run_guards(self, guard_ids: list[str], aggregate: dict[str, Any]) -> None:
        for g_id in guard_ids:
            fn = self.hooks.guard(g_id)
            if fn is None:
                raise ValueError(f"guard hook '{g_id}' is not registered")
            fn(aggregate)

    def _evaluate_flow_availability(
        self,
        sl: spec.Slice,
        aggregate: dict[str, Any] | None,
    ) -> tuple[list[str], dict[str, str]]:
        if sl.state is None or aggregate is None:
            return [], {}
        raw_state = aggregate.get(sl.state.field)
        if raw_state is None:
            return [], {}
        current_state = str(raw_state)
        is_terminal = sl.state.is_terminal(current_state)

        ordered = list(sl.flow_order)
        seen = set(ordered)
        for fn in self.expanded_flows.get(sl.name, {}):
            if fn not in seen:
                ordered.append(fn)

        allowed: list[str] = []
        blocked: dict[str, str] = {}
        for fn in ordered:
            candidate = self.expanded_flows[sl.name][fn]
            if not candidate.has_state_in():
                continue
            if candidate.contains_state(current_state):
                guard_msg = self._evaluate_guards_non_fatal(candidate.when.guards, aggregate)
                if not guard_msg:
                    allowed.append(candidate.name)
                else:
                    blocked[candidate.name] = candidate.when.blocked_reason or guard_msg
            elif not is_terminal and candidate.when.blocked_reason:
                blocked[candidate.name] = candidate.when.blocked_reason
        return allowed, blocked

    def _evaluate_guards_non_fatal(self, guard_ids: list[str], aggregate: dict[str, Any]) -> str:
        for g_id in guard_ids:
            fn = self.hooks.guard(g_id)
            if fn is None:
                continue
            try:
                fn(aggregate)
            except BaseException as exc:
                return str(exc) or f"Blocked by guard '{g_id}'"
        return ""

    def _require_verified_tenant(self, sl: spec.Slice, exec_ctx: core.ExecutionContext) -> str:
        raw_tid = (exec_ctx.actor or {}).get("tenantId") if exec_ctx.actor is not None else None
        tid = raw_tid.strip() if isinstance(raw_tid, str) else ""
        if not tid:
            raise errors.tenant_claim_required_error(sl.name)
        return tid

    def _apply_tenant_filter(
        self,
        sl: spec.Slice,
        req: core.SearchRequest,
        exec_ctx: core.ExecutionContext,
    ) -> core.SearchRequest:
        if "tenantId" not in sl.model.add_fields or exec_ctx.is_system:
            return req
        if exec_ctx.security_enabled:
            tid = self._require_verified_tenant(sl, exec_ctx)
            return core.SearchRequest(
                filters=[*req.filters, core.FilterComparison(field="tenantId", op=core.FilterOp.EQ, value=tid)],
                page=req.page,
                size=req.size,
                sort=list(req.sort),
            )
        if exec_ctx.actor is None:
            return req
        raw_tid = exec_ctx.actor.get("tenantId")
        tid = raw_tid.strip() if isinstance(raw_tid, str) else ""
        if not tid:
            return req
        return core.SearchRequest(
            filters=[*req.filters, core.FilterComparison(field="tenantId", op=core.FilterOp.EQ, value=tid)],
            page=req.page,
            size=req.size,
            sort=list(req.sort),
        )

    def _enforce_tenant_access(
        self,
        sl: spec.Slice,
        entity_id: str,
        entity: dict[str, Any] | None,
        exec_ctx: core.ExecutionContext,
    ) -> None:
        if "tenantId" not in sl.model.add_fields or exec_ctx.is_system or entity is None:
            return
        raw_ent = entity.get("tenantId")
        entity_tenant = raw_ent.strip() if isinstance(raw_ent, str) else ""
        if exec_ctx.security_enabled:
            actor_tenant = self._require_verified_tenant(sl, exec_ctx)
            if not entity_tenant or actor_tenant.lower() != entity_tenant.lower():
                raise errors.not_found_error(sl.name, entity_id)
            return
        if exec_ctx.actor is None:
            return
        raw_act = exec_ctx.actor.get("tenantId")
        actor_tenant = raw_act.strip() if isinstance(raw_act, str) else ""
        if actor_tenant and (not entity_tenant or actor_tenant.lower() != entity_tenant.lower()):
            raise errors.not_found_error(sl.name, entity_id)

    def _require_persistence(self, slice_name: str) -> PersistencePort:
        port = self.persistence.get(slice_name)
        if port is None:
            raise ValueError(f"no persistence adapter wired for slice '{slice_name}'")
        return port


def _is_pure_crud_update_flow(flow: spec.FlowDefinition) -> bool:
    eff = flow.effective_outcome()
    return (
        not flow.is_decision_flow()
        and not flow.has_state_in()
        and not eff.mutator
        and not eff.to_state
        and eff.commit in {spec.CommitMode.UPDATE, spec.CommitMode.UPSERT}
    )


def _is_pure_search_flow(flow: spec.FlowDefinition) -> bool:
    eff = flow.effective_outcome()
    return (
        flow.name == "search"
        and not flow.is_decision_flow()
        and not flow.has_state_in()
        and eff.commit == spec.CommitMode.NONE
        and not eff.mutator
        and not eff.to_state
    )


def _is_pure_read_flow(flow: spec.FlowDefinition) -> bool:
    eff = flow.effective_outcome()
    return (
        flow.name == "read"
        and not flow.is_decision_flow()
        and not flow.has_state_in()
        and not flow.load
        and eff.commit == spec.CommitMode.NONE
        and not eff.mutator
        and not eff.to_state
    )
