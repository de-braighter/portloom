use indexmap::IndexMap;

use crate::spec::{CommitMode, FlowDefinition, FlowOutcome, Slice};

const ALL_CRUD_VERBS: &[&str] = &["create", "read", "update", "delete", "search", "upsert"];

/// Desugars `crud.*` / `custom.*` presets and `binding.http.ops` into canonical `FlowDefinition`s.
pub fn expand_slice_flows(
    sl: &Slice,
    custom_templates: &IndexMap<String, FlowDefinition>,
) -> IndexMap<String, FlowDefinition> {
    let mut out = IndexMap::new();

    for tpl in &sl.templates {
        if tpl == "crud.all" {
            for verb in ALL_CRUD_VERBS {
                out.insert((*verb).to_string(), build_crud_flow(sl, verb));
            }
        } else if let Some(verb) = tpl.strip_prefix("crud.") {
            out.insert(verb.to_string(), build_crud_flow(sl, verb));
        } else if let Some(custom) = custom_templates.get(tpl) {
            let mut copy = custom.clone();
            copy.name = tpl.clone();
            out.insert(tpl.clone(), copy);
        }
    }

    if let Some(http) = &sl.http {
        for (op_name, op) in &http.ops {
            if !out.contains_key(op_name) {
                out.insert(
                    op_name.clone(),
                    FlowDefinition {
                        name: op.name.clone(),
                        input: op.request.clone(),
                        outcome: Some(FlowOutcome {
                            commit: CommitMode::None,
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                );
            }
        }
    }

    for (name, flow) in &sl.flows {
        out.insert(name.clone(), flow.clone());
    }
    out
}

fn build_crud_flow(sl: &Slice, verb: &str) -> FlowDefinition {
    let commit = match verb {
        "create" => CommitMode::Insert,
        "update" => CommitMode::Update,
        "upsert" => CommitMode::Upsert,
        "delete" => CommitMode::Delete,
        _ => CommitMode::None,
    };
    let to_state = if verb == "create" {
        sl.state
            .as_ref()
            .map(|s| s.initial.clone())
            .unwrap_or_default()
    } else {
        String::new()
    };
    FlowDefinition {
        name: verb.to_string(),
        outcome: Some(FlowOutcome {
            to_state,
            commit,
            ..Default::default()
        }),
        ..Default::default()
    }
}
