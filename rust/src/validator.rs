use std::collections::{BTreeSet, HashSet, VecDeque};

use indexmap::IndexMap;
use serde_json::Value;

use crate::spec::{Document, EmitStep, Extension, FlowDefinition, FlowRef, HttpOp, PortableSchema, Projection, Slice};

#[derive(Debug, Clone)]
pub struct Issue {
    pub code: String,
    pub pointer: String,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub struct Report {
    pub issues: Vec<Issue>,
}

impl Report {
    pub fn is_valid(&self) -> bool {
        self.issues.is_empty()
    }

    pub fn format(&self) -> String {
        let mut out = String::new();
        for iss in &self.issues {
            out.push_str(&format!("[{}] {}: {}\n", iss.code, iss.pointer, iss.message));
        }
        out
    }

    fn add(&mut self, code: &str, pointer: impl Into<String>, message: impl Into<String>) {
        self.issues.push(Issue {
            code: code.to_string(),
            pointer: pointer.into(),
            message: message.into(),
        });
    }
}

/// Validates all 7 semantic invariants of `x-portloom` v1.0 beyond YAML syntax.
pub fn validate(doc: &Document) -> Report {
    let mut r = Report::default();
    if doc.extension.version != "1.0" {
        r.add(
            "UNSUPPORTED_VERSION",
            "#/x-portloom/version",
            format!("expected version '1.0', got '{}'", doc.extension.version),
        );
    }
    if doc.extension.slices.is_empty() {
        r.add(
            "EMPTY_SLICES",
            "#/x-portloom/slices",
            "at least one slice must be declared",
        );
    }
    check_referential_integrity(doc, &mut r);
    check_fsm_reachability_and_dead_ends(doc, &mut r);
    check_timer_consistency(doc, &mut r);
    check_outcome_branch_presence(doc, &mut r);
    check_http_retry_idempotency(doc, &mut r);
    check_public_contract_leak_guard(doc, &mut r);
    check_hook_signature_coherence(doc, &mut r);
    r
}

/// Verifies that a Rust outcome enum matches the YAML `on:` branches exhaustively.
pub fn check_outcome_exhaustiveness(
    slice_name: &str,
    flow_name: &str,
    rust_outcomes: &[&str],
    yaml_on: &IndexMap<String, crate::spec::FlowOutcome>,
) -> Result<(), String> {
    let rust_set: HashSet<&str> = rust_outcomes.iter().copied().collect();
    let mut missing_in_yaml = Vec::new();
    let mut extra_in_yaml = Vec::new();
    for o in rust_outcomes {
        if !yaml_on.contains_key(*o) {
            missing_in_yaml.push(*o);
        }
    }
    for k in yaml_on.keys() {
        if !rust_set.contains(k.as_str()) {
            extra_in_yaml.push(k.as_str());
        }
    }
    missing_in_yaml.sort();
    extra_in_yaml.sort();
    if !missing_in_yaml.is_empty() || !extra_in_yaml.is_empty() {
        return Err(format!(
            "outcome exhaustiveness violation for {slice_name}.{flow_name}: missingInYaml={missing_in_yaml:?}, extraInYaml={extra_in_yaml:?}"
        ));
    }
    Ok(())
}

/// Returns effective domain fields after applying `include` / `exclude` / `addFields`.
pub fn resolve_projection_fields(
    doc: &Document,
    proj: &Projection,
) -> IndexMap<String, PortableSchema> {
    let mut fields = IndexMap::new();
    if !proj.from_schema.is_empty() {
        if let Some(base) = doc.resolve_schema_ref(&proj.from_schema) {
            let include: HashSet<&str> = proj.include.iter().map(String::as_str).collect();
            let exclude: HashSet<&str> = proj.exclude.iter().map(String::as_str).collect();
            for (name, schema) in &base.properties {
                if !include.is_empty() && !include.contains(name.as_str()) {
                    continue;
                }
                if exclude.contains(name.as_str()) {
                    continue;
                }
                fields.insert(name.clone(), schema.clone());
            }
        }
    }
    for (name, schema) in &proj.add_fields {
        fields.insert(name.clone(), schema.clone());
    }
    fields
}

/// Returns all canonical flow names exposed by a slice (templates, http ops, explicit flows).
pub fn available_flows(sl: &Slice) -> HashSet<String> {
    let mut flows = HashSet::new();
    for name in sl.flows.keys() {
        flows.insert(name.clone());
    }
    for tpl in &sl.templates {
        if tpl == "crud.all" {
            for verb in ["create", "read", "update", "delete", "search", "upsert"] {
                flows.insert(verb.to_string());
            }
        } else if let Some(verb) = tpl.strip_prefix("crud.") {
            flows.insert(verb.to_string());
        } else if tpl.starts_with("custom.") {
            flows.insert(tpl.clone());
        }
    }
    if let Some(http) = &sl.http {
        for name in http.ops.keys() {
            flows.insert(name.clone());
        }
    }
    flows
}

fn check_referential_integrity(doc: &Document, r: &mut Report) {
    let ext = &doc.extension;
    for (slice_name, sl) in &ext.slices {
        let base = format!("#/x-portloom/slices/{slice_name}");
        check_projection(doc, &sl.model, &format!("{base}/model"), r);

        if let Some(http) = &sl.http {
            if !ext.upstreams.contains_key(&http.upstream) {
                r.add(
                    "INV1_UNKNOWN_UPSTREAM",
                    format!("{base}/binding/http/upstream"),
                    format!("HTTP binding references unknown upstream '{}'", http.upstream),
                );
            } else {
                let up_doc = doc.upstream_documents.get(&http.upstream);
                for (op_name, op) in &http.ops {
                    let op_ptr = format!("{base}/binding/http/ops/{op_name}");
                    if let Some(ud) = up_doc {
                        if !op.operation_id.is_empty()
                            && !ud.operations_by_id.contains_key(&op.operation_id)
                        {
                            r.add(
                                "INV1_UNKNOWN_UPSTREAM_OPERATION",
                                format!("{op_ptr}/operationId"),
                                format!(
                                    "Upstream '{}' does not define operationId '{}'",
                                    http.upstream, op.operation_id
                                ),
                            );
                        }
                    }
                    check_projection(doc, &op.request, &format!("{op_ptr}/request"), r);
                    check_projection(doc, &op.response, &format!("{op_ptr}/response"), r);
                }
            }
        }
        if let Some(doc_bind) = &sl.document {
            check_projection(
                doc,
                &doc_bind.projection,
                &format!("{base}/binding/document/projection"),
                r,
            );
        }
        for (fname, flow) in &sl.flows {
            let f_base = format!("{base}/flows/{fname}");
            check_projection(doc, &flow.input, &format!("{f_base}/input"), r);
            for (slot, step) in &flow.load {
                check_flow_ref_exists(ext, &step.call, &format!("{f_base}/load/{slot}/call"), r);
            }
            if let Some(outcome) = &flow.outcome {
                check_emits(doc, &outcome.emit, &format!("{f_base}/outcome/emit"), r);
            }
            for (branch_key, branch) in &flow.on {
                check_emits(
                    doc,
                    &branch.emit,
                    &format!("{f_base}/on/{branch_key}/emit"),
                    r,
                );
            }
        }
    }

    for msg in &ext.triggers.messages {
        let base = format!("#/x-portloom/triggers/messages/{}", msg.id);
        if !ext.channels.contains_key(&msg.channel) {
            r.add(
                "INV1_UNKNOWN_CHANNEL",
                format!("{base}/channel"),
                format!("unknown channel '{}'", msg.channel),
            );
        }
        if !msg.dead_letter_channel.is_empty()
            && !ext.channels.contains_key(&msg.dead_letter_channel)
        {
            r.add(
                "INV1_UNKNOWN_CHANNEL",
                format!("{base}/deadLetterChannel"),
                format!("unknown deadLetterChannel '{}'", msg.dead_letter_channel),
            );
        }
        check_flow_ref_exists(ext, &msg.target.flow, &format!("{base}/target/flow"), r);
        check_projection(doc, &msg.target.projection, &format!("{base}/target/projection"), r);
    }

    for tim in &ext.triggers.timers {
        let base = format!("#/x-portloom/triggers/timers/{}", tim.id);
        check_flow_ref_exists(ext, &tim.target.flow, &format!("{base}/target/flow"), r);
        check_projection(doc, &tim.target.projection, &format!("{base}/target/projection"), r);
    }

    for path_op in &doc.path_operations {
        let base = format!(
            "#/paths/{}/{}/x-portloom",
            path_op.path,
            path_op.method.to_ascii_lowercase()
        );
        check_flow_ref_exists(ext, &path_op.binding.flow, &format!("{base}/flow"), r);
    }
}

fn check_projection(doc: &Document, proj: &Projection, pointer: &str, r: &mut Report) {
    if !proj.from_schema.is_empty() {
        if proj.is_upstream_schema_ref() {
            let up_name = proj.upstream_name();
            if !doc.extension.upstreams.contains_key(up_name) {
                r.add(
                    "INV1_UNKNOWN_UPSTREAM",
                    format!("{pointer}/fromSchema"),
                    format!("unknown upstream '{up_name}'"),
                );
            } else if let Some(up_doc) = doc.upstream_documents.get(up_name) {
                if !up_doc
                    .component_schemas
                    .contains_key(proj.upstream_schema_name())
                {
                    r.add(
                        "INV1_UNKNOWN_SCHEMA",
                        format!("{pointer}/fromSchema"),
                        format!(
                            "upstream '{up_name}' does not define schema '{}'",
                            proj.upstream_schema_name()
                        ),
                    );
                }
            }
        } else if doc.resolve_schema_ref(&proj.from_schema).is_none() {
            r.add(
                "INV1_UNKNOWN_SCHEMA",
                format!("{pointer}/fromSchema"),
                format!("unknown schema '{}'", proj.from_schema),
            );
        }
    }
    for (name, schema) in &proj.add_fields {
        check_schema_refs(doc, schema, &format!("{pointer}/addFields/{name}"), r);
    }
}

fn check_schema_refs(doc: &Document, s: &PortableSchema, pointer: &str, r: &mut Report) {
    if !s.reference.is_empty() && doc.resolve_schema_ref(&s.reference).is_none() {
        r.add(
            "INV1_UNKNOWN_SCHEMA",
            format!("{pointer}/$ref"),
            format!("unknown schema reference '{}'", s.reference),
        );
    }
    if let Some(items) = &s.items {
        check_schema_refs(doc, items, &format!("{pointer}/items"), r);
    }
    for (name, prop) in &s.properties {
        check_schema_refs(doc, prop, &format!("{pointer}/properties/{name}"), r);
    }
}

fn check_flow_ref_exists(ext: &Extension, reference: &FlowRef, pointer: &str, r: &mut Report) {
    if reference.slice.is_empty() {
        return;
    }
    let Some(sl) = ext.slices.get(&reference.slice) else {
        r.add(
            "INV1_UNKNOWN_SLICE",
            pointer,
            format!("FlowRef '{reference}' references unknown slice '{}'", reference.slice),
        );
        return;
    };
    if !available_flows(sl).contains(&reference.flow) {
        r.add(
            "INV1_UNKNOWN_FLOW",
            pointer,
            format!("slice '{}' does not define flow '{}'", sl.name, reference.flow),
        );
    }
}

fn check_emits(doc: &Document, emits: &[EmitStep], pointer: &str, r: &mut Report) {
    for (i, emit) in emits.iter().enumerate() {
        let ptr = format!("{pointer}[{i}]");
        if !doc.extension.channels.contains_key(&emit.channel) {
            r.add(
                "INV1_UNKNOWN_CHANNEL",
                format!("{ptr}/channel"),
                format!("unknown channel '{}'", emit.channel),
            );
        }
        check_projection(doc, &emit.projection, &format!("{ptr}/projection"), r);
    }
}

fn check_fsm_reachability_and_dead_ends(doc: &Document, r: &mut Report) {
    for (slice_name, sl) in &doc.extension.slices {
        let Some(state) = &sl.state else {
            continue;
        };
        let base = format!("#/x-portloom/slices/{slice_name}/state");
        let mut all_states = BTreeSet::new();
        all_states.insert(state.initial.clone());
        for t in &state.terminal {
            all_states.insert(t.clone());
        }

        let mut adjacency: IndexMap<String, Vec<String>> = IndexMap::new();
        let mut has_outgoing: HashSet<String> = HashSet::new();

        for flow in sl.flows.values() {
            let targets = collect_targets(flow);
            for st in &flow.when.state_in {
                all_states.insert(st.clone());
                has_outgoing.insert(st.clone());
                adjacency
                    .entry(st.clone())
                    .or_default()
                    .extend(targets.iter().cloned());
            }
            for tg in &targets {
                all_states.insert(tg.clone());
            }
        }
        for tim in &doc.extension.triggers.timers {
            if tim.target.flow.slice != sl.name {
                continue;
            }
            for st in &tim.in_states {
                all_states.insert(st.clone());
                if sl.flows.contains_key(&tim.target.flow.flow) {
                    has_outgoing.insert(st.clone());
                }
            }
        }

        let mut reachable: HashSet<String> = HashSet::new();
        let mut queue = VecDeque::new();
        reachable.insert(state.initial.clone());
        queue.push_back(state.initial.clone());
        for flow in sl.flows.values() {
            if flow.is_creation_flow(Some(state)) {
                for target in collect_targets(flow) {
                    if reachable.insert(target.clone()) {
                        queue.push_back(target);
                    }
                }
            }
        }
        while let Some(curr) = queue.pop_front() {
            if let Some(nexts) = adjacency.get(&curr) {
                for next in nexts {
                    if reachable.insert(next.clone()) {
                        queue.push_back(next.clone());
                    }
                }
            }
        }

        for st in all_states {
            if !reachable.contains(&st) {
                r.add(
                    "INV2_FSM_UNREACHABLE_STATE",
                    &base,
                    format!(
                        "state '{st}' in slice '{}' is unreachable from initial state '{}'",
                        sl.name, state.initial
                    ),
                );
            }
            if !state.is_terminal(&st) && !has_outgoing.contains(&st) {
                r.add(
                    "INV2_FSM_DEAD_END_STATE",
                    &base,
                    format!(
                        "non-terminal state '{st}' in slice '{}' has no outgoing flow or timer",
                        sl.name
                    ),
                );
            }
        }
    }
}

fn collect_targets(flow: &FlowDefinition) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(oc) = &flow.outcome {
        if !oc.to_state.is_empty() {
            out.push(oc.to_state.clone());
        }
    }
    for branch in flow.on.values() {
        if !branch.to_state.is_empty() {
            out.push(branch.to_state.clone());
        }
    }
    out
}

