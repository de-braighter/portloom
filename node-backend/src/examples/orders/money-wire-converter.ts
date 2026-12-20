import type { MoneyWireConverter, MoneyWireConverterFields } from "./generated/hooks.js";
import type { Money } from "./generated/types.js";

/**
 * Pure, framework-free bidirectional converter between wire (amount, currency)
 * fields and the domain Money value object.
 */
export const moneyWireConverter: MoneyWireConverter = {
  toRight(fields: MoneyWireConverterFields): Money {
    return {
      amount: fields.amount,
      currency: fields.currency,
    };
  },
  toLeft(value: Money): MoneyWireConverterFields {
    return {
      amount: value.amount,
      currency: value.currency,
    };
  },
};
