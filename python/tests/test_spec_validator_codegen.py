"""Tests for spec parsing, macro desugaring, 7 semantic invariants, sanitization, and Python codegen."""

from __future__ import annotations

import copy
from datetime import timedelta
from pathlib import Path

import pytest

from portloom_py import codegen, spec, validator
from portloom_py.runtime import expand_slice_flows

ORDERS_SPEC = (
    Path(__file__).resolve().parents[2]
    / "portloom-example-orders"
    / "src"
    / "main"
    / "resources"
    / "orders.openapi.yaml"
)


def test_parse_validate_and_sanitize_orders_spec() -> None:
    doc = spec.parse_file(ORDERS_SPEC)
    report = validator.validate_document(doc)
    assert report.valid(), report.format()

    assert doc.extension.version == "1.0"
    assert doc.extension.slice_order == ["customer", "scoring", "order"]

    order_slice = doc.extension.slices["order"]
    expanded = expand_slice_flows(order_slice, doc.extension.templates)
    assert {"read", "search", "createDraft", "submit", "evaluate", "cancel", "managerApprove"}.issubset(expanded.keys())
    assert order_slice.flows["evaluate"].when.state_in == ["SUBMITTED"]
    assert set(order_slice.flows["evaluate"].on.keys()) == {"APPROVED", "MANUAL_REVIEW", "REJECTED"}
    assert len(doc.extension.triggers.messages) == 1
    assert len(doc.extension.triggers.timers) == 2

    sanitized = spec.sanitize_document(doc)
    assert "x-portloom" not in sanitized
    assert "x-portloom" not in str(sanitized)


def test_iso_duration_roundtrip() -> None:
    assert spec.parse_iso_duration("PT1.2S") == timedelta(seconds=1.2)
    assert spec.parse_iso_duration("PT24H") == timedelta(hours=24)
    assert spec.format_iso_duration(timedelta(hours=48)) == "PT48H"
    assert spec.format_iso_duration(timedelta(seconds=1.5)) == "PT1.5S"
    with pytest.raises(ValueError):
        spec.parse_iso_duration("PT")


def test_validator_catches_invariant_violations() -> None:
    doc = spec.parse_file(ORDERS_SPEC)

    # INV2: unreachable state
    bad_fsm = copy.deepcopy(doc)
    bad_fsm.extension.slices["order"].state.terminal.append("ORPHAN")  # type: ignore[union-attr]
    codes = {i.code for i in validator.validate_document(bad_fsm).issues}
    assert "INV2_FSM_UNREACHABLE_STATE" in codes

    # INV4: empty decide outcomes
    bad_decide = copy.deepcopy(doc)
    bad_decide.extension.slices["order"].flows["evaluate"].on.clear()
    codes = {i.code for i in validator.validate_document(bad_decide).issues}
    assert "INV4_EMPTY_DECIDE_OUTCOMES" in codes

    # INV5: retry requires idempotencyKeyFrom on POST
    bad_retry = copy.deepcopy(doc)
    bad_retry.extension.upstreams["scoringPartner"].resilience.retry = spec.RetryPolicy(max_attempts=3)  # type: ignore[union-attr]
    bad_retry.extension.slices["scoring"].http.ops["creditCheck"].idempotency_key_from = ""  # type: ignore[union-attr]
    codes = {i.code for i in validator.validate_document(bad_retry).issues}
    assert "INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY" in codes

    # INV6: public schema leak
    bad_leak = copy.deepcopy(doc)
    bad_leak.raw["components"]["schemas"]["OrderDto"]["properties"]["leak"] = {"$ref": "#/x-portloom/types/Money"}
    codes = {i.code for i in validator.validate_document(bad_leak).issues}
    assert "INV6_PUBLIC_SCHEMA_LEAK" in codes


def test_codegen_generates_models_enums_and_protocols(tmp_path: Path) -> None:
    written = codegen.write_generated(ORDERS_SPEC, tmp_path)
    names = {p.name for p in written}
    assert names == {"__init__.py", "types.py", "dtos.py", "models.py", "hooks.py", "wiring.py"}

    hooks_src = (tmp_path / "hooks.py").read_text(encoding="utf-8")
    assert "class MoneyWireConverter(Protocol):" in hooks_src
    assert "class OrderNotEmptyGuard(Protocol):" in hooks_src
    assert "class OrderApprovalDecider(Protocol):" in hooks_src
    assert "class OrderApprovalOutcome(str, Enum):" in hooks_src