fn check_timer_consistency(doc: &Document, r: &mut Report) {
    for tim in &doc.extension.triggers.timers {
        let Some(sl) = doc.extension.slices.get(&tim.target.flow.slice) else {
            continue;
        };
        let base = format!("#/x-portloom/triggers/timers/{}", tim.id);
        if let (Some(flow), Some(_state)) = (sl.flows.get(&tim.target.flow.flow), &sl.state) {
            for st in &tim.in_states {
                if !flow.contains_state(st) {
                    r.add(
                        "INV3_TIMER_INVALID_STATE",
                        format!("{base}/inStates"),
                        format!(
                            "timer state '{st}' is not in flow '{}' allowed when.stateIn {:?}",
                            tim.target.flow, flow.when.state_in
                        ),
                    );
                }
            }
        }
        if !tim.at_field.is_empty() {
            let fields = resolve_projection_fields(doc, &sl.model);
            match resolve_field_path_schema(doc, &fields, &tim.at_field) {
                None => r.add(
                    "INV3_TIMER_UNKNOWN_AT_FIELD",
                    format!("{base}/atField"),
                    format!(
                        "timer atField '{}' does not exist on slice '{}'",
                        tim.at_field, sl.name
                    ),
                ),
                Some(fs) if fs.format != "date-time" => r.add(
                    "INV3_TIMER_INVALID_AT_FIELD_FORMAT",
                    format!("{base}/atField"),
                    format!(
                        "timer atField '{}' must have format 'date-time' (found '{}')",
                        tim.at_field, fs.format
                    ),
                ),
                _ => {}
            }
        }
    }
}

