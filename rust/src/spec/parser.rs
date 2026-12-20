use std::fs;
use std::path::Path;
use std::time::Duration;

use indexmap::IndexMap;
use serde_yaml::{Mapping, Value as YamlValue};

use crate::spec::duration::parse_iso_duration;
use crate::spec::{
    AdditionalProperties, Channel, CommitMode, ContextSlot, DefaultSort, Document,
    DocumentBinding, EmitStep, Extension, FieldMapping, FilterRule, FlowDefinition, FlowOutcome,
    FlowRef, FlowWhen, HttpBinding, HttpOp, LoadStep, MessageTrigger, OperationBinding,
    PathOperation, PortableSchema, Projection, RelationalBinding, RelationalChildTable,
    RelationalColumnRule, ResiliencePolicy, RetryPolicy, Slice, SliceState, TimerRepeat,
    TimerTrigger, TriggerTarget, Triggers, Upstream, UpstreamDocument, UpstreamOperation,
};

/// Parses an OpenAPI 3.1 + `x-portloom` v1.0 YAML file and loads referenced upstream specs.
pub fn parse_file(path: impl AsRef<Path>) -> Result<Document, String> {
    let path_ref = path.as_ref();
    let bytes = fs::read(path_ref)
        .map_err(|e| format!("read spec {}: {e}", path_ref.display()))?;
    parse_bytes(&bytes, path_ref.parent())
}

/// Parses OpenAPI 3.1 + `x-portloom` v1.0 YAML bytes with optional `base_dir` for relative upstream specs.
pub fn parse_bytes(data: &[u8], base_dir: Option<&Path>) -> Result<Document, String> {
    let root: YamlValue =
        serde_yaml::from_slice(data).map_err(|e| format!("parse yaml: {e}"))?;
    let root_map = root
        .as_mapping()
        .ok_or_else(|| "root OpenAPI document must be a mapping".to_string())?;

    let raw_json = yaml_to_json(&root);
    let openapi = get_str(root_map, "openapi").unwrap_or_default();
    let (title, version) = get_map(root_map, "info")
        .map(|info| {
            (
                get_str(info, "title").unwrap_or_default(),
                get_str(info, "version").unwrap_or_default(),
            )
        })
        .unwrap_or_default();

    let mut component_schemas = IndexMap::new();
    if let Some(comp) = get_map(root_map, "components") {
        if let Some(schemas) = get_map(comp, "schemas") {
            for (k, v) in schemas {
                if let Some(name) = k.as_str() {
                    if let Some(schema) = parse_schema(v)? {
                        component_schemas.insert(name.to_string(), schema);
                    }
                }
            }
        }
    }

    let ext_map = get_map(root_map, "x-portloom")
        .ok_or_else(|| "missing required 'x-portloom' root extension".to_string())?;
    let extension = parse_extension(ext_map)?;

    let mut upstream_documents = IndexMap::new();
    for (name, up) in &extension.upstreams {
        if up.spec.is_empty() {
            continue;
        }
        let spec_path = Path::new(&up.spec);
        let full_path = if !spec_path.is_absolute() {
            if let Some(base) = base_dir {
                base.join(spec_path)
            } else {
                spec_path.to_path_buf()
            }
        } else {
            spec_path.to_path_buf()
        };
        let up_doc = parse_upstream_file(&full_path)
            .map_err(|e| format!("load upstream {name} spec ({}): {e}", full_path.display()))?;
        upstream_documents.insert(name.clone(), up_doc);
    }

    let mut doc = Document {
        openapi,
        title,
        version,
        extension,
        component_schemas,
        path_operations: Vec::new(),
        upstream_documents,
        raw: raw_json,
    };

    let global_sec = get_seq(root_map, "security");
    if let Some(paths) = get_map(root_map, "paths") {
        for (p_key, p_val) in paths {
            let Some(path_pattern) = p_key.as_str() else {
                continue;
            };
            let Some(item_map) = p_val.as_mapping() else {
                continue;
            };
            let shared_params = parse_path_params(get_seq(item_map, "parameters"))?;
            for (m_key, m_val) in item_map {
                let Some(method_raw) = m_key.as_str() else {
                    continue;
                };
                let method_lower = method_raw.to_ascii_lowercase();
                if !matches!(
                    method_lower.as_str(),
                    "get" | "post" | "put" | "patch" | "delete"
                ) {
                    continue;
                }
                let Some(op_map) = m_val.as_mapping() else {
                    continue;
                };
                let Some(op_ext) = get_map(op_map, "x-portloom") else {
                    continue;
                };
                let op = parse_path_operation(
                    path_pattern,
                    &method_lower.to_ascii_uppercase(),
                    op_map,
                    op_ext,
                    &shared_params,
                    global_sec,
                    &doc,
                )?;
                doc.path_operations.push(op);
            }
        }
    }

    Ok(doc)
}

