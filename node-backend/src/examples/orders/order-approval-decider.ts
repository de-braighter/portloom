import { compareDecimals } from "../../core/decimal.js";
import type { OrderApprovalDecider, OrderApprovalOutcome } from "./generated/hooks.js";
import type { Customer, Order } from "./generated/models.js";
import type { CreditDecision } from "./generated/types.js";

/**
 * Pure, framework-free stateless decision hook evaluating automatic approval,
 * manual review, or rejection using exact BigInt decimal comparison.
 */
export const orderApprovalDecider: OrderApprovalDecider = {
  decide(order: Order, customer: Customer, credit: CreditDecision): OrderApprovalOutcome {
    if (customer.blocked || !credit.solvent) {
      return "REJECTED";
    }
    const cmp = compareDecimals(order.total.amount, customer.autoApproveLimit);
    return cmp > 0 ? "MANUAL_REVIEW" : "APPROVED";
  },
};
