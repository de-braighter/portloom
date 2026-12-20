package dev.portloom.examples.orders;

import dev.portloom.examples.orders.model.Customer;
import dev.portloom.examples.orders.model.Order;
import dev.portloom.examples.orders.types.CreditDecision;

/**
 * Pure stateless decision delta evaluating automatic approval, manual review, or rejection.
 */
public final class OrderApprovalDecider implements dev.portloom.examples.orders.hooks.OrderApprovalDecider {

    @Override
    public Outcome decide(Order order, Customer customer, CreditDecision credit) {
        if (customer.blocked() || !credit.solvent()) {
            return Outcome.REJECTED;
        }
        return order.total().amount().compareTo(customer.autoApproveLimit()) > 0
                ? Outcome.MANUAL_REVIEW
                : Outcome.APPROVED;
    }
}
