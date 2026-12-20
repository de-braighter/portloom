use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};

use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::core::{
    EventEnvelope, FilterComparison, FilterOp, OutboxMessage, ScheduledTimer, SearchRequest,
    SearchResponse, Versioned,
};
use crate::errors::ProblemError;
use crate::runtime::mapper::{read_path, value_to_display_string};
use crate::runtime::ports::{
    BoxFuture, InboxStore, OutboxStore, PersistencePort, TimerStore, TxHandle,
};

#[derive(Default)]
struct MemoryState {
    slices: HashMap<String, HashMap<String, Versioned>>,
    outbox: Vec<(OutboxMessage, bool, String)>,
    inbox: HashSet<(String, String)>,
    timers: HashMap<String, ScheduledTimer>,
}

/// Pure-Rust in-memory store for standalone demo mode (`-db-driver memory` / `sqlite`)
/// and fast unit tests without any C or external database dependency.
#[derive(Clone, Default)]
pub struct MemoryStore {
    state: Arc<RwLock<MemoryState>>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&self) {
        if let Ok(mut s) = self.state.write() {
            s.slices.clear();
            s.outbox.clear();
            s.inbox.clear();
            s.timers.clear();
        }
    }

    pub fn persistence(&self, slice_name: &str, primary_key: &str) -> Arc<dyn PersistencePort> {
        Arc::new(MemoryPersistenceAdapter {
            store: self.clone(),
            slice_name: slice_name.to_string(),
            primary_key: primary_key.to_string(),
        })
    }
}

struct MemoryPersistenceAdapter {
    store: MemoryStore,
    slice_name: String,
    primary_key: String,
}

impl PersistencePort for MemoryPersistenceAdapter {
    fn insert<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>> {
        Box::pin(async move {
            let id = entity
                .get(&self.primary_key)
                .map(value_to_display_string)
                .unwrap_or_default();
            let ver = Versioned {
                value: entity.clone(),
                version: 0,
            };
            let mut st = self
                .store
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            st.slices
                .entry(self.slice_name.clone())
                .or_default()
                .insert(id, ver.clone());
            Ok(ver)
        })
    }

    fn read_versioned<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        id: &'a str,
    ) -> BoxFuture<'a, Result<Option<Versioned>, ProblemError>> {
        Box::pin(async move {
            let st = self
                .store
                .state
                .read()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            Ok(st
                .slices
                .get(&self.slice_name)
                .and_then(|m| m.get(id).cloned()))
        })
    }

    fn update_versioned<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
        expected_version: i64,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>> {
        Box::pin(async move {
            let id = entity
                .get(&self.primary_key)
                .map(value_to_display_string)
                .unwrap_or_default();
            let mut st = self
                .store
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            let map = st.slices.entry(self.slice_name.clone()).or_default();
            let existing = map.get(&id).cloned();
            let Some(curr) = existing else {
                return Err(ProblemError::optimistic_lock(
                    &self.slice_name,
                    &id,
                    expected_version,
                    -1,
                ));
            };
            if curr.version != expected_version {
                return Err(ProblemError::optimistic_lock(
                    &self.slice_name,
                    &id,
                    expected_version,
                    curr.version,
                ));
            }
            let updated = Versioned {
                value: entity.clone(),
                version: curr.version + 1,
            };
            map.insert(id, updated.clone());
            Ok(updated)
        })
    }

    fn upsert<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>> {
        Box::pin(async move {
            let id = entity
                .get(&self.primary_key)
                .map(value_to_display_string)
                .unwrap_or_default();
            if let Some(existing) = self.read_versioned(tx, &id).await? {
                self.update_versioned(tx, entity, existing.version).await
            } else {
                self.insert(tx, entity).await
            }
        })
    }

    fn delete<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        id: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut st = self
                .store
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            if let Some(m) = st.slices.get_mut(&self.slice_name) {
                m.remove(id);
            }
            Ok(())
        })
    }

    fn search<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        req: &'a SearchRequest,
    ) -> BoxFuture<'a, Result<SearchResponse, ProblemError>> {
        Box::pin(async move {
            let st = self
                .store
                .state
                .read()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            let mut matched: Vec<Versioned> = st
                .slices
                .get(&self.slice_name)
                .map(|m| {
                    m.values()
                        .filter(|v| matches_filters(&v.value, &req.filters))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();

            if let Some(sc) = req.sort.first() {
                let desc = sc.direction.eq_ignore_ascii_case("DESC");
                matched.sort_by(|a, b| {
                    let av = a
                        .value
                        .get(&sc.field)
                        .map(value_to_display_string)
                        .unwrap_or_default();
                    let bv = b
                        .value
                        .get(&sc.field)
                        .map(value_to_display_string)
                        .unwrap_or_default();
                    let ord = av.cmp(&bv);
                    if desc {
                        ord.reverse()
                    } else {
                        ord
                    }
                });
            }

            let total = matched.len() as i64;
            let start = req.page.saturating_mul(req.size).min(matched.len());
            let end = start.saturating_add(req.size).min(matched.len());
            Ok(SearchResponse {
                items: matched[start..end].to_vec(),
                page: req.page,
                size: req.size,
                total_elements: total,
            })
        })
    }
}

fn matches_filters(entity: &Map<String, Value>, filters: &[FilterComparison]) -> bool {
    for f in filters {
        if let Some((arr_field, child_field)) = f.field.split_once('.') {
            let Some(Value::Array(items)) = entity.get(arr_field) else {
                return false;
            };
            let any_match = items.iter().any(|it| {
                it.as_object()
                    .and_then(|m| m.get(child_field))
                    .is_some_and(|v| compare_filter_value(v, &f.op, &f.value))
            });
            if !any_match {
                return false;
            }
            continue;
        }
        let actual = read_path(entity, &f.field).unwrap_or(&Value::Null);
        if !compare_filter_value(actual, &f.op, &f.value) {
            return false;
        }
    }
    true
}

