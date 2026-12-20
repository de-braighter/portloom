use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use chrono::SecondsFormat;
use serde_json::{json, Map, Value};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::core::EventEnvelope;
use crate::httpserver::json_response;
use crate::runtime::dispatchers::{SubscriptionDispatcher, TimerDispatcher};
use crate::runtime::ports::{Clock, MutableControlClock};
use crate::runtime::Engine;
use crate::spec::parse_iso_duration;

pub type ResetFn = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> + Send + Sync>;

struct ControlInner {
    drained_outbox: HashSet<String>,
    drained_dlq: HashSet<String>,
    seen_inject_keys: HashSet<String>,
}

#[derive(Clone)]
struct ControlState {
    inner: Arc<Mutex<ControlInner>>,
    engine: Arc<Engine>,
    clock: MutableControlClock,
    sub_dispatcher: Arc<SubscriptionDispatcher>,
    timer_dispatcher: Arc<TimerDispatcher>,
    reset_fn: ResetFn,
}

/// Builds the isolated `/__portloom/*` Test-Control router (never mounted on the public port).
pub fn build_test_control_router(
    engine: Arc<Engine>,
    clock: MutableControlClock,
    reset_fn: ResetFn,
) -> Router {
    let state = ControlState {
        inner: Arc::new(Mutex::new(ControlInner {
            drained_outbox: HashSet::new(),
            drained_dlq: HashSet::new(),
            seen_inject_keys: HashSet::new(),
        })),
        sub_dispatcher: Arc::new(SubscriptionDispatcher::new(Arc::clone(&engine))),
        timer_dispatcher: Arc::new(TimerDispatcher::new(Arc::clone(&engine))),
        engine,
        clock,
        reset_fn,
    };

    Router::new()
        .route("/__portloom/clock/advance", post(handle_clock_advance))
        .route("/__portloom/channels/inject", post(handle_channel_inject))
        .route("/__portloom/channels/drain", post(handle_channel_drain))
        .route("/__portloom/reset", post(handle_reset))
        .with_state(state)
}

async fn handle_clock_advance(State(st): State<ControlState>, req: Request) -> Response {
    let mut inner = st.inner.lock().await;
    if let Err(err) = relay_outbox_to_quiescence(&st, &mut inner).await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": err }),
            None,
        );
    }
    let body = match read_body_map(req).await {
        Ok(b) => b,
        Err(err) => {
            return json_response(StatusCode::BAD_REQUEST, json!({ "error": err }), None);
        }
    };
    let raw_duration = body
        .get("duration")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if raw_duration.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Missing 'duration' ISO-8601 string" }),
            None,
        );
    }
    let delta_std = match parse_iso_duration(raw_duration) {
        Ok(d) => d,
        Err(err) => {
            return json_response(StatusCode::BAD_REQUEST, json!({ "error": err }), None);
        }
    };
    let delta = match chrono::Duration::from_std(delta_std) {
        Ok(d) => d,
        Err(e) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": format!("duration overflow: {e}") }),
                None,
            );
        }
    };

    let target = st.clock.now() + delta;
    let mut fired_timers = Vec::new();
    if let Some(timers) = &st.engine.timers {
        for _ in 0..256 {
            let due = match timers.find_due(target).await {
                Ok(d) => d,
                Err(e) => {
                    return json_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": e.to_string() }),
                        None,
                    );
                }
            };
            if due.is_empty() {
                break;
            }
            let earliest = due.iter().map(|t| t.due_at).min().unwrap_or(target);
            st.clock.set(earliest);
            match st.timer_dispatcher.fire_due_timers(earliest).await {
                Ok(fired) => fired_timers.extend(fired),
                Err(e) => {
                    return json_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": e.to_string() }),
                        None,
                    );
                }
            }
            if let Err(err) = relay_outbox_to_quiescence(&st, &mut inner).await {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": err }),
                    None,
                );
            }
        }
    }
    st.clock.set(target);
    if let Err(err) = relay_outbox_to_quiescence(&st, &mut inner).await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": err }),
            None,
        );
    }

    json_response(
        StatusCode::OK,
        json!({
            "now": st.clock.now().to_rfc3339_opts(SecondsFormat::AutoSi, true),
            "firedTimers": fired_timers,
        }),
        None,
    )
}

async fn handle_channel_inject(State(st): State<ControlState>, req: Request) -> Response {
    let mut inner = st.inner.lock().await;
    if let Err(err) = relay_outbox_to_quiescence(&st, &mut inner).await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": err }),
            None,
        );
    }
    let body = match read_body_map(req).await {
        Ok(b) => b,
        Err(err) => {
            return json_response(StatusCode::BAD_REQUEST, json!({ "error": err }), None);
        }
    };
    let channel = body
        .get("channel")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let event_type = body
        .get("eventType")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if channel.is_empty() || event_type.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Fields 'channel' and 'eventType' are required" }),
            None,
        );
    }
    let event_id = body
        .get("eventId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let payload = body
        .get("payload")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let dedupe_key = format!("{channel}::{event_type}::{event_id}");
    let already_seen = !inner.seen_inject_keys.insert(dedupe_key);

    let ordering_key = payload
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| event_id.clone());

    let env = EventEnvelope {
        event_id,
        event_type,
        channel,
        ordering_key,
        correlation_id: Uuid::new_v4().to_string(),
        traceparent: String::new(),
        occurred_at: st.clock.now(),
        payload,
    };

    let handled = match st.sub_dispatcher.dispatch(&env).await {
        Ok(n) => n,
        Err(e) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": e.to_string() }),
                None,
            );
        }
    };
    if let Err(err) = relay_outbox_to_quiescence(&st, &mut inner).await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": err }),
            None,
        );
    }
    json_response(
        StatusCode::OK,
        json!({
            "accepted": true,
            "deduplicated": already_seen || handled == 0,
            "handled": handled,
        }),
        None,
    )
}

