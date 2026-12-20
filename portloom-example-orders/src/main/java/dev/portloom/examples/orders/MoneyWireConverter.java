package dev.portloom.examples.orders;

import dev.portloom.examples.orders.types.Money;

/**
 * Pure bidirectional converter between wire {@code (amount, currency)} fields and domain {@link Money}.
 */
public final class MoneyWireConverter implements dev.portloom.examples.orders.hooks.MoneyWireConverter {

    @Override
    public Money toRight(Fields fields) {
        return new Money(fields.amount(), fields.currency());
    }

    @Override
    public Fields toLeft(Money money) {
        return new Fields(money.amount(), money.currency());
    }
}
