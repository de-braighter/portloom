package dev.portloom.examples.orders;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.examples.orders.model.Order;

/**
 * Pure domain guard rejecting order drafts without at least one line item.
 */
public final class OrderNotEmptyGuard implements dev.portloom.examples.orders.hooks.OrderNotEmptyGuard {

    @Override
    public void check(Order order) {
        if (order.lines().isEmpty()) {
            throw DomainValidationException.of("Order", "lines", "must contain at least one line");
        }
    }
}