fn parse_extension(map: &Mapping) -> Result<Extension, String> {
    let mut ext = Extension {
        version: get_str(map, "version").unwrap_or_default(),
        ..Default::default()
    };

    if let Some(ctx_map) = get_map(map, "context") {
        for (k, v) in ctx_map {
            let (Some(name), Some(slot_map)) = (k.as_str(), v.as_mapping()) else {
                continue;
            };
            let schema = match slot_map.get(YamlValue::String("schema".to_string())) {
                Some(sv) => parse_schema(sv)?,
                None => None,
            };
            ext.context.insert(
                name.to_string(),
                ContextSlot {
                    name: name.to_string(),
                    schema,
                    source: get_str(slot_map, "source").unwrap_or_default(),
                    provider_hook: get_str(slot_map, "providerHook").unwrap_or_default(),
                    required: get_bool(slot_map, "required").unwrap_or(true),
                },
            );
        }
    }

    if let Some(types_map) = get_map(map, "types") {
        for (k, v) in types_map {
            if let Some(name) = k.as_str() {
                if let Some(s) = parse_schema(v)? {
                    ext.types.insert(name.to_string(), s);
                }
            }
        }
    }

    if let Some(tpl_map) = get_map(map, "templates") {
        for (k, v) in tpl_map {
            if let (Some(name), Some(f_map)) = (k.as_str(), v.as_mapping()) {
                ext.templates
                    .insert(name.to_string(), parse_flow(name, f_map)?);
            }
        }
    }

    if let Some(up_map) = get_map(map, "upstreams") {
        for (k, v) in up_map {
            if let (Some(name), Some(um)) = (k.as_str(), v.as_mapping()) {
                let resilience = get_map(um, "resilience")
                    .map(parse_resilience)
                    .transpose()?;
                ext.upstreams.insert(
                    name.to_string(),
                    Upstream {
                        name: name.to_string(),
                        spec: get_str(um, "spec").unwrap_or_default(),
                        auth_profile: get_str(um, "authProfile").unwrap_or_default(),
                        resilience,
                    },
                );
            }
        }
    }

    if let Some(ch_map) = get_map(map, "channels") {
        for (k, v) in ch_map {
            if let (Some(name), Some(cm)) = (k.as_str(), v.as_mapping()) {
                ext.channels.insert(
                    name.to_string(),
                    Channel {
                        name: name.to_string(),
                        kind: get_str(cm, "kind").unwrap_or_default(),
                        envelope: get_str(cm, "envelope")
                            .unwrap_or_else(|| "cloudevents-1.0".to_string()),
                        guaranteed: get_str(cm, "guaranteed")
                            .unwrap_or_else(|| "outbox".to_string()),
                    },
                );
            }
        }
    }

    if let Some(slices_map) = get_map(map, "slices") {
        for (k, v) in slices_map {
            if let (Some(name), Some(sm)) = (k.as_str(), v.as_mapping()) {
                ext.slices.insert(name.to_string(), parse_slice(name, sm)?);
            }
        }
    }

    if let Some(trg_map) = get_map(map, "triggers") {
        ext.triggers = parse_triggers(trg_map)?;
    }

    Ok(ext)
}