fn check_outcome_branch_presence(doc: &Document, r: &mut Report) {
    for sl in doc.extension.slices.values() {
        for flow in sl.flows.values() {
            if flow.is_decision_flow() && flow.on.is_empty() {
                r.add(
                    "INV4_EMPTY_DECIDE_OUTCOMES",
                    format!("#/x-portloom/slices/{}/flows/{}/on", sl.name, flow.name),
                    format!(
                        "decision flow '{}.{}' must declare at least one outcome branch under 'on'",
                        sl.name, flow.name
                    ),
                );
            }
        }
    }
}

fn check_http_retry_idempotency(doc: &Document, r: &mut Report) {
    for sl in doc.extension.slices.values() {
        let Some(http) = &sl.http else {
            continue;
        };
        let Some(up) = doc.extension.upstreams.get(&http.upstream) else {
            continue;
        };
        let Some(retry) = up.resilience.as_ref().and_then(|res| res.retry.as_ref()) else {
            continue;
        };
        if retry.max_attempts <= 1 {
            continue;
        }
        for op in http.ops.values() {
            let method = resolve_upstream_method(doc, &http.upstream, op);
            if (method == "POST" || method == "PATCH") && op.idempotency_key_from.trim().is_empty() {
                r.add(
                    "INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY",
                    format!("#/x-portloom/slices/{}/binding/http/ops/{}", sl.name, op.name),
                    format!(
                        "HTTP operation uses {method} against retrying upstream '{}' without 'idempotencyKeyFrom'",
                        http.upstream
                    ),
                );
            }
        }
    }
}

