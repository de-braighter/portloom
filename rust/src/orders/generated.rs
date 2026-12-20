use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::errors::ProblemError;
use crate::runtime::hooks::{ConverterHook, HookRegistry};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Money {
    pub amount: String,
    pub currency: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreditDecision {
    pub solvent: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Customer {
    pub id: String,
    pub customer_number: String,
    pub name: String,
    pub blocked: bool,
    pub auto_approve_limit: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderLineDto {
    pub position: i64,
    pub product_id: String,
    pub quantity: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OrderStatus {
    Draft,
    Submitted,
    UnderReview,
    Approved,
    Rejected,
    Cancelled,
    Expired,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub id: String,
    pub customer_id: String,
    pub status: OrderStatus,
    pub lines: Vec<OrderLineDto>,
    pub tenant_id: String,
    pub total: Money,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderDto {
    pub id: String,
    pub customer_id: String,
    pub status: String,
    pub amount: String,
    pub currency: String,
    pub lines: Vec<OrderLineDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOrderDto {
    pub customer_id: String,
    pub amount: String,
    pub currency: String,
    pub lines: Vec<OrderLineDto>,
}

/// Wire source fields for converter hook `"money-wire-converter"`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MoneyWireConverterFields {
    pub amount: String,
    pub currency: String,
}

/// Pure, framework-free converter trait for hook `"money-wire-converter"`.
pub trait MoneyWireConverter: Send + Sync + 'static {
    fn to_right(&self, fields: MoneyWireConverterFields) -> Result<Money, ProblemError>;
    fn to_left(&self, value: Money) -> Result<MoneyWireConverterFields, ProblemError>;
}

/// Pure, framework-free guard trait for hook `"order-not-empty"`.
pub trait OrderNotEmptyGuard: Send + Sync + 'static {
    fn check(&self, order: &Order) -> Result<(), ProblemError>;
}

/// Exhaustive outcome enum for decider hook `"order-approval"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderApprovalOutcome {
    Approved,
    ManualReview,
    Rejected,
}

impl OrderApprovalOutcome {
    pub const ALL: &'static [&'static str] = &["APPROVED", "MANUAL_REVIEW", "REJECTED"];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Approved => "APPROVED",
            Self::ManualReview => "MANUAL_REVIEW",
            Self::Rejected => "REJECTED",
        }
    }
}

/// Pure, framework-free decision trait for hook `"order-approval"`.
pub trait OrderApprovalDecider: Send + Sync + 'static {
    fn decide(
        &self,
        order: &Order,
        customer: &Customer,
        credit: &CreditDecision,
    ) -> Result<OrderApprovalOutcome, ProblemError>;
}

/// Typed bundle of the 3 pure Rust delta hooks required by `orders.openapi.yaml`.
pub struct Hooks<C, G, D>
where
    C: MoneyWireConverter,
    G: OrderNotEmptyGuard,
    D: OrderApprovalDecider,
{
    pub money_wire_converter: C,
    pub order_not_empty_guard: G,
    pub order_approval_decider: D,
}

fn decode_map<T: for<'de> Deserialize<'de>>(m: &Map<String, Value>) -> Result<T, ProblemError> {
    serde_json::from_value(Value::Object(m.clone()))
        .map_err(|e| ProblemError::internal(format!("decode typed hook payload: {e}")))
}

fn encode_map<T: Serialize>(v: &T) -> Result<Map<String, Value>, ProblemError> {
    serde_json::to_value(v)
        .ok()
        .and_then(|val| val.as_object().cloned())
        .ok_or_else(|| ProblemError::internal("encode typed hook payload failed"))
}

/// Wires the 3 pure, framework-free Rust hook traits into `HookRegistry` without reflection.
pub fn register_hooks<C, G, D>(reg: &mut HookRegistry, hooks: Hooks<C, G, D>)
where
    C: MoneyWireConverter,
    G: OrderNotEmptyGuard,
    D: OrderApprovalDecider,
{
    let conv = Arc::new(hooks.money_wire_converter);
    let conv_left = Arc::clone(&conv);
    reg.register_converter(
        "money-wire-converter",
        ConverterHook {
            to_right: Arc::new(move |fields| {
                let typed: MoneyWireConverterFields = decode_map(fields)?;
                let out = conv.to_right(typed)?;
                encode_map(&out)
            }),
            to_left: Arc::new(move |value| {
                let typed: Money = decode_map(value)?;
                let out = conv_left.to_left(typed)?;
                encode_map(&out)
            }),
        },
    );

    let guard = Arc::new(hooks.order_not_empty_guard);
    reg.register_guard(
        "order-not-empty",
        Arc::new(move |raw| {
            let entity: Order = decode_map(raw)?;
            guard.check(&entity)
        }),
    );

    let decider = Arc::new(hooks.order_approval_decider);
    reg.register_decider(
        "order-approval",
        OrderApprovalOutcome::ALL.to_vec(),
        Arc::new(move |raw, slots| {
            let entity: Order = decode_map(raw)?;
            let customer_raw = slots
                .get("customer")
                .ok_or_else(|| ProblemError::internal("missing loaded slot 'customer'"))?;
            let credit_raw = slots
                .get("credit")
                .ok_or_else(|| ProblemError::internal("missing loaded slot 'credit'"))?;
            let customer: Customer = decode_map(customer_raw)?;
            let credit: CreditDecision = decode_map(credit_raw)?;
            let outcome = decider.decide(&entity, &customer, &credit)?;
            Ok(outcome.as_str().to_string())
        }),
    );
}
