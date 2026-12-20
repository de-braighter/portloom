pub mod duration;
pub mod parser;
pub mod sanitize;

use std::time::Duration;

use indexmap::IndexMap;
use serde_json::Value;

pub use duration::{format_iso_duration, parse_iso_duration};
pub use parser::{parse_bytes, parse_file};
pub use sanitize::{sanitize, sanitized_json};

/// Parsed OpenAPI 3.1 contract together with its `x-portloom` v1.0 extension,
/// resolved upstream OpenAPI specs, and the raw JSON document tree.
#[derive(Debug, Clone)]
pub struct Document {
    pub openapi: String,
    pub title: String,
    pub version: String,
    pub extension: Extension,
    pub component_schemas: IndexMap<String, PortableSchema>,
    pub path_operations: Vec<PathOperation>,
    pub upstream_documents: IndexMap<String, UpstreamDocument>,
    pub raw: Value,
}

impl Document {
    /// Resolves `"#/components/schemas/<name>"`, `"#/x-portloom/types/<name>"`,
    /// bare component schema names, or `"<upstream>:<schemaName>"`.
    pub fn resolve_schema_ref(&self, reference: &str) -> Option<&PortableSchema> {
        if reference.is_empty() {
            return None;
        }
        if let Some(name) = reference.strip_prefix("#/components/schemas/") {
            return self.component_schemas.get(name);
        }
        if let Some(name) = reference.strip_prefix("#/x-portloom/types/") {
            return self.extension.types.get(name);
        }
        if let Some((up_name, schema_name)) = reference.split_once(':') {
            if !up_name.is_empty() {
                return self
                    .upstream_documents
                    .get(up_name)
                    .and_then(|u| u.component_schemas.get(schema_name));
            }
        }
        self.component_schemas
            .get(reference)
            .or_else(|| self.extension.types.get(reference))
    }
}

/// Language-neutral JSON Schema Draft 2020-12 subset.
#[derive(Debug, Clone, Default)]
pub struct PortableSchema {
    pub reference: String,
    pub schema_type: String,
    pub nullable: bool,
    pub format: String,
    pub description: String,
    pub enum_values: Vec<String>,
    pub minimum: Option<f64>,
    pub maximum: Option<f64>,
    pub min_length: Option<usize>,
    pub max_length: Option<usize>,
    pub min_items: Option<usize>,
    pub max_items: Option<usize>,
    pub unique_items: bool,
    pub pattern: String,
    pub items: Option<Box<PortableSchema>>,
    pub required: Vec<String>,
    pub additional_properties: AdditionalProperties,
    pub properties: IndexMap<String, PortableSchema>,
    pub from_path: String,
    pub converter_hook: String,
    pub filter: Option<FilterRule>,
}

impl PortableSchema {
    pub fn effective_type(&self) -> &str {
        if !self.schema_type.is_empty() {
            return &self.schema_type;
        }
        if !self.properties.is_empty() {
            return "object";
        }
        ""
    }
}

#[derive(Debug, Clone, Default)]
pub enum AdditionalProperties {
    #[default]
    Unset,
    Bool(bool),
    Schema(Box<PortableSchema>),
}

#[derive(Debug, Clone, Default)]
pub struct FilterRule {
    pub field: String,
    pub op: String,
    pub predicate_hook: String,
}

#[derive(Debug, Clone, Default)]
pub struct Extension {
    pub version: String,
    pub context: IndexMap<String, ContextSlot>,
    pub types: IndexMap<String, PortableSchema>,
    pub templates: IndexMap<String, FlowDefinition>,
    pub upstreams: IndexMap<String, Upstream>,
    pub channels: IndexMap<String, Channel>,
    pub slices: IndexMap<String, Slice>,
    pub triggers: Triggers,
}

#[derive(Debug, Clone)]
pub struct ContextSlot {
    pub name: String,
    pub schema: Option<PortableSchema>,
    pub source: String,
    pub provider_hook: String,
    pub required: bool,
}

#[derive(Debug, Clone)]
pub struct Upstream {
    pub name: String,
    pub spec: String,
    pub auth_profile: String,
    pub resilience: Option<ResiliencePolicy>,
}

#[derive(Debug, Clone)]
pub struct ResiliencePolicy {
    pub timeout: Duration,
    pub retry: Option<RetryPolicy>,
}