fn parse_slice(name: &str, map: &Mapping) -> Result<Slice, String> {
    let key = get_str(map, "key").unwrap_or_else(|| "id".to_string());
    let templates = get_str_vec(map, "templates");
    let model = get_map(map, "model")
        .map(parse_projection)
        .transpose()?
        .unwrap_or_default();

    let mut relational = None;
    let mut document = None;
    let mut http = None;
    if let Some(bind) = get_map(map, "binding") {
        if let Some(rel) = get_map(bind, "relational") {
            relational = Some(parse_relational_binding(rel));
        } else if let Some(doc) = get_map(bind, "document") {
            document = Some(parse_document_binding(doc)?);
        } else if let Some(hb) = get_map(bind, "http") {
            http = Some(parse_http_binding(hb)?);
        }
    }

    let state = get_map(map, "state").map(|st| SliceState {
        field: get_str(st, "field").unwrap_or_default(),
        initial: get_str(st, "initial").unwrap_or_default(),
        terminal: get_str_vec(st, "terminal"),
    });

    let mut flows = IndexMap::new();
    if let Some(flows_map) = get_map(map, "flows") {
        for (fk, fv) in flows_map {
            if let (Some(fname), Some(fm)) = (fk.as_str(), fv.as_mapping()) {
                flows.insert(fname.to_string(), parse_flow(fname, fm)?);
            }
        }
    }

    Ok(Slice {
        name: name.to_string(),
        key,
        templates,
        model,
        relational,
        document,
        http,
        state,
        flows,
    })
}

fn parse_projection(map: &Mapping) -> Result<Projection, String> {
    let mut add_fields = IndexMap::new();
    if let Some(af) = get_map(map, "addFields") {
        for (k, v) in af {
            if let Some(fname) = k.as_str() {
                if let Some(s) = parse_schema(v)? {
                    add_fields.insert(fname.to_string(), s);
                }
            }
        }
    }
    let mut field_map = IndexMap::new();
    if let Some(mm) = get_map(map, "map") {
        for (k, v) in mm {
            if let (Some(target), Some(vm)) = (k.as_str(), v.as_mapping()) {
                let default_value = vm
                    .get(YamlValue::String("defaultValue".to_string()))
                    .map(yaml_to_json);
                field_map.insert(
                    target.to_string(),
                    FieldMapping {
                        target: target.to_string(),
                        from: get_str(vm, "from").unwrap_or_default(),
                        fields: get_str_vec(vm, "fields"),
                        ignore: get_bool(vm, "ignore").unwrap_or(false),
                        default_value,
                        converter_hook: get_str(vm, "converterHook").unwrap_or_default(),
                    },
                );
            }
        }
    }
    Ok(Projection {
        from_schema: get_str(map, "fromSchema").unwrap_or_default(),
        include: get_str_vec(map, "include"),
        exclude: get_str_vec(map, "exclude"),
        add_fields,
        traits: get_str_vec(map, "traits"),
        map: field_map,
    })
}

fn parse_relational_binding(map: &Mapping) -> RelationalBinding {
    let mut optimistic_lock_enabled = true;
    let mut optimistic_lock_column = "version".to_string();
    if let Some(lock_val) = map.get(YamlValue::String("optimisticLock".to_string())) {
        if let Some(b) = lock_val.as_bool() {
            optimistic_lock_enabled = b;
            if !b {
                optimistic_lock_column.clear();
            }
        } else if let Some(s) = lock_val.as_str() {
            if !s.is_empty() {
                optimistic_lock_enabled = true;
                optimistic_lock_column = s.to_string();
            }
        }
    }

    let mut columns = IndexMap::new();
    if let Some(cols) = get_map(map, "columns") {
        for (k, v) in cols {
            if let (Some(name), Some(cm)) = (k.as_str(), v.as_mapping()) {
                columns.insert(
                    name.to_string(),
                    RelationalColumnRule {
                        column: get_str(cm, "column").unwrap_or_default(),
                        references: get_str(cm, "references").unwrap_or_default(),
                        length: get_i64(cm, "length").map(|n| n as i32),
                        precision: get_i64(cm, "precision").map(|n| n as i32),
                        scale: get_i64(cm, "scale").map(|n| n as i32),
                        nullable: get_bool(cm, "nullable"),
                        unique: get_bool(cm, "unique"),
                        converter_hook: get_str(cm, "converterHook").unwrap_or_default(),
                    },
                );
            }
        }
    }

    let mut children = IndexMap::new();
    if let Some(chs) = get_map(map, "children") {
        for (k, v) in chs {
            if let (Some(name), Some(cm)) = (k.as_str(), v.as_mapping()) {
                children.insert(
                    name.to_string(),
                    RelationalChildTable {
                        field_name: name.to_string(),
                        table: get_str(cm, "table").unwrap_or_default(),
                        foreign_key: get_str(cm, "foreignKey").unwrap_or_default(),
                        order_by: get_str(cm, "orderBy").unwrap_or_default(),
                    },
                );
            }
        }
    }

    RelationalBinding {
        table: get_str(map, "table").unwrap_or_default(),
        primary_key: get_str(map, "primaryKey").unwrap_or_else(|| "id".to_string()),
        optimistic_lock_enabled,
        optimistic_lock_column,
        columns,
        children,
    }
}

