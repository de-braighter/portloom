pub mod desugar;
pub mod dispatchers;
pub mod hooks;
pub mod http_binding;
pub mod mapper;
pub mod ports;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use indexmap::IndexMap;
use serde_json::{Map, Value};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::core::{
    EventEnvelope, ExecutionContext, FilterComparison, FilterOp, ScheduledTimer, SearchRequest,
    SearchResponse, Versioned,
};
use crate::errors::ProblemError;
use crate::runtime::desugar::expand_slice_flows;
use crate::runtime::hooks::HookRegistry;
use crate::runtime::mapper::{
    map_projection_by_schema, map_wire_to_domain, read_path, server_owned_fields,
    value_to_display_string,
};
use crate::runtime::ports::{
    BindingRequest, BindingResponse, Clock, HttpBindingInvoker, InboxStore, OutboxStore,
    PersistencePort, TimerStore, TxHandle, UnitOfWork,
};
use crate::spec::{CommitMode, Document, EmitStep, FlowDefinition, FlowRef, LoadStep, Slice};

/// FlowResult carries output aggregate or search page, version, availability maps, and staged events.
#[derive(Debug, Clone, Default)]
pub struct FlowResult {
    pub value: Option<Map<String, Value>>,
    pub search_page: Option<SearchResponse>,
    pub version: i64,
    pub allowed_flows: Vec<String>,
    pub blocked_flows: IndexMap<String, String>,
    pub events: Vec<EventEnvelope>,
}

/// Core 5-step Portloom runtime engine:
/// `when -> parallel tokio load -> decide/mutate -> atomic SQL tx commit + timer cancel/arm + outbox -> response`.
pub struct Engine {
    pub doc: Document,
    pub hooks: Arc<HookRegistry>,
    pub clock: Arc<dyn Clock>,
    pub uow: Option<Arc<dyn UnitOfWork>>,
    pub outbox: Option<Arc<dyn OutboxStore>>,
    pub inbox: Option<Arc<dyn InboxStore>>,
    pub timers: Option<Arc<dyn TimerStore>>,
    pub http_invoker: Arc<dyn HttpBindingInvoker>,
    pub persistence: HashMap<String, Arc<dyn PersistencePort>>,
    pub expanded_flows: HashMap<String, IndexMap<String, FlowDefinition>>,
    pub op_ids_by_flow_key: HashMap<String, String>,
}