#[derive(Debug, Clone)]
pub struct RetryPolicy {
    pub max_attempts: usize,
    pub backoff: String,
    pub initial_delay: Duration,
}

#[derive(Debug, Clone)]
pub struct Channel {
    pub name: String,
    pub kind: String,
    pub envelope: String,
    pub guaranteed: String,
}

#[derive(Debug, Clone, Default)]
pub struct Projection {
    pub from_schema: String,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub add_fields: IndexMap<String, PortableSchema>,
    pub traits: Vec<String>,
    pub map: IndexMap<String, FieldMapping>,
}

impl Projection {
    pub fn is_upstream_schema_ref(&self) -> bool {
        self.from_schema.contains(':') && !self.from_schema.starts_with("#/")
    }

    pub fn upstream_name(&self) -> &str {
        self.from_schema
            .split_once(':')
            .map(|(u, _)| u)
            .unwrap_or("")
    }

    pub fn upstream_schema_name(&self) -> &str {
        self.from_schema
            .split_once(':')
            .map(|(_, s)| s)
            .unwrap_or(&self.from_schema)
    }
}

#[derive(Debug, Clone, Default)]
pub struct FieldMapping {
    pub target: String,
    pub from: String,
    pub fields: Vec<String>,
    pub ignore: bool,
    pub default_value: Option<Value>,
    pub converter_hook: String,
}

#[derive(Debug, Clone)]
pub struct Slice {
    pub name: String,
    pub key: String,
    pub templates: Vec<String>,
    pub model: Projection,
    pub relational: Option<RelationalBinding>,
    pub document: Option<DocumentBinding>,
    pub http: Option<HttpBinding>,
    pub state: Option<SliceState>,
    pub flows: IndexMap<String, FlowDefinition>,
}

#[derive(Debug, Clone)]
pub struct RelationalBinding {
    pub table: String,
    pub primary_key: String,
    pub optimistic_lock_enabled: bool,
    pub optimistic_lock_column: String,
    pub columns: IndexMap<String, RelationalColumnRule>,
    pub children: IndexMap<String, RelationalChildTable>,
}

#[derive(Debug, Clone, Default)]
pub struct RelationalColumnRule {
    pub column: String,
    pub references: String,
    pub length: Option<i32>,
    pub precision: Option<i32>,
    pub scale: Option<i32>,
    pub nullable: Option<bool>,
    pub unique: Option<bool>,
    pub converter_hook: String,
}

#[derive(Debug, Clone)]
pub struct RelationalChildTable {
    pub field_name: String,
    pub table: String,
    pub foreign_key: String,
    pub order_by: String,
}

#[derive(Debug, Clone)]
pub struct DocumentBinding {
    pub collection: String,
    pub document_id: String,
    pub partition_key: String,
    pub optimistic_lock: bool,
    pub schema_version: i32,
    pub upcasters: IndexMap<i32, String>,
    pub ttl_field: String,
    pub projection: Projection,
}

#[derive(Debug, Clone)]
pub struct HttpBinding {
    pub upstream: String,
    pub cache_ttl: Duration,
    pub error_hook: String,
    pub ops: IndexMap<String, HttpOp>,
}

#[derive(Debug, Clone)]
pub struct HttpOp {
    pub name: String,
    pub operation_id: String,
    pub method: String,
    pub path: String,
    pub idempotency_key_from: String,
    pub request: Projection,
    pub response: Projection,
}

#[derive(Debug, Clone)]
pub struct SliceState {
    pub field: String,
    pub initial: String,
    pub terminal: Vec<String>,
}

impl SliceState {
    pub fn is_terminal(&self, state: &str) -> bool {
        self.terminal.iter().any(|t| t == state)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FlowRef {
    pub slice: String,
    pub flow: String,
}

impl FlowRef {
    pub fn parse(raw: &str) -> Self {
        match raw.split_once('.') {
            Some((s, f)) if !s.is_empty() && !f.is_empty() => Self {
                slice: s.to_string(),
                flow: f.to_string(),
            },
            _ => Self {
                slice: raw.to_string(),
                flow: String::new(),
            },
        }
    }

    pub fn key(&self) -> String {
        format!("{}.{}", self.slice, self.flow)
    }
}

impl std::fmt::Display for FlowRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.slice, self.flow)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CommitMode {
    #[default]
    None,
    Insert,
    Update,
    Upsert,
    Delete,
}

impl CommitMode {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "insert" => Self::Insert,
            "update" => Self::Update,
            "upsert" => Self::Upsert,
            "delete" => Self::Delete,
            _ => Self::None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct FlowDefinition {
    pub name: String,
    pub input: Projection,
    pub when: FlowWhen,
    pub load: IndexMap<String, LoadStep>,
    pub decide: String,
    pub on: IndexMap<String, FlowOutcome>,
    pub outcome: Option<FlowOutcome>,
    pub out_override_hook: String,
}

impl FlowDefinition {
    pub fn is_decision_flow(&self) -> bool {
        !self.decide.is_empty()
    }

