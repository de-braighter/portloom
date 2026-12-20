use std::cmp::Ordering;

use crate::core::compare_decimals;
use crate::errors::ProblemError;
use crate::orders::generated::{
    CreditDecision, Customer, Money, MoneyWireConverter, MoneyWireConverterFields, Order,
    OrderApprovalDecider, OrderApprovalOutcome, OrderNotEmptyGuard,
};

/// Pure, framework-free bidirectional converter between wire `(amount, currency)` fields
/// and the domain `Money` value object.
pub struct DefaultMoneyWireConverter;

impl MoneyWireConverter for DefaultMoneyWireConverter {
    fn to_right(&self, fields: MoneyWireConverterFields) -> Result<Money, ProblemError> {
        Ok(Money {
            amount: fields.amount,
            currency: fields.currency,
        })
    }

    fn to_left(&self, value: Money) -> Result<MoneyWireConverterFields, ProblemError> {
        Ok(MoneyWireConverterFields {
            amount: value.amount,
            currency: value.currency,
        })
    }
}

/// Pure, framework-free domain guard rejecting order drafts without line items.
pub struct DefaultOrderNotEmptyGuard;

impl OrderNotEmptyGuard for DefaultOrderNotEmptyGuard {
    fn check(&self, order: &Order) -> Result<(), ProblemError> {
        if order.lines.is_empty() {
            return Err(ProblemError::field_validation(
                "Order",
                "lines",
                "must contain at least one line",
            ));
        }
        Ok(())
    }
}

/// Pure, framework-free stateless decision hook evaluating automatic approval,
/// manual review, or rejection using exact decimal comparison.
pub struct DefaultOrderApprovalDecider;

impl OrderApprovalDecider for DefaultOrderApprovalDecider {
    fn decide(
        &self,
        order: &Order,
        customer: &Customer,
        credit: &CreditDecision,
    ) -> Result<OrderApprovalOutcome, ProblemError> {
        if customer.blocked || !credit.solvent {
            return Ok(OrderApprovalOutcome::Rejected);
        }
        let cmp = compare_decimals(&order.total.amount, &customer.auto_approve_limit).map_err(
            |e| {
                ProblemError::internal(format!(
                    "compare decimals '{}' vs '{}': {e}",
                    order.total.amount, customer.auto_approve_limit
                ))
            },
        )?;
        if cmp == Ordering::Greater {
            Ok(OrderApprovalOutcome::ManualReview)
        } else {
            Ok(OrderApprovalOutcome::Approved)
        }
    }
}