async fn handle_channel_drain(State(st): State<ControlState>, req: Request) -> Response {
    let mut inner = st.inner.lock().await;
    if let Err(err) = relay_outbox_to_quiescence(&st, &mut inner).await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": err }),
            None,
        );
    }
    let body = match read_body_map(req).await {
        Ok(b) => b,
        Err(err) => {
            return json_response(StatusCode::BAD_REQUEST, json!({ "error": err }), None);
        }
    };
    let filter_channel = body
        .get("channel")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let mut drained_messages = Vec::new();
    let mut drained_dlq = Vec::new();
    if let Some(outbox) = &st.engine.outbox {
        let candidates = if filter_channel.is_empty() {
            outbox.all_events().await
        } else {
            outbox.events_on_channel(&filter_channel).await
        };
        let candidates = match candidates {
            Ok(c) => c,
            Err(e) => {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": e.to_string() }),
                    None,
                );
            }
        };
        for env in candidates {
            if inner.drained_outbox.insert(env.event_id.clone()) {
                drained_messages.push(to_wire_message(&st.engine, &env));
            }
        }
        for ch_name in resolve_channels(&st.engine, &filter_channel) {
            let dlqs = match outbox.dead_letters(&ch_name).await {
                Ok(d) => d,
                Err(e) => {
                    return json_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": e.to_string() }),
                        None,
                    );
                }
            };
            for env in dlqs {
                if inner.drained_dlq.insert(env.event_id.clone()) {
                    drained_dlq.push(to_wire_message(&st.engine, &env));
                }
            }
        }
    }

    json_response(
        StatusCode::OK,
        json!({
            "messages": drained_messages,
            "deadLetters": drained_dlq,
        }),
        None,
    )
}

async fn handle_reset(State(st): State<ControlState>, req: Request) -> Response {
    let _ = read_body_map(req).await;
    let mut inner = st.inner.lock().await;
    if let Err(err) = (st.reset_fn)().await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": err }),
            None,
        );
    }
    st.clock.reset();
    inner.drained_outbox.clear();
    inner.drained_dlq.clear();
    inner.seen_inject_keys.clear();
    json_response(StatusCode::OK, json!({ "reset": true }), None)
}

async fn relay_outbox_to_quiescence(
    st: &ControlState,
    inner: &mut ControlInner,
) -> Result<(), String> {
    let Some(outbox) = &st.engine.outbox else {
        return Ok(());
    };
    for _ in 0..64 {
        let pending = outbox.pending().await.map_err(|e| e.to_string())?;
        if pending.is_empty() {
            return Ok(());
        }
        for msg in pending {
            outbox
                .mark_published(&msg.envelope.event_id)
                .await
                .map_err(|e| e.to_string())?;
            let key = format!(
                "{}::{}::{}",
                msg.envelope.channel, msg.envelope.event_type, msg.envelope.event_id
            );
            inner.seen_inject_keys.insert(key);
            st.sub_dispatcher
                .dispatch(&msg.envelope)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn resolve_channels(engine: &Engine, filter_channel: &str) -> Vec<String> {
    if !filter_channel.is_empty() {
        return vec![filter_channel.to_string()];
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for name in engine.doc.extension.channels.keys() {
        if seen.insert(name.clone()) {
            out.push(name.clone());
        }
    }
    for mt in &engine.doc.extension.triggers.messages {
        if !mt.dead_letter_channel.is_empty() && seen.insert(mt.dead_letter_channel.clone()) {
            out.push(mt.dead_letter_channel.clone());
        }
    }
    out
}

fn to_wire_message(engine: &Engine, env: &EventEnvelope) -> Value {
    let envelope_format = engine
        .doc
        .extension
        .channels
        .get(&env.channel)
        .map(|c| c.envelope.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("cloudevents-1.0");
    let occurred = env.occurred_at.to_rfc3339_opts(SecondsFormat::AutoSi, true);
    let mut cloud = Map::new();
    if envelope_format == "cloudevents-1.0" {
        cloud.insert("specversion".to_string(), Value::String("1.0".to_string()));
        cloud.insert("id".to_string(), Value::String(env.event_id.clone()));
        cloud.insert("type".to_string(), Value::String(env.event_type.clone()));
        cloud.insert(
            "source".to_string(),
            Value::String(format!("urn:portloom:channel:{}", env.channel)),
        );
        cloud.insert("time".to_string(), Value::String(occurred.clone()));
        if !env.ordering_key.is_empty() {
            cloud.insert(
                "partitionkey".to_string(),
                Value::String(env.ordering_key.clone()),
            );
        }
    }
    json!({
        "eventId": env.event_id,
        "channel": env.channel,
        "eventType": env.event_type,
        "orderingKey": env.ordering_key,
        "occurredAt": occurred,
        "envelope": cloud,
        "payload": env.payload,
    })
}

async fn read_body_map(req: Request) -> Result<Map<String, Value>, String> {
    let bytes = to_bytes(req.into_body(), 10 * 1024 * 1024)
        .await
        .map_err(|e| e.to_string())?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Map::new());
    }
    let val: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok(val.as_object().cloned().unwrap_or_default())
}