fn check_public_contract_leak_guard(doc: &Document, r: &mut Report) {
    if let Some(schemas) = doc
        .raw
        .get("components")
        .and_then(|c| c.get("schemas"))
    {
        scan_for_portloom_ref(schemas, "#/components/schemas", r);
    }
    if let Some(paths) = doc.raw.get("paths") {
        scan_for_portloom_ref(paths, "#/paths", r);
    }
}

fn scan_for_portloom_ref(v: &Value, pointer: &str, r: &mut Report) {
    match v {
        Value::Object(map) => {
            for (k, val) in map {
                if k == "$ref" {
                    if let Some(reference) = val.as_str() {
                        if reference.starts_with("#/x-portloom/") {
                            r.add(
                                "INV6_PUBLIC_SCHEMA_LEAK",
                                format!("{pointer}/$ref"),
                                format!(
                                    "public OpenAPI contract must not reference internal extension schema '{reference}'"
                                ),
                            );
                        }
                    }
                } else {
                    scan_for_portloom_ref(val, &format!("{pointer}/{k}"), r);
                }
            }
        }
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                scan_for_portloom_ref(item, &format!("{pointer}[{i}]"), r);
            }
        }
        _ => {}
    }
}

fn check_hook_signature_coherence(doc: &Document, r: &mut Report) {
    for (name, slot) in &doc.extension.context {
        let missing = match &slot.schema {
            None => true,
            Some(s) => !s.reference.is_empty() && doc.resolve_schema_ref(&s.reference).is_none(),
        };
        if missing {
            r.add(
                "INV7_UNRESOLVED_CONTEXT_SCHEMA",
                format!("#/x-portloom/context/{name}/schema"),
                format!("context slot '{name}' schema cannot be resolved"),
            );
        }
    }
    for sl in doc.extension.slices.values() {
        let fields = resolve_projection_fields(doc, &sl.model);
        for flow in sl.flows.values() {
            let base_ptr = format!("#/x-portloom/slices/{}/flows/{}/load", sl.name, flow.name);
            for step in flow.load.values() {
                let ptr = format!("{base_ptr}/{}", step.slot);
                if !step.input_from.is_empty() && step.input_from != sl.name {
                    let prefix = format!("{}.", sl.name);
                    let rel = step.input_from.strip_prefix(&prefix).unwrap_or(&step.input_from);
                    if resolve_field_path_schema(doc, &fields, rel).is_none() {
                        r.add(
                            "INV7_UNRESOLVED_LOAD_INPUT_PATH",
                            format!("{ptr}/inputFrom"),
                            format!(
                                "load step inputFrom '{}' cannot be resolved on slice '{}'",
                                step.input_from, sl.name
                            ),
                        );
                    }
                }
                if let Some(target) = doc.extension.slices.get(&step.call.slice) {
                    if !target.model.from_schema.is_empty()
                        && doc.resolve_schema_ref(&target.model.from_schema).is_none()
                    {
                        r.add(
                            "INV7_UNRESOLVED_CALL_RESPONSE",
                            format!("{ptr}/call"),
                            format!("target slice '{}' model schema cannot be resolved", target.name),
                        );
                    }
                }
            }
        }
    }
}

