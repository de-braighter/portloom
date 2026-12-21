import assert from "node:assert/strict";
import { resolve } from "node:path";
import { it } from "node:test";
import { CUST_ACME, DemoHttpBindingInvoker } from "../src/examples/orders/demo.js";
import { registerHooks } from "../src/examples/orders/generated/wiring.js";
import { moneyWireConverter } from "../src/examples/orders/money-wire-converter.js";
import { orderApprovalDecider } from "../src/examples/orders/order-approval-decider.js";
import { orderNotEmptyGuard } from "../src/examples/orders/order-not-empty-guard.js";
import { createApplication } from "../src/runtime/application.js";
import { HookRegistry } from "../src/runtime/hooks.js";

const specPath = resolve("../portloom-example-orders/src/main/resources/orders.openapi.yaml");

it("assembles the Orders contract, dispatches timers, and closes the application", async () => {
  await assert.rejects(createApplication({ specPath }), /missing registered Portloom hook/);
  const hooks = new HookRegistry();
  registerHooks(hooks, { moneyWireConverter, orderNotEmptyGuard, orderApprovalDecider });
  const app = await createApplication({ specPath, hooks, httpInvoker: new DemoHttpBindingInvoker() });
  try {
    const created = await app.fetch(new Request("http://local/api/orders", {
      method: "POST",
      body: JSON.stringify({
        customerId: CUST_ACME, amount: "9900.00", currency: "EUR",
        lines: [{ position: 1, productId: "33333333-3333-4333-8333-333333333301", quantity: 1 }],
      }),
    }));
    assert.equal(created.status, 201);
    const order = await created.json() as { id: string };
    const submitted = await app.fetch(new Request(`http://local/api/orders/${order.id}/submit`, {
      method: "POST", headers: { "If-Match": '"0"' },
    }));
    assert.equal(submitted.status, 200);
    await app.advanceHours(48);
    const result = await app.fetch(new Request(`http://local/api/orders/${order.id}`));
    assert.equal(result.status, 200);
    assert.equal((await result.json() as { status: string }).status, "EXPIRED");
  } finally {
    await app.close();
  }
  await app.close();
  await assert.rejects(app.fetch(new Request("http://local/openapi.json")), /application is closed/);
});