impl Engine {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        doc: Document,
        hooks: Arc<HookRegistry>,
        clock: Arc<dyn Clock>,
        uow: Option<Arc<dyn UnitOfWork>>,
        outbox: Option<Arc<dyn OutboxStore>>,
        inbox: Option<Arc<dyn InboxStore>>,
        timers: Option<Arc<dyn TimerStore>>,
        http_invoker: Arc<dyn HttpBindingInvoker>,
        persistence: HashMap<String, Arc<dyn PersistencePort>>,
    ) -> Self {
        let mut expanded_flows = HashMap::new();
        for (name, sl) in &doc.extension.slices {
            expanded_flows.insert(name.clone(), expand_slice_flows(sl, &doc.extension.templates));
        }
        let mut op_ids_by_flow_key = HashMap::new();
        for op in &doc.path_operations {
            if !op.operation_id.is_empty() {
                op_ids_by_flow_key.insert(op.binding.flow.key(), op.operation_id.clone());
            }
        }
        Self {
            doc,
            hooks,
            clock,
            uow,
            outbox,
            inbox,
            timers,
            http_invoker,
            persistence,
            expanded_flows,
            op_ids_by_flow_key,
        }
    }

    pub fn allowed_http_operation_ids(&self, slice_name: &str, flow_names: &[String]) -> Vec<String> {
        let mut out = Vec::new();
        for fn_name in flow_names {
            if let Some(op_id) = self.op_ids_by_flow_key.get(&format!("{slice_name}.{fn_name}")) {
                out.push(op_id.clone());
            }
        }
        out
    }

    pub fn blocked_http_operation_ids(
        &self,
        slice_name: &str,
        blocked: &IndexMap<String, String>,
    ) -> IndexMap<String, String> {
        let mut out = IndexMap::new();
        for (fn_name, reason) in blocked {
            if let Some(op_id) = self.op_ids_by_flow_key.get(&format!("{slice_name}.{fn_name}")) {
                out.insert(op_id.clone(), reason.clone());
            }
        }
        out
    }

    /// Executes EVERY HTTP route, CRUD preset, HTTP binding op, async message trigger,
    /// and state timer through ONE single 5-step path.
    pub async fn execute_flow(
        self: &Arc<Self>,
        reference: &FlowRef,
        key: &str,
        input: Option<&Map<String, Value>>,
        search_req: Option<&SearchRequest>,
        exec_ctx: &ExecutionContext,
        external_tx: Option<&dyn TxHandle>,
    ) -> Result<FlowResult, ProblemError> {
        let sl = self
            .doc
            .extension
            .slices
            .get(&reference.slice)
            .ok_or_else(|| ProblemError::not_found("slice", &reference.slice))?;
        let flow = self
            .expanded_flows
            .get(&reference.slice)
            .and_then(|m| m.get(&reference.flow))
            .ok_or_else(|| ProblemError::not_found("flow", reference.to_string()))?;

        if sl.http.is_some() {
            return self
                .execute_http_binding_flow(sl, flow, key, input, search_req, exec_ctx, true)
                .await;
        }

        if !exec_ctx.is_system
            && exec_ctx.security_enabled
            && sl.model.add_fields.contains_key("tenantId")
        {
            require_verified_tenant(sl, exec_ctx)?;
        }

        if is_pure_search_flow(flow) {
            let port = self.persistence.get(&sl.name).ok_or_else(|| {
                ProblemError::internal(format!(
                    "no persistence adapter wired for slice '{}'",
                    sl.name
                ))
            })?;
            let mut req = search_req.cloned().unwrap_or_default();
            apply_tenant_filter(sl, &mut req, exec_ctx)?;
            let page = port.search(external_tx, &req).await?;
            return Ok(FlowResult {
                search_page: Some(page),
                ..Default::default()
            });
        }

        if is_pure_read_flow(flow) {
            let port = self.persistence.get(&sl.name).ok_or_else(|| {
                ProblemError::internal(format!(
                    "no persistence adapter wired for slice '{}'",
                    sl.name
                ))
            })?;
            let loaded = port
                .read_versioned(external_tx, key)
                .await?
                .ok_or_else(|| ProblemError::not_found(&sl.name, key))?;
            enforce_tenant_access(sl, key, &loaded.value, exec_ctx)?;
            self.run_guards(&flow.when.guards, &loaded.value)?;
            let (allowed, blocked) = self.evaluate_flow_availability(sl, &loaded.value);
            return Ok(FlowResult {
                value: Some(loaded.value),
                version: loaded.version,
                allowed_flows: allowed,
                blocked_flows: blocked,
                ..Default::default()
            });
        }

        if flow.is_creation_flow(sl.state.as_ref())
            || (key.is_empty() && flow.effective_outcome().commit == CommitMode::Insert)
        {
            return self
                .execute_creation_flow(sl, flow, input, exec_ctx, external_tx)
                .await;
        }

        self.execute_existing_or_stateless_flow(sl, flow, key, input, exec_ctx, external_tx)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_http_binding_flow(
        &self,
        sl: &Slice,
        flow: &FlowDefinition,
        key: &str,
        input: Option<&Map<String, Value>>,
        search_req: Option<&SearchRequest>,
        exec_ctx: &ExecutionContext,
        required: bool,
    ) -> Result<FlowResult, ProblemError> {
        let http = sl
            .http
            .as_ref()
            .ok_or_else(|| ProblemError::internal("missing http binding"))?;
        let op = http.ops.get(&flow.name).ok_or_else(|| {
            ProblemError::internal(format!(
                "HTTP binding slice '{}' does not define op '{}'",
                sl.name, flow.name
            ))
        })?;

        let owned_json: Option<Value> = if search_req.is_some() {
            None
        } else if !op.request.from_schema.is_empty() {
            input.map(|m| {
                Value::Object(map_projection_by_schema(
                    &self.doc,
                    &op.request.from_schema,
                    m,
                ))
            })
        } else {
            input.map(|m| Value::Object(m.clone()))
        };

        let req_payload = if let Some(sr) = search_req {
            BindingRequest::Search(sr)
        } else if let Some(v) = &owned_json {
            BindingRequest::Json(v)
        } else {
            BindingRequest::None
        };

        let idemp_key = if !op.idempotency_key_from.is_empty() {
            input
                .and_then(|m| read_path(m, &op.idempotency_key_from))
                .map(value_to_display_string)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| key.to_string())
        } else {
            String::new()
        };

        let resp = self
            .http_invoker
            .invoke(
                &sl.name,
                &flow.name,
                http,
                op,
                key,
                req_payload,
                &idemp_key,
                exec_ctx,
            )
            .await?;

        let Some(body) = resp else {
            if required {
                let id = if key.is_empty() { &flow.name } else { key };
                return Err(ProblemError::not_found(&sl.name, id));
            }
            return Ok(FlowResult::default());
        };

        match body {
            BindingResponse::Search(page) => Ok(FlowResult {
                search_page: Some(page),
                ..Default::default()
            }),
            BindingResponse::Json(Value::Object(obj)) => {
                self.run_guards(&flow.when.guards, &obj)?;
                Ok(FlowResult {
                    value: Some(obj),
                    ..Default::default()
                })
            }
            _ => Ok(FlowResult::default()),
        }
    }

    async fn execute_creation_flow(
        self: &Arc<Self>,
        sl: &Slice,
        flow: &FlowDefinition,
        input: Option<&Map<String, Value>>,
        exec_ctx: &ExecutionContext,
        external_tx: Option<&dyn TxHandle>,
    ) -> Result<FlowResult, ProblemError> {
        let mut defaults = Map::new();
        defaults.insert(sl.key.clone(), Value::String(Uuid::new_v4().to_string()));
        if let Some(st) = &sl.state {
            let eff = flow.effective_outcome();
            let initial = if eff.to_state.is_empty() {
                st.initial.clone()
            } else {
                eff.to_state
            };
            defaults.insert(st.field.clone(), Value::String(initial));
        }
        if sl.model.add_fields.contains_key("tenantId") {
            let tid = if exec_ctx.security_enabled && !exec_ctx.is_system {
                require_verified_tenant(sl, exec_ctx)?
            } else {
                exec_ctx
                    .actor
                    .as_ref()
                    .and_then(|a| a.get("tenantId"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("00000000-0000-0000-0000-000000000000")
                    .to_string()
            };
            defaults.insert("tenantId".to_string(), Value::String(tid));
        }

        let empty = Map::new();
        let aggregate =
            map_wire_to_domain(sl, &self.hooks, input.unwrap_or(&empty), Some(&defaults))?;

        // Step 1: Parallel tokio loads outside DB tx.
        let loaded_slots = self
            .execute_loads_concurrently(sl, &aggregate, flow, exec_ctx, external_tx)
            .await?;

        // Step 2: Guards.
        self.run_guards(&flow.when.guards, &aggregate)?;

        // Step 3: Decide / mutate.
        let mut resolved = self.resolve_outcome(flow, &aggregate, &loaded_slots)?;
        for (k, v) in &defaults {
            resolved.aggregate.insert(k.clone(), v.clone());
        }
        if let Some(st) = &sl.state {
            if !resolved.target_state.is_empty() {
                resolved
                    .aggregate
                    .insert(st.field.clone(), Value::String(resolved.target_state.clone()));
            }
        }

        // Steps 4 & 5: Atomic SQL tx commit + timer arm + outbox append.
        let mut owned_tx = None;
        let tx_ref: Option<&dyn TxHandle> = if let Some(ext) = external_tx {
            Some(ext)
        } else if let Some(uow) = &self.uow {
            owned_tx = Some(uow.begin().await?);
            owned_tx.as_deref()
        } else {
            None
        };

        let tx_result: Result<FlowResult, ProblemError> = async {
            let saved = if resolved.commit != CommitMode::None {
                self.apply_commit(tx_ref, sl, resolved.commit, &resolved.aggregate, 0)
                    .await?
            } else {
                Versioned {
                    value: resolved.aggregate.clone(),
                    version: 0,
                }
            };
            let agg_id = saved
                .value
                .get(&sl.key)
                .map(value_to_display_string)
                .unwrap_or_default();
            if sl.state.is_some() && !resolved.target_state.is_empty() && self.timers.is_some() {
                self.arm_timers_for_state(tx_ref, sl, &agg_id, &resolved.target_state)
                    .await?;
            }
            let events = self
                .stage_emits(tx_ref, &saved.value, &resolved.emits, exec_ctx)
                .await?;
            let (allowed, blocked) = self.evaluate_flow_availability(sl, &saved.value);
            Ok(FlowResult {
                value: Some(saved.value),
                version: saved.version,
                allowed_flows: allowed,
                blocked_flows: blocked,
                events,
                ..Default::default()
            })
        }
        .await;

        if let Some(tx) = owned_tx {
            if let Some(uow) = &self.uow {
                if tx_result.is_ok() {
                    uow.commit(tx).await?;
                } else {
                    let _ = uow.rollback(tx).await;
                }
            }
        }
        tx_result
    }

    async fn execute_existing_or_stateless_flow(
        self: &Arc<Self>,
        sl: &Slice,
        flow: &FlowDefinition,
        key: &str,
        input: Option<&Map<String, Value>>,
        exec_ctx: &ExecutionContext,
        external_tx: Option<&dyn TxHandle>,
    ) -> Result<FlowResult, ProblemError> {
        let loaded: Option<Versioned>;
        let current: Map<String, Value>;
        let mut current_state = String::new();

        if !key.is_empty() {
            let port = self.persistence.get(&sl.name).ok_or_else(|| {
                ProblemError::internal(format!(
                    "no persistence adapter wired for slice '{}'",
                    sl.name
                ))
            })?;
            let ver = port
                .read_versioned(external_tx, key)
                .await?
                .ok_or_else(|| ProblemError::not_found(&sl.name, key))?;
            enforce_tenant_access(sl, key, &ver.value, exec_ctx)?;
            if let Some(if_match) = exec_ctx.if_match {
                if if_match != ver.version {
                    return Err(ProblemError::optimistic_lock(
                        &sl.name,
                        key,
                        if_match,
                        ver.version,
                    ));
                }
            }
            if is_pure_crud_update_flow(flow) && !exec_ctx.is_system {
                if let Some(inp) = input {
                    let mut preserved = Map::new();
                    for owned_key in server_owned_fields(sl) {
                        if let Some(existing_val) = ver.value.get(&owned_key) {
                            preserved.insert(owned_key, existing_val.clone());
                        }
                    }
                    current = map_wire_to_domain(sl, &self.hooks, inp, Some(&preserved))?;
                } else {
                    current = ver.value.clone();
                }
            } else {
                current = ver.value.clone();
            }
            if let Some(st) = &sl.state {
                current_state = current
                    .get(&st.field)
                    .map(value_to_display_string)
                    .unwrap_or_default();
                if flow.has_state_in() && !flow.contains_state(&current_state) {
                    return Err(ProblemError::invalid_state(
                        &sl.name,
                        &flow.name,
                        &current_state,
                        flow.when.state_in.clone(),
                    ));
                }
            }
            loaded = Some(ver);
        } else {
            let empty = Map::new();
            current = map_wire_to_domain(sl, &self.hooks, input.unwrap_or(&empty), None)?;
            if let Some(st) = &sl.state {
                current_state = current
                    .get(&st.field)
                    .map(value_to_display_string)
                    .unwrap_or_default();
                if flow.has_state_in() && !flow.contains_state(&current_state) {
                    return Err(ProblemError::invalid_state(
                        &sl.name,
                        &flow.name,
                        &current_state,
                        flow.when.state_in.clone(),
                    ));
                }
            }
            loaded = None;
        }

        // Step 1: Parallel tokio loads (outside DB tx when no external_tx).
        let loaded_slots = self
            .execute_loads_concurrently(sl, &current, flow, exec_ctx, external_tx)
            .await?;

        // Step 2: Guards.
        self.run_guards(&flow.when.guards, &current)?;

        // Step 3: Decide / mutate.
        let mut resolved = self.resolve_outcome(flow, &current, &loaded_slots)?;
        if let Some(ver) = &loaded {
            for owned_key in server_owned_fields(sl) {
                if let Some(existing_val) = ver.value.get(&owned_key) {
                    resolved.aggregate.insert(owned_key, existing_val.clone());
                }
            }
        }
        if let Some(st) = &sl.state {
            if !resolved.target_state.is_empty() {
                resolved
                    .aggregate
                    .insert(st.field.clone(), Value::String(resolved.target_state.clone()));
            }
        }

        let expected_version = loaded.as_ref().map(|v| v.version).unwrap_or(0);

        // Steps 4 & 5: Atomic SQL tx commit + timer cancel/arm + outbox append.
        let mut owned_tx = None;
        let tx_ref: Option<&dyn TxHandle> = if let Some(ext) = external_tx {
            Some(ext)
        } else if let Some(uow) = &self.uow {
            owned_tx = Some(uow.begin().await?);
            owned_tx.as_deref()
        } else {
            None
        };

        let tx_result: Result<FlowResult, ProblemError> = async {
            let saved = if resolved.commit == CommitMode::None {
                loaded.clone().unwrap_or(Versioned {
                    value: resolved.aggregate.clone(),
                    version: expected_version,
                })
            } else {
                self.apply_commit(
                    tx_ref,
                    sl,
                    resolved.commit,
                    &resolved.aggregate,
                    expected_version,
                )
                .await?
            };
            if sl.state.is_some()
                && !key.is_empty()
                && !resolved.target_state.is_empty()
                && resolved.target_state != current_state
            {
                if let Some(timers) = &self.timers {
                    timers
                        .cancel_timers_leaving_state(tx_ref, &sl.name, key, &resolved.target_state)
                        .await?;
                    self.arm_timers_for_state(tx_ref, sl, key, &resolved.target_state)
                        .await?;
                }
            }
            let events = self
                .stage_emits(tx_ref, &saved.value, &resolved.emits, exec_ctx)
                .await?;
            let (allowed, blocked) = self.evaluate_flow_availability(sl, &saved.value);
            Ok(FlowResult {
                value: Some(saved.value),
                version: saved.version,
                allowed_flows: allowed,
                blocked_flows: blocked,
                events,
                ..Default::default()
            })
        }
        .await;

        if let Some(tx) = owned_tx {
            if let Some(uow) = &self.uow {
                if tx_result.is_ok() {
                    uow.commit(tx).await?;
                } else {
                    let _ = uow.rollback(tx).await;
                }
            }
        }
        tx_result
    }

    fn resolve_outcome(
        &self,
        flow: &FlowDefinition,
        current: &Map<String, Value>,
        loaded_slots: &HashMap<String, Map<String, Value>>,
    ) -> Result<OutcomeResolution, ProblemError> {
        let mut next = current.clone();
        if flow.is_decision_flow() {
            let decider = self.hooks.decider(&flow.decide).ok_or_else(|| {
                ProblemError::internal(format!("decider hook '{}' is not registered", flow.decide))
            })?;
            let outcome_key = decider(&next, loaded_slots)?;
            let branch = flow.on.get(&outcome_key).ok_or_else(|| {
                ProblemError::internal(format!(
                    "decider '{}' returned undeclared outcome '{outcome_key}'",
                    flow.decide
                ))
            })?;
            if !branch.mutator.is_empty() {
                let mutator = self.hooks.mutator(&branch.mutator).ok_or_else(|| {
                    ProblemError::internal(format!(
                        "mutator hook '{}' is not registered",
                        branch.mutator
                    ))
                })?;
                next = mutator(&next)?;
            }
            return Ok(OutcomeResolution {
                aggregate: next,
                target_state: branch.to_state.clone(),
                commit: branch.commit,
                emits: branch.emit.clone(),
            });
        }

        let oc = flow.effective_outcome();
        if !oc.mutator.is_empty() {
            let mutator = self.hooks.mutator(&oc.mutator).ok_or_else(|| {
                ProblemError::internal(format!("mutator hook '{}' is not registered", oc.mutator))
            })?;
            next = mutator(&next)?;
        }
        Ok(OutcomeResolution {
            aggregate: next,
            target_state: oc.to_state,
            commit: oc.commit,
            emits: oc.emit,
        })
    }

    async fn execute_loads_concurrently(
        self: &Arc<Self>,
        source_slice: &Slice,
        aggregate: &Map<String, Value>,
        flow: &FlowDefinition,
        exec_ctx: &ExecutionContext,
        external_tx: Option<&dyn TxHandle>,
    ) -> Result<HashMap<String, Map<String, Value>>, ProblemError> {
        if flow.load.is_empty() {
            return Ok(HashMap::new());
        }
        if flow.load.len() == 1 {
            let step = flow.load.values().next().expect("non-empty load");
            let val = self
                .execute_single_load(source_slice, aggregate, step, exec_ctx, external_tx)
                .await?;
            let mut map = HashMap::new();
            if let Some(m) = val {
                map.insert(step.slot.clone(), m);
            }
            return Ok(map);
        }

        // If any load references a local persistence slice inside an external transaction,
        // run sequentially on that transaction connection; otherwise fan out in parallel via JoinSet.
        let any_local = flow.load.values().any(|st| {
            self.doc
                .extension
                .slices
                .get(&st.call.slice)
                .is_some_and(|s| s.http.is_none())
        });
        if external_tx.is_some() && any_local {
            let mut out = HashMap::new();
            for step in flow.load.values() {
                if let Some(val) = self
                    .execute_single_load(source_slice, aggregate, step, exec_ctx, external_tx)
                    .await?
                {
                    out.insert(step.slot.clone(), val);
                }
            }
            return Ok(out);
        }

        let mut join_set = JoinSet::new();
        for step in flow.load.values().cloned() {
            let engine = Arc::clone(self);
            let src = source_slice.clone();
            let agg = aggregate.clone();
            let ec = exec_ctx.clone();
            join_set.spawn(async move {
                let val = engine
                    .execute_single_load(&src, &agg, &step, &ec, None)
                    .await?;
                Ok::<(String, Option<Map<String, Value>>), ProblemError>((step.slot, val))
            });
        }

        let mut results = HashMap::new();
        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(Ok((slot, Some(val)))) => {
                    results.insert(slot, val);
                }
                Ok(Ok((_slot, None))) => {}
                Ok(Err(err)) => {
                    join_set.abort_all();
                    return Err(err);
                }
                Err(join_err) => {
                    join_set.abort_all();
                    return Err(ProblemError::internal(format!("parallel load panicked: {join_err}")));
                }
            }
        }
        Ok(results)
    }

    async fn execute_single_load(
        &self,
        source_slice: &Slice,
        aggregate: &Map<String, Value>,
        step: &LoadStep,
        exec_ctx: &ExecutionContext,
        external_tx: Option<&dyn TxHandle>,
    ) -> Result<Option<Map<String, Value>>, ProblemError> {
        let target_slice = self
            .doc
            .extension
            .slices
            .get(&step.call.slice)
            .ok_or_else(|| ProblemError::not_found("slice", &step.call.slice))?;
        let target_flow = self
            .expanded_flows
            .get(&target_slice.name)
            .and_then(|m| m.get(&step.call.flow))
            .ok_or_else(|| ProblemError::not_found("flow", step.call.to_string()))?;

        let mut key_for_call = String::new();
        let mut input_obj: Option<Map<String, Value>> = Some(aggregate.clone());
        if !step.input_from.is_empty() && step.input_from != source_slice.name {
            let prefix = format!("{}.", source_slice.name);
            let rel = step
                .input_from
                .strip_prefix(&prefix)
                .unwrap_or(&step.input_from);
            if let Some(raw_val) = read_path(aggregate, rel) {
                if let Some(obj) = raw_val.as_object() {
                    input_obj = Some(obj.clone());
                } else {
                    key_for_call = value_to_display_string(raw_val);
                    input_obj = None;
                }
            }
        }

        if target_slice.http.is_some() {
            let res = self
                .execute_http_binding_flow(
                    target_slice,
                    target_flow,
                    &key_for_call,
                    input_obj.as_ref(),
                    None,
                    exec_ctx,
                    step.required,
                )
                .await?;
            return Ok(res.value);
        }

        let port = self.persistence.get(&target_slice.name).ok_or_else(|| {
            ProblemError::internal(format!(
                "no persistence adapter wired for slice '{}'",
                target_slice.name
            ))
        })?;
        if key_for_call.is_empty() {
            if let Some(obj) = &input_obj {
                if let Some(v) = obj.get(&target_slice.key) {
                    key_for_call = value_to_display_string(v);
                }
            }
        }
        let loaded = port.read_versioned(external_tx, &key_for_call).await?;
        match loaded {
            Some(v) => Ok(Some(v.value)),
            None if step.required => Err(ProblemError::not_found(&target_slice.name, key_for_call)),
            None => Ok(None),
        }
    }

    async fn apply_commit(
        &self,
        tx: Option<&dyn TxHandle>,
        sl: &Slice,
        mode: CommitMode,
        aggregate: &Map<String, Value>,
        expected_version: i64,
    ) -> Result<Versioned, ProblemError> {
        let port = self.persistence.get(&sl.name).ok_or_else(|| {
            ProblemError::internal(format!(
                "no persistence adapter wired for slice '{}'",
                sl.name
            ))
        })?;
        match mode {
            CommitMode::Insert => port.insert(tx, aggregate).await,
            CommitMode::Update => port.update_versioned(tx, aggregate, expected_version).await,
            CommitMode::Upsert => port.upsert(tx, aggregate).await,
            CommitMode::Delete => {
                let id = aggregate
                    .get(&sl.key)
                    .map(value_to_display_string)
                    .unwrap_or_default();
                port.delete(tx, &id).await?;
                Ok(Versioned {
                    value: aggregate.clone(),
                    version: expected_version + 1,
                })
            }
            CommitMode::None => Ok(Versioned {
                value: aggregate.clone(),
                version: expected_version,
            }),
        }
    }

    async fn arm_timers_for_state(
        &self,
        tx: Option<&dyn TxHandle>,
        sl: &Slice,
        aggregate_id: &str,
        state: &str,
    ) -> Result<(), ProblemError> {
        let Some(timers) = &self.timers else {
            return Ok(());
        };
        let now = self.clock.now();
        for tim in &self.doc.extension.triggers.timers {
            if tim.target.flow.slice != sl.name {
                continue;
            }
            if !tim.in_states.iter().any(|s| s == state) {
                continue;
            }
            let due_at = if tim.has_after {
                let delta = chrono::Duration::from_std(tim.after)
                    .map_err(|e| ProblemError::internal(format!("timer duration overflow: {e}")))?;
                now + delta
            } else if !tim.at_field.is_empty() {
                return Err(ProblemError::internal(format!(
                    "timer '{}' atField not supported in this runtime build",
                    tim.id
                )));
            } else {
                now
            };
            let sched = ScheduledTimer {
                timer_id: Uuid::new_v4().to_string(),
                slice_name: sl.name.clone(),
                aggregate_id: aggregate_id.to_string(),
                timer_name: tim.id.clone(),
                flow_name: tim.target.flow.flow.clone(),
                in_states: tim.in_states.clone(),
                due_at,
                repeat_every: tim.repeat.as_ref().map(|r| r.every).unwrap_or_default(),
                has_repeat: tim.repeat.is_some(),
                max_occurrences: tim.repeat.as_ref().and_then(|r| r.max_occurrences),
                occurrences_fired: 0,
                cancelled: false,
                completed: false,
            };
            timers.arm(tx, &sched).await?;
        }
        Ok(())
    }

    async fn stage_emits(
        &self,
        tx: Option<&dyn TxHandle>,
        aggregate: &Map<String, Value>,
        emits: &[EmitStep],
        exec_ctx: &ExecutionContext,
    ) -> Result<Vec<EventEnvelope>, ProblemError> {
        if emits.is_empty() {
            return Ok(Vec::new());
        }
        let Some(outbox) = &self.outbox else {
            return Ok(Vec::new());
        };
        let now = self.clock.now();
        let mut out = Vec::with_capacity(emits.len());
        for emit in emits {
            let payload = if !emit.projection.from_schema.is_empty() {
                map_projection_by_schema(&self.doc, &emit.projection.from_schema, aggregate)
            } else {
                aggregate.clone()
            };
            let ordering_key = if !emit.ordering_key_from.is_empty() {
                read_path(aggregate, &emit.ordering_key_from)
                    .map(value_to_display_string)
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let env = EventEnvelope {
                event_id: Uuid::new_v4().to_string(),
                event_type: emit.event_type.clone(),
                channel: emit.channel.clone(),
                ordering_key,
                correlation_id: exec_ctx.correlation_id.clone(),
                traceparent: exec_ctx.traceparent.clone(),
                occurred_at: now,
                payload,
            };
            outbox.append(tx, &env).await?;
            out.push(env);
        }
        Ok(out)
    }

    fn run_guards(
        &self,
        guard_ids: &[String],
        aggregate: &Map<String, Value>,
    ) -> Result<(), ProblemError> {
        for g_id in guard_ids {
            let guard = self.hooks.guard(g_id).ok_or_else(|| {
                ProblemError::internal(format!("guard hook '{g_id}' is not registered"))
            })?;
            guard(aggregate)?;
        }
        Ok(())
    }

    fn evaluate_flow_availability(
        &self,
        sl: &Slice,
        aggregate: &Map<String, Value>,
    ) -> (Vec<String>, IndexMap<String, String>) {
        let Some(state) = &sl.state else {
            return (Vec::new(), IndexMap::new());
        };
        let Some(raw_state) = aggregate.get(&state.field) else {
            return (Vec::new(), IndexMap::new());
        };
        if raw_state.is_null() {
            return (Vec::new(), IndexMap::new());
        }
        let current_state = value_to_display_string(raw_state);
        let is_terminal = state.is_terminal(&current_state);

        let mut allowed = Vec::new();
        let mut blocked = IndexMap::new();
        let mut seen = HashSet::new();
        let mut ordered = Vec::new();
        for fn_name in sl.flows.keys() {
            ordered.push(fn_name.clone());
            seen.insert(fn_name.clone());
        }
        if let Some(exp) = self.expanded_flows.get(&sl.name) {
            for fn_name in exp.keys() {
                if seen.insert(fn_name.clone()) {
                    ordered.push(fn_name.clone());
                }
            }
        }
        let Some(exp) = self.expanded_flows.get(&sl.name) else {
            return (allowed, blocked);
        };

        for fn_name in ordered {
            let Some(candidate) = exp.get(&fn_name) else {
                continue;
            };
            if !candidate.has_state_in() {
                continue;
            }
            if candidate.contains_state(&current_state) {
                let guard_err = self.evaluate_guards_non_fatal(&candidate.when.guards, aggregate);
                if guard_err.is_empty() {
                    allowed.push(candidate.name.clone());
                } else {
                    let reason = if candidate.when.blocked_reason.is_empty() {
                        guard_err
                    } else {
                        candidate.when.blocked_reason.clone()
                    };
                    blocked.insert(candidate.name.clone(), reason);
                }
            } else if !is_terminal && !candidate.when.blocked_reason.is_empty() {
                blocked.insert(candidate.name.clone(), candidate.when.blocked_reason.clone());
            }
        }
        (allowed, blocked)
    }

    fn evaluate_guards_non_fatal(
        &self,
        guard_ids: &[String],
        aggregate: &Map<String, Value>,
    ) -> String {
        for g_id in guard_ids {
            let Some(guard) = self.hooks.guard(g_id) else {
                continue;
            };
            if let Err(err) = guard(aggregate) {
                let msg = err.to_string();
                return if msg.is_empty() {
                    format!("Blocked by guard '{g_id}'")
                } else {
                    msg
                };
            }
        }
        String::new()
    }
}