fn resolve_field_path_schema<'a>(
    doc: &'a Document,
    root_fields: &'a IndexMap<String, PortableSchema>,
    path: &str,
) -> Option<&'a PortableSchema> {
    let mut parts = path.split('.');
    let first = parts.next()?;
    let mut curr = root_fields.get(first)?;
    for part in parts {
        if !curr.reference.is_empty() {
            curr = doc.resolve_schema_ref(&curr.reference)?;
        }
        if curr.effective_type() == "array" {
            let items = curr.items.as_deref()?;
            curr = if !items.reference.is_empty() {
                doc.resolve_schema_ref(&items.reference)?
            } else {
                items
            };
        }
        curr = curr.properties.get(part)?;
    }
    if !curr.reference.is_empty() {
        doc.resolve_schema_ref(&curr.reference)
    } else {
        Some(curr)
    }
}

fn resolve_upstream_method(doc: &Document, upstream_name: &str, op: &HttpOp) -> String {
    if !op.method.is_empty() {
        return op.method.to_ascii_uppercase();
    }
    if let Some(up_doc) = doc.upstream_documents.get(upstream_name) {
        if let Some(up_op) = up_doc.operations_by_id.get(&op.operation_id) {
            return up_op.method.to_ascii_uppercase();
        }
    }
    String::new()
}
