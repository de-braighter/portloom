import json
from pathlib import Path
from urllib.request import Request, urlopen

import pytest

from examples.orders.demo import DemoHttpBindingInvoker
from examples.orders.generated import hooks, wiring
from examples.orders.hooks import MoneyWireConverter, OrderApprovalDecider, OrderNotEmptyGuard
from portloom_py.application import start_application
from portloom_py.runtime import HookRegistry


SPEC_PATH = Path(__file__).resolve().parents[2] / "portloom-example-orders/src/main/resources/orders.openapi.yaml"


def test_application_assembles_existing_contract_and_dispatches_timers() -> None:
    with pytest.raises(ValueError, match="missing registered Portloom hook"):
        start_application(SPEC_PATH)

    registry = HookRegistry()
    wiring.register_hooks(registry, hooks.Hooks(
        money_wire_converter=MoneyWireConverter(), order_not_empty_guard=OrderNotEmptyGuard(),
        order_approval_decider=OrderApprovalDecider(),
    ))
    app = start_application(SPEC_PATH, hooks=registry, http_invoker=DemoHttpBindingInvoker())
    try:
        body = json.dumps({
            "customerId": "11111111-1111-4111-8111-111111111101", "amount": "9900.00", "currency": "EUR",
            "lines": [{"position": 1, "productId": "33333333-3333-4333-8333-333333333301", "quantity": 1}],
        }).encode()
        with urlopen(Request(f"{app.http_url}/api/orders", data=body), timeout=5) as response:
            assert response.status == 201
            order_id = json.load(response)["id"]
        submit = Request(f"{app.http_url}/api/orders/{order_id}/submit", method="POST", headers={"If-Match": '"0"'})
        with urlopen(submit, timeout=5) as response:
            assert response.status == 200
        app.advance_hours(48)
        with urlopen(f"{app.http_url}/api/orders/{order_id}", timeout=5) as response:
            assert json.load(response)["status"] == "EXPIRED"
    finally:
        app.close()
    app.close()
    with pytest.raises(RuntimeError, match="application is closed"):
        app.advance_hours(1)