    pub fn has_state_in(&self) -> bool {
        !self.when.state_in.is_empty()
    }

    pub fn effective_outcome(&self) -> FlowOutcome {
        self.outcome.clone().unwrap_or_default()
    }

    pub fn is_creation_flow(&self, state: Option<&SliceState>) -> bool {
        let eff = self.effective_outcome();
        if !self.has_state_in() && eff.commit == CommitMode::Insert {
            return true;
        }
        state.is_some_and(|st| {
            !self.has_state_in() && eff.to_state == st.initial && eff.commit != CommitMode::None
        })
    }

    pub fn contains_state(&self, state: &str) -> bool {
        self.when.state_in.iter().any(|s| s == state)
    }
}

#[derive(Debug, Clone, Default)]
pub struct FlowWhen {
    pub state_in: Vec<String>,
    pub guards: Vec<String>,
    pub blocked_reason: String,
}

#[derive(Debug, Clone)]
pub struct LoadStep {
    pub slot: String,
    pub call: FlowRef,
    pub input_from: String,
    pub required: bool,
}

#[derive(Debug, Clone, Default)]
pub struct FlowOutcome {
    pub to_state: String,
    pub mutator: String,
    pub commit: CommitMode,
    pub emit: Vec<EmitStep>,
}

#[derive(Debug, Clone, Default)]
pub struct EmitStep {
    pub channel: String,
    pub event_type: String,
    pub ordering_key_from: String,
    pub projection: Projection,
    pub projector_hook: String,
}

#[derive(Debug, Clone, Default)]
pub struct Triggers {
    pub messages: Vec<MessageTrigger>,
    pub timers: Vec<TimerTrigger>,
}

#[derive(Debug, Clone)]
pub struct MessageTrigger {
    pub id: String,
    pub channel: String,
    pub event_type: String,
    pub idempotent_by: String,
    pub resilience: Option<ResiliencePolicy>,
    pub dead_letter_channel: String,
    pub target: TriggerTarget,
}

#[derive(Debug, Clone)]
pub struct TimerTrigger {
    pub id: String,
    pub in_states: Vec<String>,
    pub after: Duration,
    pub has_after: bool,
    pub at_field: String,
    pub repeat: Option<TimerRepeat>,
    pub target: TriggerTarget,
}

#[derive(Debug, Clone)]
pub struct TimerRepeat {
    pub every: Duration,
    pub max_occurrences: Option<i32>,
}

#[derive(Debug, Clone, Default)]
pub struct TriggerTarget {
    pub flow: FlowRef,
    pub key_from: String,
    pub projection: Projection,
}

#[derive(Debug, Clone)]
pub struct PathOperation {
    pub path: String,
    pub method: String,
    pub operation_id: String,
    pub binding: OperationBinding,
    pub required_scopes: Vec<String>,
    pub has_security: bool,
    pub request_schema_ref: String,
    pub request_required: bool,
    pub response_schema_ref: String,
    pub success_status: u16,
    pub path_param_schemas: IndexMap<String, PortableSchema>,
    pub search_filter_schemas: IndexMap<String, PortableSchema>,
}

#[derive(Debug, Clone)]
pub struct OperationBinding {
    pub flow: FlowRef,
    pub key_param: String,
    pub max_page_size: usize,
    pub default_sort: Option<DefaultSort>,
    pub include_allowed_flows: bool,
}

#[derive(Debug, Clone)]
pub struct DefaultSort {
    pub field: String,
    pub direction: String,
}

#[derive(Debug, Clone, Default)]
pub struct UpstreamDocument {
    pub operations_by_id: IndexMap<String, UpstreamOperation>,
    pub component_schemas: IndexMap<String, PortableSchema>,
}

#[derive(Debug, Clone)]
pub struct UpstreamOperation {
    pub operation_id: String,
    pub method: String,
    pub path: String,
}
