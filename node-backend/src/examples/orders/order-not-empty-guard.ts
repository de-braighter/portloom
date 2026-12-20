import { createFieldValidationError } from "../../errors/problem.js";
import type { OrderNotEmptyGuard } from "./generated/hooks.js";
import type { Order } from "./generated/models.js";

/**
 * Pure, framework-free domain guard rejecting order drafts without line items.
 */
export const orderNotEmptyGuard: OrderNotEmptyGuard = {
  check(order: Order): void {
    if (!order.lines || order.lines.length === 0) {
      throw createFieldValidationError("Order", "lines", "must contain at least one line");
    }
  },
};