struct OutcomeResolution {
    aggregate: Map<String, Value>,
    target_state: String,
    commit: CommitMode,
    emits: Vec<EmitStep>,
}

fn require_verified_tenant(sl: &Slice, exec_ctx: &ExecutionContext) -> Result<String, ProblemError> {
    exec_ctx
        .actor
        .as_ref()
        .and_then(|a| a.get("tenantId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| ProblemError::tenant_claim_required(&sl.name))
}

fn apply_tenant_filter(
    sl: &Slice,
    req: &mut SearchRequest,
    exec_ctx: &ExecutionContext,
) -> Result<(), ProblemError> {
    if !sl.model.add_fields.contains_key("tenantId") || exec_ctx.is_system {
        return Ok(());
    }
    if exec_ctx.security_enabled {
        let tid = require_verified_tenant(sl, exec_ctx)?;
        req.filters.push(FilterComparison {
            field: "tenantId".to_string(),
            op: FilterOp::Eq,
            value: Value::String(tid),
        });
        return Ok(());
    }
    let Some(actor) = &exec_ctx.actor else {
        return Ok(());
    };
    let Some(tid) = actor
        .get("tenantId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    req.filters.push(FilterComparison {
        field: "tenantId".to_string(),
        op: FilterOp::Eq,
        value: Value::String(tid.to_string()),
    });
    Ok(())
}

fn enforce_tenant_access(
    sl: &Slice,
    id: &str,
    entity: &Map<String, Value>,
    exec_ctx: &ExecutionContext,
) -> Result<(), ProblemError> {
    if !sl.model.add_fields.contains_key("tenantId") || exec_ctx.is_system {
        return Ok(());
    }
    let entity_tenant = entity
        .get("tenantId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if exec_ctx.security_enabled {
        let actor_tenant = require_verified_tenant(sl, exec_ctx)?;
        if entity_tenant.is_empty() || !actor_tenant.eq_ignore_ascii_case(entity_tenant) {
            return Err(ProblemError::not_found(&sl.name, id));
        }
        return Ok(());
    }
    let Some(actor) = &exec_ctx.actor else {
        return Ok(());
    };
    let actor_tenant = actor
        .get("tenantId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if !actor_tenant.is_empty()
        && (entity_tenant.is_empty() || !actor_tenant.eq_ignore_ascii_case(entity_tenant))
    {
        return Err(ProblemError::not_found(&sl.name, id));
    }
    Ok(())
}

fn is_pure_crud_update_flow(flow: &FlowDefinition) -> bool {
    let eff = flow.effective_outcome();
    !flow.is_decision_flow()
        && !flow.has_state_in()
        && eff.mutator.is_empty()
        && eff.to_state.is_empty()
        && matches!(eff.commit, CommitMode::Update | CommitMode::Upsert)
}

fn is_pure_search_flow(flow: &FlowDefinition) -> bool {
    let eff = flow.effective_outcome();
    flow.name == "search"
        && !flow.is_decision_flow()
        && !flow.has_state_in()
        && eff.commit == CommitMode::None
        && eff.mutator.is_empty()
        && eff.to_state.is_empty()
}

fn is_pure_read_flow(flow: &FlowDefinition) -> bool {
    let eff = flow.effective_outcome();
    flow.name == "read"
        && !flow.is_decision_flow()
        && !flow.has_state_in()
        && flow.load.is_empty()
        && eff.commit == CommitMode::None
        && eff.mutator.is_empty()
        && eff.to_state.is_empty()
}