fn parse_document_binding(map: &Mapping) -> Result<DocumentBinding, String> {
    let projection = get_map(map, "projection")
        .map(parse_projection)
        .transpose()?
        .unwrap_or_default();
    let mut upcasters = IndexMap::new();
    if let Some(um) = get_map(map, "upcasters") {
        for (k, v) in um {
            let ver = k
                .as_i64()
                .map(|n| n as i32)
                .or_else(|| k.as_str().and_then(|s| s.parse::<i32>().ok()));
            if let (Some(ver), Some(val)) = (ver, v.as_str()) {
                upcasters.insert(ver, val.to_string());
            }
        }
    }
    Ok(DocumentBinding {
        collection: get_str(map, "collection").unwrap_or_default(),
        document_id: get_str(map, "documentId").unwrap_or_else(|| "id".to_string()),
        partition_key: get_str(map, "partitionKey").unwrap_or_default(),
        optimistic_lock: get_bool(map, "optimisticLock").unwrap_or(true),
        schema_version: get_i64(map, "schemaVersion").unwrap_or(1) as i32,
        upcasters,
        ttl_field: get_str(map, "ttlField").unwrap_or_default(),
        projection,
    })
}

fn parse_http_binding(map: &Mapping) -> Result<HttpBinding, String> {
    let cache_ttl = match get_str(map, "cacheTtl") {
        Some(raw) if !raw.is_empty() => parse_iso_duration(&raw)?,
        _ => Duration::ZERO,
    };
    let mut ops = IndexMap::new();
    if let Some(ops_map) = get_map(map, "ops") {
        for (k, v) in ops_map {
            if let (Some(name), Some(om)) = (k.as_str(), v.as_mapping()) {
                let request = get_map(om, "request")
                    .map(parse_projection)
                    .transpose()?
                    .unwrap_or_default();
                let response = get_map(om, "response")
                    .map(parse_projection)
                    .transpose()?
                    .unwrap_or_default();
                ops.insert(
                    name.to_string(),
                    HttpOp {
                        name: name.to_string(),
                        operation_id: get_str(om, "operationId").unwrap_or_default(),
                        method: get_str(om, "method")
                            .unwrap_or_default()
                            .to_ascii_uppercase(),
                        path: get_str(om, "path").unwrap_or_default(),
                        idempotency_key_from: get_str(om, "idempotencyKeyFrom")
                            .unwrap_or_default(),
                        request,
                        response,
                    },
                );
            }
        }
    }
    Ok(HttpBinding {
        upstream: get_str(map, "upstream").unwrap_or_default(),
        cache_ttl,
        error_hook: get_str(map, "errorHook").unwrap_or_default(),
        ops,
    })
}

fn parse_flow(name: &str, map: &Mapping) -> Result<FlowDefinition, String> {
    let input = get_map(map, "input")
        .map(parse_projection)
        .transpose()?
        .unwrap_or_default();
    let when = get_map(map, "when")
        .map(|wm| FlowWhen {
            state_in: get_str_vec(wm, "stateIn"),
            guards: get_str_vec(wm, "guards"),
            blocked_reason: get_str(wm, "blockedReason").unwrap_or_default(),
        })
        .unwrap_or_default();
    let mut load = IndexMap::new();
    if let Some(lm) = get_map(map, "load") {
        for (k, v) in lm {
            if let (Some(slot), Some(sm)) = (k.as_str(), v.as_mapping()) {
                load.insert(
                    slot.to_string(),
                    LoadStep {
                        slot: slot.to_string(),
                        call: FlowRef::parse(&get_str(sm, "call").unwrap_or_default()),
                        input_from: get_str(sm, "inputFrom").unwrap_or_default(),
                        required: get_bool(sm, "required").unwrap_or(true),
                    },
                );
            }
        }
    }
    let mut on = IndexMap::new();
    if let Some(on_map) = get_map(map, "on") {
        for (k, v) in on_map {
            if let (Some(branch), Some(bm)) = (k.as_str(), v.as_mapping()) {
                on.insert(branch.to_string(), parse_outcome(bm)?);
            }
        }
    }
    let outcome = get_map(map, "outcome").map(parse_outcome).transpose()?;
    Ok(FlowDefinition {
        name: name.to_string(),
        input,
        when,
        load,
        decide: get_str(map, "decide").unwrap_or_default(),
        on,
        outcome,
        out_override_hook: get_str(map, "outOverrideHook").unwrap_or_default(),
    })
}

