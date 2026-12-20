"""Pure, framework-free delta hooks implementing the 3 domain rules of orders.openapi.yaml."""

from __future__ import annotations

from portloom_py import core, errors

from .generated import hooks as gen_hooks
from .generated import models as gen_models
from .generated import types as gen_types


class MoneyWireConverter:
    """Bidirectional converter between wire (amount, currency) and domain Money value object."""

    def to_right(self, fields: gen_hooks.MoneyWireConverterFields) -> gen_types.Money:
        return gen_types.Money(amount=fields.amount, currency=fields.currency)

    def to_left(self, value: gen_types.Money) -> gen_hooks.MoneyWireConverterFields:
        return gen_hooks.MoneyWireConverterFields(amount=value.amount, currency=value.currency)


class OrderNotEmptyGuard:
    """Domain guard rejecting order drafts without at least one line item."""

    def check(self, order: gen_models.Order) -> None:
        if not order.lines:
            raise errors.field_validation_error("Order", "lines", "must contain at least one line")


class OrderApprovalDecider:
    """Pure decision hook returning APPROVED, MANUAL_REVIEW, or REJECTED using exact Decimal math."""

    def decide(
        self,
        order: gen_models.Order,
        customer: gen_models.Customer,
        credit: gen_types.CreditDecision,
    ) -> gen_hooks.OrderApprovalOutcome:
        if customer.blocked or not credit.solvent:
            return gen_hooks.OrderApprovalOutcome.REJECTED
        if core.compare_decimals(order.total.amount, customer.auto_approve_limit) > 0:
            return gen_hooks.OrderApprovalOutcome.MANUAL_REVIEW
        return gen_hooks.OrderApprovalOutcome.APPROVED