fn compare_filter_value(actual: &Value, op: &FilterOp, expected: &Value) -> bool {
    match op {
        FilterOp::Eq => value_to_display_string(actual) == value_to_display_string(expected),
        FilterOp::Neq => value_to_display_string(actual) != value_to_display_string(expected),
        FilterOp::Contains => {
            value_to_display_string(actual).contains(&value_to_display_string(expected))
        }
        FilterOp::ContainsIgnoreCase => value_to_display_string(actual)
            .to_lowercase()
            .contains(&value_to_display_string(expected).to_lowercase()),
        FilterOp::StartsWith => {
            value_to_display_string(actual).starts_with(&value_to_display_string(expected))
        }
        FilterOp::IsNull => {
            let want = expected.is_null()
                || value_to_display_string(expected).eq_ignore_ascii_case("true");
            if want {
                actual.is_null()
            } else {
                !actual.is_null()
            }
        }
        FilterOp::In => expected
            .as_array()
            .is_some_and(|arr| {
                arr.iter()
                    .any(|it| value_to_display_string(it) == value_to_display_string(actual))
            }),
        _ => true,
    }
}

impl OutboxStore for MemoryStore {
    fn append<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        env: &'a EventEnvelope,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            st.outbox.push((
                OutboxMessage {
                    envelope: env.clone(),
                    published: false,
                    attempts: 0,
                },
                false,
                String::new(),
            ));
            Ok(())
        })
    }

    fn append_dead_letter<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        dlq_channel: &'a str,
        env: &'a EventEnvelope,
        reason: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut dlq_env = env.clone();
            dlq_env.event_id = format!("{}:dlq:{}", env.event_id, Uuid::new_v4());
            dlq_env.channel = dlq_channel.to_string();
            let mut st = self
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            st.outbox.push((
                OutboxMessage {
                    envelope: dlq_env,
                    published: false,
                    attempts: 0,
                },
                true,
                reason.to_string(),
            ));
            Ok(())
        })
    }

    fn pending<'a>(&'a self) -> BoxFuture<'a, Result<Vec<OutboxMessage>, ProblemError>> {
        Box::pin(async move {
            let st = self
                .state
                .read()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            Ok(st
                .outbox
                .iter()
                .filter(|(m, dlq, _)| !*dlq && !m.published)
                .map(|(m, _, _)| m.clone())
                .collect())
        })
    }

    fn mark_published<'a>(
        &'a self,
        event_id: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            for (m, _, _) in &mut st.outbox {
                if m.envelope.event_id == event_id {
                    m.published = true;
                    m.attempts += 1;
                }
            }
            Ok(())
        })
    }

    fn all_events<'a>(&'a self) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>> {
        Box::pin(async move {
            let st = self
                .state
                .read()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            Ok(st
                .outbox
                .iter()
                .filter(|(_, dlq, _)| !*dlq)
                .map(|(m, _, _)| m.envelope.clone())
                .collect())
        })
    }

    fn events_on_channel<'a>(
        &'a self,
        channel: &'a str,
    ) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>> {
        Box::pin(async move {
            let st = self
                .state
                .read()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            Ok(st
                .outbox
                .iter()
                .filter(|(m, dlq, _)| !*dlq && m.envelope.channel == channel)
                .map(|(m, _, _)| m.envelope.clone())
                .collect())
        })
    }

    fn dead_letters<'a>(
        &'a self,
        channel: &'a str,
    ) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>> {
        Box::pin(async move {
            let st = self
                .state
                .read()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            Ok(st
                .outbox
                .iter()
                .filter(|(m, dlq, _)| *dlq && m.envelope.channel == channel)
                .map(|(m, _, _)| m.envelope.clone())
                .collect())
        })
    }
}

impl InboxStore for MemoryStore {
    fn mark_if_absent<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        subscription_id: &'a str,
        idempotency_key: &'a str,
    ) -> BoxFuture<'a, Result<bool, ProblemError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            Ok(st
                .inbox
                .insert((subscription_id.to_string(), idempotency_key.to_string())))
        })
    }
}

impl TimerStore for MemoryStore {
    fn arm<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        timer: &'a ScheduledTimer,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            st.timers.insert(timer.timer_id.clone(), timer.clone());
            Ok(())
        })
    }

    fn cancel_timers_leaving_state<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        slice_name: &'a str,
        aggregate_id: &'a str,
        new_state: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            for t in st.timers.values_mut() {
                if t.is_active()
                    && t.slice_name == slice_name
                    && t.aggregate_id == aggregate_id
                    && !t.in_states.iter().any(|s| s == new_state)
                {
                    t.cancelled = true;
                }
            }
            Ok(())
        })
    }

    fn find_due<'a>(
        &'a self,
        now: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<Vec<ScheduledTimer>, ProblemError>> {
        Box::pin(async move {
            let st = self
                .state
                .read()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            let mut out: Vec<ScheduledTimer> = st
                .timers
                .values()
                .filter(|t| t.is_active() && t.due_at <= now)
                .cloned()
                .collect();
            out.sort_by(|a, b| a.due_at.cmp(&b.due_at).then_with(|| a.timer_id.cmp(&b.timer_id)));
            Ok(out)
        })
    }

    fn update<'a>(
        &'a self,
        _tx: Option<&'a dyn TxHandle>,
        timer: &'a ScheduledTimer,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .write()
                .map_err(|_| ProblemError::internal("memory store poisoned"))?;
            st.timers.insert(timer.timer_id.clone(), timer.clone());
            Ok(())
        })
    }
}