fn parse_outcome(map: &Mapping) -> Result<FlowOutcome, String> {
    let commit = get_str(map, "commit")
        .map(|c| CommitMode::parse(&c))
        .unwrap_or(CommitMode::None);
    let mut emit = Vec::new();
    if let Some(seq) = get_seq(map, "emit") {
        for item in seq {
            if let Some(em) = item.as_mapping() {
                let projection = get_map(em, "projection")
                    .map(parse_projection)
                    .transpose()?
                    .unwrap_or_default();
                emit.push(EmitStep {
                    channel: get_str(em, "channel").unwrap_or_default(),
                    event_type: get_str(em, "eventType").unwrap_or_default(),
                    ordering_key_from: get_str(em, "orderingKeyFrom")
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "id".to_string()),
                    projection,
                    projector_hook: get_str(em, "projectorHook").unwrap_or_default(),
                });
            }
        }
    }
    Ok(FlowOutcome {
        to_state: get_str(map, "toState").unwrap_or_default(),
        mutator: get_str(map, "mutator").unwrap_or_default(),
        commit,
        emit,
    })
}

fn parse_triggers(map: &Mapping) -> Result<Triggers, String> {
    let mut triggers = Triggers::default();
    if let Some(msgs) = get_seq(map, "messages") {
        for item in msgs {
            if let Some(mm) = item.as_mapping() {
                let resilience = get_map(mm, "resilience")
                    .map(parse_resilience)
                    .transpose()?;
                let target = get_map(mm, "target")
                    .map(parse_trigger_target)
                    .transpose()?
                    .unwrap_or_default();
                triggers.messages.push(MessageTrigger {
                    id: get_str(mm, "id").unwrap_or_default(),
                    channel: get_str(mm, "channel").unwrap_or_default(),
                    event_type: get_str(mm, "eventType").unwrap_or_default(),
                    idempotent_by: get_str(mm, "idempotentBy")
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "eventId".to_string()),
                    resilience,
                    dead_letter_channel: get_str(mm, "deadLetterChannel").unwrap_or_default(),
                    target,
                });
            }
        }
    }
    if let Some(timers) = get_seq(map, "timers") {
        for item in timers {
            if let Some(tm) = item.as_mapping() {
                let id = get_str(tm, "id").unwrap_or_default();
                let target = get_map(tm, "target")
                    .map(parse_trigger_target)
                    .transpose()?
                    .unwrap_or_default();
                let (after, has_after) = match get_str(tm, "after") {
                    Some(raw) if !raw.is_empty() => {
                        let d = parse_iso_duration(&raw)
                            .map_err(|e| format!("timer {id} after: {e}"))?;
                        (d, true)
                    }
                    _ => (Duration::ZERO, false),
                };
                let repeat = match get_map(tm, "repeat") {
                    Some(rm) => {
                        let every_raw = get_str(rm, "every").unwrap_or_default();
                        let every = parse_iso_duration(&every_raw)
                            .map_err(|e| format!("timer {id} repeat.every: {e}"))?;
                        Some(TimerRepeat {
                            every,
                            max_occurrences: get_i64(rm, "maxOccurrences").map(|n| n as i32),
                        })
                    }
                    None => None,
                };
                triggers.timers.push(TimerTrigger {
                    id,
                    in_states: get_str_vec(tm, "inStates"),
                    after,
                    has_after,
                    at_field: get_str(tm, "atField").unwrap_or_default(),
                    repeat,
                    target,
                });
            }
        }
    }
    Ok(triggers)
}

fn parse_trigger_target(map: &Mapping) -> Result<TriggerTarget, String> {
    let projection = get_map(map, "projection")
        .map(parse_projection)
        .transpose()?
        .unwrap_or_default();
    Ok(TriggerTarget {
        flow: FlowRef::parse(&get_str(map, "flow").unwrap_or_default()),
        key_from: get_str(map, "keyFrom").unwrap_or_default(),
        projection,
    })
}

