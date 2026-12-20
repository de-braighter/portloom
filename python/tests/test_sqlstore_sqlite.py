"""Tests for sqlite3 persistence adapter, flattened VOs, 1:N filters, optimistic locks, and sort whitelist."""

from __future__ import annotations

from pathlib import Path
import threading
from unittest.mock import patch

import pytest

from portloom_py import core, errors, spec
from portloom_py.sqlstore import (
    Dialect,
    SqlDatabase,
    SqlInboxStore,
    SqlOutboxStore,
    SqlPersistenceAdapter,
    SqlTimerStore,
    ensure_schema,
    open_db,
    reset_tables,
)

ORDERS_SPEC = (
    Path(__file__).resolve().parents[2]
    / "portloom-example-orders"
    / "src"
    / "main"
    / "resources"
    / "orders.openapi.yaml"
)


def test_sqlite_crud_search_1n_exists_and_optimistic_lock() -> None:
    doc = spec.parse_file(ORDERS_SPEC)
    db = open_db("sqlite", ":memory:")
    try:
        ensure_schema(db, doc)
        adapter = SqlPersistenceAdapter(db, doc, doc.extension.slices["order"])

        order = {
            "id": "22222222-2222-4222-8222-222222222299",
            "customerId": "11111111-1111-4111-8111-111111111101",
            "status": "DRAFT",
            "tenantId": "11111111-1111-4111-8111-111111111111",
            "total": {"amount": "1490.00", "currency": "EUR"},
            "lines": [
                {"position": 2, "productId": "33333333-3333-4333-8333-333333333302", "quantity": 1},
                {"position": 1, "productId": "33333333-3333-4333-8333-333333333301", "quantity": 2},
            ],
        }
        inserted = adapter.insert(order)
        assert inserted.version == 0

        loaded = adapter.read_versioned(order["id"])
        assert loaded is not None
        assert loaded.value["total"] == {"amount": "1490.00", "currency": "EUR"}
        # Ordered by position ASC.
        assert [ln["position"] for ln in loaded.value["lines"]] == [1, 2]

        # 1:N child EXISTS filter
        found = adapter.search(
            core.SearchRequest(
                filters=[
                    core.FilterComparison(
                        field="lines.productId",
                        op=core.FilterOp.EQ,
                        value="33333333-3333-4333-8333-333333333301",
                    )
                ],
                sort=[core.SortCriteria(field="id", direction="DESC")],
            )
        )
        assert found.total_elements == 1

        # containsIgnoreCase filter + LIKE wildcard escaping
        miss = adapter.search(
            core.SearchRequest(
                filters=[core.FilterComparison(field="status", op=core.FilterOp.CONTAINS_IGNORE_CASE, value="drf")]
            )
        )
        assert miss.total_elements == 0
        wildcard_miss = adapter.search(
            core.SearchRequest(
                filters=[core.FilterComparison(field="status", op=core.FilterOp.CONTAINS_IGNORE_CASE, value="d%t")]
            )
        )
        assert wildcard_miss.total_elements == 0
        underscore_miss = adapter.search(
            core.SearchRequest(
                filters=[core.FilterComparison(field="status", op=core.FilterOp.STARTS_WITH, value="DR_FT")]
            )
        )
        assert underscore_miss.total_elements == 0
        hit = adapter.search(
            core.SearchRequest(
                filters=[core.FilterComparison(field="status", op=core.FilterOp.CONTAINS_IGNORE_CASE, value="raf")]
            )
        )
        assert hit.total_elements == 1

        # Whitelisted sort rejects arbitrary SQL expressions
        with pytest.raises(errors.ProblemError) as sort_err:
            adapter.search(core.SearchRequest(sort=[core.SortCriteria(field="id; DROP TABLE orders", direction="ASC")]))
        assert sort_err.value.error_code == "DOMAIN_VALIDATION_FAILED"

        # Optimistic lock update + conflict
        order["status"] = "SUBMITTED"
        updated = adapter.update_versioned(order, 0)
        assert updated.version == 1
        with pytest.raises(errors.ProblemError) as lock_err:
            adapter.update_versioned(order, 0)
        assert lock_err.value.error_code == "OPTIMISTIC_LOCK_CONFLICT"

        # Outbox, inbox, timers, and reset
        outbox = SqlOutboxStore(db)
        outbox.append(core.EventEnvelope(event_id="e1", event_type="order.submitted.v1", channel="orderEvents", payload={"id": order["id"]}))
        assert len(outbox.pending()) == 1
        outbox.mark_published("e1")
        assert outbox.pending() == []

        inbox = SqlInboxStore(db)
        assert inbox.mark_if_absent("sub-1", "e1") is True
        assert inbox.mark_if_absent("sub-1", "e1") is False

        timers = SqlTimerStore(db)
        timers.arm(
            core.ScheduledTimer(
                timer_id="t1",
                slice_name="order",
                aggregate_id=order["id"],
                timer_name="review-reminder",
                flow_name="sendReviewReminder",
                in_states=["UNDER_REVIEW"],
                due_at=core.utc_now(),
            )
        )
        assert len(timers.active_timers_for("order", order["id"])) == 1
        reset_tables(db, doc)
        assert adapter.read_versioned(order["id"]) is None
        assert timers.active_timers_for("order", order["id"]) == []
    finally:
        db.close()


def test_postgres_pool_reuses_connections_across_threads_without_leaking() -> None:
    created_conns: list[object] = []
    closed_conns: list[object] = []
    lock = threading.Lock()

    class FakeCursor:
        rowcount = 1

        def execute(self, _q: str, _p: object = None) -> None:
            return

        def fetchall(self) -> list[tuple[int]]:
            return [(1,)]

        def close(self) -> None:
            return

    class FakePgConn:
        def __init__(self) -> None:
            self.autocommit = False

        def cursor(self) -> FakeCursor:
            return FakeCursor()

        def commit(self) -> None:
            return

        def rollback(self) -> None:
            return

        def close(self) -> None:
            with lock:
                closed_conns.append(self)

    def fake_connect(**_kwargs: object) -> FakePgConn:
        conn = FakePgConn()
        with lock:
            created_conns.append(conn)
        return conn

    with patch("portloom_py.sqlstore.dialect.pg8000.dbapi.connect", side_effect=fake_connect):
        db = SqlDatabase(Dialect.POSTGRES, "postgres://sa:@127.0.0.1:5432/testdb?sslmode=disable", max_pool_size=4)
        # Sequential ephemeral threads (simulating ThreadingHTTPServer) must reuse 1 pooled connection!
        for _ in range(30):
            results: list[object] = []
            t = threading.Thread(target=lambda: results.append(db.query_one("SELECT 1")))
            t.start()
            t.join()
            assert results == [(1,)]
        assert len(created_conns) == 1
        db.close()
        assert len(closed_conns) == 1
