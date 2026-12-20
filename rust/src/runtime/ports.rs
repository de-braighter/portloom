use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, RwLock};

use chrono::{DateTime, SubsecRound, Utc};
use serde_json::{Map, Value};

use crate::core::{
    EventEnvelope, ExecutionContext, OutboxMessage, ScheduledTimer, SearchRequest, SearchResponse,
    Versioned,
};
use crate::errors::ProblemError;
use crate::spec::{HttpBinding, HttpOp};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Supplies UTC timestamps to the flow kernel and test-control server.
pub trait Clock: Send + Sync {
    fn now(&self) -> DateTime<Utc>;
}

pub struct RealClock;

impl Clock for RealClock {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }
}

/// Deterministic clock controlled exclusively by `/__portloom/clock/advance`.
#[derive(Clone)]
pub struct MutableControlClock {
    now: Arc<RwLock<DateTime<Utc>>>,
}

impl MutableControlClock {
    pub fn new() -> Self {
        let base = Utc::now().trunc_subsecs(3);
        Self {
            now: Arc::new(RwLock::new(base)),
        }
    }

    pub fn set(&self, t: DateTime<Utc>) {
        if let Ok(mut guard) = self.now.write() {
            *guard = t;
        }
    }

    pub fn reset(&self) {
        self.set(Utc::now().trunc_subsecs(3));
    }
}

impl Default for MutableControlClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for MutableControlClock {
    fn now(&self) -> DateTime<Utc> {
        self.now.read().map(|g| *g).unwrap_or_else(|_| Utc::now())
    }
}

/// Opaque transaction handle carried across persistence, outbox, inbox, and timer operations.
pub trait TxHandle: Send + Sync + std::any::Any {
    fn as_any(&self) -> &dyn std::any::Any;
}

/// Abstracts aggregate CRUD and search operations for a local slice.
pub trait PersistencePort: Send + Sync {
    fn insert<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>>;

    fn read_versioned<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        id: &'a str,
    ) -> BoxFuture<'a, Result<Option<Versioned>, ProblemError>>;

    fn update_versioned<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
        expected_version: i64,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>>;

    fn upsert<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>>;

    fn delete<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        id: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>>;

    fn search<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        req: &'a SearchRequest,
    ) -> BoxFuture<'a, Result<SearchResponse, ProblemError>>;
}

/// Persists transactional domain events and dead letters.
pub trait OutboxStore: Send + Sync {
    fn append<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        env: &'a EventEnvelope,
    ) -> BoxFuture<'a, Result<(), ProblemError>>;

    fn append_dead_letter<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        dlq_channel: &'a str,
        env: &'a EventEnvelope,
        reason: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>>;

    fn pending<'a>(&'a self) -> BoxFuture<'a, Result<Vec<OutboxMessage>, ProblemError>>;

    fn mark_published<'a>(
        &'a self,
        event_id: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>>;

    fn all_events<'a>(&'a self) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>>;

    fn events_on_channel<'a>(
        &'a self,
        channel: &'a str,
    ) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>>;

    fn dead_letters<'a>(
        &'a self,
        channel: &'a str,
    ) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>>;
}

/// Deduplicates inbound asynchronous messages.
pub trait InboxStore: Send + Sync {
    fn mark_if_absent<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        subscription_id: &'a str,
        idempotency_key: &'a str,
    ) -> BoxFuture<'a, Result<bool, ProblemError>>;
}

/// Persists transactional FSM state timers.
pub trait TimerStore: Send + Sync {
    fn arm<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        timer: &'a ScheduledTimer,
    ) -> BoxFuture<'a, Result<(), ProblemError>>;

    fn cancel_timers_leaving_state<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        slice_name: &'a str,
        aggregate_id: &'a str,
        new_state: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>>;

    fn find_due<'a>(
        &'a self,
        now: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<Vec<ScheduledTimer>, ProblemError>>;

    fn update<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        timer: &'a ScheduledTimer,
    ) -> BoxFuture<'a, Result<(), ProblemError>>;
}

/// Executes aggregate, outbox, inbox, and timer mutations inside one atomic transaction.
pub trait UnitOfWork: Send + Sync {
    fn begin<'a>(&'a self) -> BoxFuture<'a, Result<Box<dyn TxHandle>, ProblemError>>;
    fn commit<'a>(&'a self, tx: Box<dyn TxHandle>) -> BoxFuture<'a, Result<(), ProblemError>>;
    fn rollback<'a>(&'a self, tx: Box<dyn TxHandle>) -> BoxFuture<'a, Result<(), ProblemError>>;
}

/// Payload passed to / returned from outbound HTTP bindings.
#[derive(Debug, Clone)]
pub enum BindingRequest<'a> {
    Json(&'a Value),
    Search(&'a SearchRequest),
    None,
}

#[derive(Debug, Clone)]
pub enum BindingResponse {
    Json(Value),
    Search(SearchResponse),
    Empty,
}

/// Invokes outbound HTTP bindings declared in `slice.binding.http`.
pub trait HttpBindingInvoker: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    fn invoke<'a>(
        &'a self,
        slice_name: &'a str,
        flow_name: &'a str,
        binding: &'a HttpBinding,
        op: &'a HttpOp,
        key: &'a str,
        request: BindingRequest<'a>,
        idempotency_key: &'a str,
        exec_ctx: &'a ExecutionContext,
    ) -> BoxFuture<'a, Result<Option<BindingResponse>, ProblemError>>;
}