fn parse_resilience(map: &Mapping) -> Result<ResiliencePolicy, String> {
    let timeout = match get_str(map, "timeout") {
        Some(raw) if !raw.is_empty() => parse_iso_duration(&raw)?,
        _ => Duration::from_secs(2),
    };
    let retry = match get_map(map, "retry") {
        Some(rm) => {
            let max_attempts = get_i64(rm, "maxAttempts").unwrap_or(3).max(1) as usize;
            let backoff = get_str(rm, "backoff")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "exponential-jitter".to_string());
            let initial_delay = match get_str(rm, "initialDelay") {
                Some(raw) if !raw.is_empty() => parse_iso_duration(&raw)?,
                _ => Duration::from_millis(200),
            };
            Some(RetryPolicy {
                max_attempts,
                backoff,
                initial_delay,
            })
        }
        None => None,
    };
    Ok(ResiliencePolicy { timeout, retry })
}

fn parse_schema(val: &YamlValue) -> Result<Option<PortableSchema>, String> {
    let Some(map) = val.as_mapping() else {
        return Ok(None);
    };
    let mut s = PortableSchema {
        reference: get_str(map, "$ref").unwrap_or_default(),
        format: get_str(map, "format").unwrap_or_default(),
        description: get_str(map, "description").unwrap_or_default(),
        enum_values: get_str_vec(map, "enum"),
        minimum: get_f64(map, "minimum"),
        maximum: get_f64(map, "maximum"),
        min_length: get_i64(map, "minLength").map(|n| n.max(0) as usize),
        max_length: get_i64(map, "maxLength").map(|n| n.max(0) as usize),
        min_items: get_i64(map, "minItems").map(|n| n.max(0) as usize),
        max_items: get_i64(map, "maxItems").map(|n| n.max(0) as usize),
        unique_items: get_bool(map, "uniqueItems").unwrap_or(false),
        pattern: get_str(map, "pattern").unwrap_or_default(),
        required: get_str_vec(map, "required"),
        ..Default::default()
    };

    if let Some(t_val) = map.get(YamlValue::String("type".to_string())) {
        if let Some(ts) = t_val.as_str() {
            s.schema_type = ts.to_string();
            if ts == "null" {
                s.nullable = true;
            }
        } else if let Some(seq) = t_val.as_sequence() {
            for elem in seq {
                if let Some(es) = elem.as_str() {
                    if es == "null" {
                        s.nullable = true;
                    } else if s.schema_type.is_empty() {
                        s.schema_type = es.to_string();
                    }
                }
            }
        }
    }

    if let Some(ap_val) = map.get(YamlValue::String("additionalProperties".to_string())) {
        if let Some(b) = ap_val.as_bool() {
            s.additional_properties = AdditionalProperties::Bool(b);
        } else if let Some(sub) = parse_schema(ap_val)? {
            s.additional_properties = AdditionalProperties::Schema(Box::new(sub));
        }
    }

    if let Some(items_val) = map.get(YamlValue::String("items".to_string())) {
        if let Some(sub) = parse_schema(items_val)? {
            s.items = Some(Box::new(sub));
        }
    }

    if let Some(props) = get_map(map, "properties") {
        for (pk, pv) in props {
            if let Some(pname) = pk.as_str() {
                if let Some(ps) = parse_schema(pv)? {
                    s.properties.insert(pname.to_string(), ps);
                }
            }
        }
    }

    if let Some(ext) = get_map(map, "x-portloom") {
        s.from_path = get_str(ext, "from").unwrap_or_default();
        s.converter_hook = get_str(ext, "converterHook").unwrap_or_default();
        if let Some(fm) = get_map(ext, "filter") {
            s.filter = Some(FilterRule {
                field: get_str(fm, "field").unwrap_or_default(),
                op: get_str(fm, "op").unwrap_or_default(),
                predicate_hook: get_str(fm, "predicateHook").unwrap_or_default(),
            });
        }
    }

    Ok(Some(s))
}

