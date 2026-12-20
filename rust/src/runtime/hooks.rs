use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Map;
use serde_json::Value;

use crate::errors::ProblemError;
use crate::runtime::desugar::expand_slice_flows;
use crate::spec::Document;
use crate::validator::check_outcome_exhaustiveness;

pub type GuardFn = Arc<dyn Fn(&Map<String, Value>) -> Result<(), ProblemError> + Send + Sync>;
pub type DeciderFn = Arc<
    dyn Fn(&Map<String, Value>, &HashMap<String, Map<String, Value>>) -> Result<String, ProblemError>
        + Send
        + Sync,
>;
pub type MutatorFn =
    Arc<dyn Fn(&Map<String, Value>) -> Result<Map<String, Value>, ProblemError> + Send + Sync>;

#[derive(Clone)]
pub struct ConverterHook {
    pub to_right:
        Arc<dyn Fn(&Map<String, Value>) -> Result<Map<String, Value>, ProblemError> + Send + Sync>,
    pub to_left:
        Arc<dyn Fn(&Map<String, Value>) -> Result<Map<String, Value>, ProblemError> + Send + Sync>,
}

/// Registry holding typed hook adapters wired by generated code (zero reflection).
#[derive(Default)]
pub struct HookRegistry {
    guards: HashMap<String, GuardFn>,
    deciders: HashMap<String, DeciderFn>,
    decider_outcomes: HashMap<String, Vec<&'static str>>,
    mutators: HashMap<String, MutatorFn>,
    converters: HashMap<String, ConverterHook>,
}

impl HookRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_guard(&mut self, id: impl Into<String>, f: GuardFn) {
        self.guards.insert(id.into(), f);
    }

    pub fn register_decider(
        &mut self,
        id: impl Into<String>,
        outcomes: Vec<&'static str>,
        f: DeciderFn,
    ) {
        let key = id.into();
        self.deciders.insert(key.clone(), f);
        self.decider_outcomes.insert(key, outcomes);
    }

    pub fn register_mutator(&mut self, id: impl Into<String>, f: MutatorFn) {
        self.mutators.insert(id.into(), f);
    }

    pub fn register_converter(&mut self, id: impl Into<String>, conv: ConverterHook) {
        self.converters.insert(id.into(), conv);
    }

    pub fn guard(&self, id: &str) -> Option<&GuardFn> {
        self.guards.get(id)
    }

    pub fn decider(&self, id: &str) -> Option<&DeciderFn> {
        self.deciders.get(id)
    }

    pub fn mutator(&self, id: &str) -> Option<&MutatorFn> {
        self.mutators.get(id)
    }

    pub fn converter(&self, id: &str) -> Option<&ConverterHook> {
        self.converters.get(id)
    }

    /// Ensures every referenced hook is registered and decider outcomes match YAML `on:` branches.
    pub fn validate_against(&self, doc: &Document) -> Result<(), String> {
        let mut missing = Vec::new();
        for sl in doc.extension.slices.values() {
            for fm in sl.model.map.values() {
                if !fm.converter_hook.is_empty() && !self.converters.contains_key(&fm.converter_hook)
                {
                    missing.push(format!("converter:{}", fm.converter_hook));
                }
            }
            for flow in expand_slice_flows(sl, &doc.extension.templates).values() {
                for g in &flow.when.guards {
                    if !self.guards.contains_key(g) {
                        missing.push(format!("guard:{g}"));
                    }
                }
                if !flow.decide.is_empty() {
                    if !self.deciders.contains_key(&flow.decide) {
                        missing.push(format!("decider:{}", flow.decide));
                    } else if let Some(outcomes) = self.decider_outcomes.get(&flow.decide) {
                        check_outcome_exhaustiveness(&sl.name, &flow.name, outcomes, &flow.on)?;
                    }
                }
                if let Some(oc) = &flow.outcome {
                    if !oc.mutator.is_empty() && !self.mutators.contains_key(&oc.mutator) {
                        missing.push(format!("mutator:{}", oc.mutator));
                    }
                }
                for branch in flow.on.values() {
                    if !branch.mutator.is_empty() && !self.mutators.contains_key(&branch.mutator) {
                        missing.push(format!("mutator:{}", branch.mutator));
                    }
                }
            }
        }
        if !missing.is_empty() {
            missing.sort();
            return Err(format!("missing registered Portloom hook(s): {missing:?}"));
        }
        Ok(())
    }
}