fn parse_upstream_file(path: &Path) -> Result<UpstreamDocument, String> {
    let bytes = fs::read(path).map_err(|e| format!("read upstream {}: {e}", path.display()))?;
    let root: YamlValue = serde_yaml::from_slice(&bytes).map_err(|e| e.to_string())?;
    let root_map = root
        .as_mapping()
        .ok_or_else(|| format!("upstream {} must be a mapping", path.display()))?;

    let mut up = UpstreamDocument::default();
    if let Some(paths) = get_map(root_map, "paths") {
        for (pk, pv) in paths {
            let (Some(p), Some(item)) = (pk.as_str(), pv.as_mapping()) else {
                continue;
            };
            for (mk, mv) in item {
                let (Some(m), Some(op_map)) = (mk.as_str(), mv.as_mapping()) else {
                    continue;
                };
                if let Some(op_id) = get_str(op_map, "operationId") {
                    if !op_id.is_empty() {
                        up.operations_by_id.insert(
                            op_id.clone(),
                            UpstreamOperation {
                                operation_id: op_id,
                                method: m.to_ascii_uppercase(),
                                path: p.to_string(),
                            },
                        );
                    }
                }
            }
        }
    }
    if let Some(comp) = get_map(root_map, "components") {
        if let Some(schemas) = get_map(comp, "schemas") {
            for (sk, sv) in schemas {
                if let Some(name) = sk.as_str() {
                    if let Some(s) = parse_schema(sv)? {
                        up.component_schemas.insert(name.to_string(), s);
                    }
                }
            }
        }
    }
    Ok(up)
}

fn parse_path_operation(
    path_pattern: &str,
    method: &str,
    op_map: &Mapping,
    op_ext: &Mapping,
    shared_params: &IndexMap<String, PortableSchema>,
    global_sec: Option<&Vec<YamlValue>>,
    doc: &Document,
) -> Result<PathOperation, String> {
    let key_param = get_str(op_ext, "keyParam")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "id".to_string());
    let max_page_size = get_i64(op_ext, "maxPageSize").unwrap_or(100).max(1) as usize;
    let include_allowed_flows = get_bool(op_ext, "includeAllowedFlows").unwrap_or(false);
    let default_sort = get_map(op_ext, "defaultSort").map(|ds| DefaultSort {
        field: get_str(ds, "field").unwrap_or_default(),
        direction: get_str(ds, "direction")
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_uppercase())
            .unwrap_or_else(|| "ASC".to_string()),
    });

    let mut path_param_schemas = shared_params.clone();
    for (k, v) in parse_path_params(get_seq(op_map, "parameters"))? {
        path_param_schemas.insert(k, v);
    }

    let sec_seq = get_seq(op_map, "security").or(global_sec);
    let mut has_security = false;
    let mut required_scopes = Vec::new();
    if let Some(seq) = sec_seq {
        if !seq.is_empty() {
            has_security = true;
            for req in seq {
                if let Some(rm) = req.as_mapping() {
                    for (_, sv) in rm {
                        if let Some(scopes) = sv.as_sequence() {
                            for sc in scopes {
                                if let Some(s) = sc.as_str() {
                                    required_scopes.push(s.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut request_required = false;
    let mut request_schema_ref = String::new();
    if let Some(rb) = get_map(op_map, "requestBody") {
        request_required = get_bool(rb, "required").unwrap_or(false);
        if let Some(content) = get_map(rb, "content") {
            if let Some(json) = get_map(content, "application/json") {
                if let Some(schema) = get_map(json, "schema") {
                    request_schema_ref = get_str(schema, "$ref").unwrap_or_default();
                }
            }
        }
    }

    let mut success_status = 200u16;
    let mut response_schema_ref = String::new();
    if let Some(responses) = get_map(op_map, "responses") {
        let mut status_entries: Vec<(u16, &Mapping)> = Vec::new();
        for (rk, rv) in responses {
            let code_opt = rk
                .as_str()
                .and_then(|s| s.parse::<u16>().ok())
                .or_else(|| rk.as_u64().map(|n| n as u16));
            if let (Some(code), Some(rm)) = (code_opt, rv.as_mapping()) {
                if (200..300).contains(&code) {
                    status_entries.push((code, rm));
                }
            }
        }
        status_entries.sort_by_key(|(c, _)| *c);
        if let Some((code, sm)) = status_entries.first() {
            success_status = *code;
            if let Some(content) = get_map(sm, "content") {
                if let Some(json) = get_map(content, "application/json") {
                    if let Some(schema) = get_map(json, "schema") {
                        response_schema_ref = get_str(schema, "$ref").unwrap_or_default();
                    }
                }
            }
        }
    }

    let mut search_filter_schemas = IndexMap::new();
    if !request_schema_ref.is_empty() {
        if let Some(req_schema) = doc.resolve_schema_ref(&request_schema_ref) {
            for (k, v) in &req_schema.properties {
                search_filter_schemas.insert(k.clone(), v.clone());
            }
        }
    }

    Ok(PathOperation {
        path: path_pattern.to_string(),
        method: method.to_string(),
        operation_id: get_str(op_map, "operationId").unwrap_or_default(),
        binding: OperationBinding {
            flow: FlowRef::parse(&get_str(op_ext, "flow").unwrap_or_default()),
            key_param,
            max_page_size,
            default_sort,
            include_allowed_flows,
        },
        required_scopes,
        has_security,
        request_schema_ref,
        request_required,
        response_schema_ref,
        success_status,
        path_param_schemas,
        search_filter_schemas,
    })
}

fn parse_path_params(seq: Option<&Vec<YamlValue>>) -> Result<IndexMap<String, PortableSchema>, String> {
    let mut out = IndexMap::new();
    let Some(params) = seq else {
        return Ok(out);
    };
    for p in params {
        let Some(pm) = p.as_mapping() else {
            continue;
        };
        if get_str(pm, "in").as_deref() != Some("path") {
            continue;
        }
        let Some(name) = get_str(pm, "name").filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(sv) = pm.get(YamlValue::String("schema".to_string())) {
            if let Some(schema) = parse_schema(sv)? {
                out.insert(name, schema);
            }
        }
    }
    Ok(out)
}

fn yaml_to_json(v: &YamlValue) -> serde_json::Value {
    match v {
        YamlValue::Null => serde_json::Value::Null,
        YamlValue::Bool(b) => serde_json::Value::Bool(*b),
        YamlValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                serde_json::Value::from(i)
            } else if let Some(u) = n.as_u64() {
                serde_json::Value::from(u)
            } else if let Some(f) = n.as_f64() {
                serde_json::Number::from_f64(f)
                    .map(serde_json::Value::Number)
                    .unwrap_or(serde_json::Value::Null)
            } else {
                serde_json::Value::Null
            }
        }
        YamlValue::String(s) => serde_json::Value::String(s.clone()),
        YamlValue::Sequence(seq) => {
            serde_json::Value::Array(seq.iter().map(yaml_to_json).collect())
        }
        YamlValue::Mapping(map) => {
            let mut out = serde_json::Map::new();
            for (k, val) in map {
                let key = match k {
                    YamlValue::String(s) => s.clone(),
                    other => serde_yaml::to_string(other)
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                };
                out.insert(key, yaml_to_json(val));
            }
            serde_json::Value::Object(out)
        }
        YamlValue::Tagged(tagged) => yaml_to_json(&tagged.value),
    }
}

fn get_map<'a>(map: &'a Mapping, key: &str) -> Option<&'a Mapping> {
    map.get(YamlValue::String(key.to_string()))
        .and_then(|v| v.as_mapping())
}

fn get_seq<'a>(map: &'a Mapping, key: &str) -> Option<&'a Vec<YamlValue>> {
    map.get(YamlValue::String(key.to_string()))
        .and_then(|v| v.as_sequence())
}

fn get_str(map: &Mapping, key: &str) -> Option<String> {
    match map.get(YamlValue::String(key.to_string()))? {
        YamlValue::Null => None,
        YamlValue::String(s) => Some(s.clone()),
        YamlValue::Number(n) => Some(n.to_string()),
        YamlValue::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn get_bool(map: &Mapping, key: &str) -> Option<bool> {
    map.get(YamlValue::String(key.to_string()))
        .and_then(|v| v.as_bool())
}

fn get_i64(map: &Mapping, key: &str) -> Option<i64> {
    map.get(YamlValue::String(key.to_string()))
        .and_then(|v| v.as_i64())
}

fn get_f64(map: &Mapping, key: &str) -> Option<f64> {
    map.get(YamlValue::String(key.to_string()))
        .and_then(|v| v.as_f64())
}

fn get_str_vec(map: &Mapping, key: &str) -> Vec<String> {
    let Some(seq) = get_seq(map, key) else {
        return Vec::new();
    };
    seq.iter()
        .filter_map(|elem| match elem {
            YamlValue::String(s) => Some(s.clone()),
            YamlValue::Number(n) => Some(n.to_string()),
            YamlValue::Bool(b) => Some(b.to_string()),
            _ => None,
        })
        .collect()
}
