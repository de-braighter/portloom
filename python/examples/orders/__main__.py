"""CLI entrypoint matching orders-go flags and PORTLOOM_HTTP_URL / PORTLOOM_CONTROL_URL handshake."""

from __future__ import annotations

import os
import signal
import sys
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from portloom_py import spec, validator
from portloom_py.httpserver import PortloomHttpServer, SecurityConfig, ServerConfig
from portloom_py.runtime import (
    Engine,
    HookRegistry,
    MutableControlClock,
    RealClock,
    SubscriptionDispatcher,
    TimerDispatcher,
    UpstreamClientConfig,
    UrllibHttpBindingInvoker,
)
from portloom_py.sqlstore import (
    SqlInboxStore,
    SqlOutboxStore,
    SqlPersistenceAdapter,
    SqlTimerStore,
    SqlUnitOfWork,
    ensure_schema,
    open_db,
    reset_tables,
)
from portloom_py.testcontrol import TestControlServer

from .demo import DemoHttpBindingInvoker, register_demo_routes, seed_demo_orders
from .generated import hooks as gen_hooks
from .generated import wiring as gen_wiring
from .hooks import MoneyWireConverter, OrderApprovalDecider, OrderNotEmptyGuard

_DEFAULT_SPEC = str(
    Path(__file__).resolve().parents[3]
    / "portloom-example-orders"
    / "src"
    / "main"
    / "resources"
    / "orders.openapi.yaml"
)


@dataclass(slots=True)
class CliConfig:
    spec_path: str
    addr: str
    db_driver: str
    db_dsn: str
    test_control: bool
    test_control_host: str
    test_control_port: int
    security: bool
    demo_auth: bool
    background_worker: bool
    jwks_url: str
    hmac_secret: str
    customer_url: str
    scoring_url: str
    cors_origin: str


def _env_str(key: str, default: str) -> str:
    val = os.getenv(key, "").strip()
    return val if val else default


def _env_bool(key: str, default: bool) -> bool:
    val = os.getenv(key, "").strip().lower()
    if not val:
        return default
    return val in {"1", "true", "yes", "on"}


def _env_int(key: str, default: int) -> int:
    val = os.getenv(key, "").strip()
    if not val:
        return default
    try:
        return int(val)
    except ValueError:
        return default


def _parse_bool_literal(raw: str) -> bool:
    low = raw.strip().lower()
    if low in {"1", "true", "yes", "t"}:
        return True
    if low in {"0", "false", "no", "f"}:
        return False
    raise ValueError(f"invalid boolean value: {raw!r}")


def parse_cli_args(argv: list[str]) -> CliConfig:
    """Parse Go-compatible -flag=value, -flag value, and --flag forms."""
    raw_port = os.getenv("PORT", "").strip().lstrip(":")
    default_addr = f"127.0.0.1:{raw_port}" if raw_port else "127.0.0.1:8080"
    bg_env = os.getenv("BACKGROUND_WORKER_ENABLED", "").strip()
    bg_override: bool | None = _parse_bool_literal(bg_env) if bg_env else None

    values: dict[str, Any] = {
        "spec": _env_str("SPEC_PATH", _DEFAULT_SPEC),
        "addr": _env_str("LISTEN_ADDR", default_addr),
        "db-driver": _env_str("DB_DRIVER", "sqlite"),
        "db-dsn": _env_str("DB_DSN", ":memory:"),
        "test-control": _env_bool("TEST_CONTROL_ENABLED", False),
        "test-control-host": _env_str("TEST_CONTROL_HOST", "127.0.0.1"),
        "test-control-port": _env_int("TEST_CONTROL_PORT", 0),
        "security": _env_bool("SECURITY_ENABLED", False),
        "demo-auth": _env_bool("DEMO_AUTH_ENABLED", False),
        "background-worker": bg_override,
        "jwks-url": _env_str("JWKS_URL", ""),
        "hmac-secret": _env_str("HMAC_SECRET", ""),
        "customer-url": _env_str("UPSTREAM_CUSTOMER_SERVICE_URL", ""),
        "scoring-url": _env_str("UPSTREAM_SCORING_PARTNER_URL", ""),
        "cors-origin": _env_str("CORS_ORIGIN", "http://localhost:4200"),
    }
    bool_flags = {"test-control", "security", "demo-auth", "background-worker"}
    int_flags = {"test-control-port"}

    idx = 0
    while idx < len(argv):
        token = argv[idx]
        if not token.startswith("-"):
            raise ValueError(f"unexpected positional argument: {token!r}")
        stripped = token.lstrip("-")
        if "=" in stripped:
            name, raw_val = stripped.split("=", 1)
            has_inline = True
        else:
            name, raw_val = stripped, ""
            has_inline = False

        if name not in values:
            raise ValueError(f"unknown flag: -{name}")

        if name in bool_flags:
            if has_inline:
                values[name] = _parse_bool_literal(raw_val)
            else:
                if idx + 1 < len(argv) and argv[idx + 1].lower() in {"true", "false", "1", "0"}:
                    values[name] = _parse_bool_literal(argv[idx + 1])
                    idx += 1
                else:
                    values[name] = True
        else:
            if not has_inline:
                idx += 1
                if idx >= len(argv):
                    raise ValueError(f"flag -{name} requires a value")
                raw_val = argv[idx]
            values[name] = int(raw_val) if name in int_flags else raw_val
        idx += 1

    test_ctrl = bool(values["test-control"])
    bg_val = values["background-worker"]
    effective_bg = (not test_ctrl) if bg_val is None else bool(bg_val)

    return CliConfig(
        spec_path=str(values["spec"]),
        addr=str(values["addr"]),
        db_driver=str(values["db-driver"]),
        db_dsn=str(values["db-dsn"]),
        test_control=test_ctrl,
        test_control_host=str(values["test-control-host"]),
        test_control_port=int(values["test-control-port"]),
        security=bool(values["security"]),
        demo_auth=bool(values["demo-auth"]),
        background_worker=effective_bg,
        jwks_url=str(values["jwks-url"]),
        hmac_secret=str(values["hmac-secret"]),
        customer_url=str(values["customer-url"]),
        scoring_url=str(values["scoring-url"]),
        cors_origin=str(values["cors-origin"]),
    )


def _split_addr(addr: str) -> tuple[str, int]:
    text = addr.strip()
    if ":" not in text:
        return text or "127.0.0.1", 8080
    host, port_str = text.rsplit(":", 1)
    return host or "0.0.0.0", int(port_str)


def _start_background_worker(engine: Engine, stop_event: threading.Event) -> threading.Thread:
    sub_dispatcher = SubscriptionDispatcher(engine)
    timer_dispatcher = TimerDispatcher(engine)

    def _drain_outbox() -> None:
        if engine.outbox is None:
            return
        for _ in range(64):
            if stop_event.is_set():
                return
            pending = engine.outbox.pending()
            if not pending:
                return
            for msg in pending:
                if stop_event.is_set():
                    return
                engine.outbox.mark_published(msg.envelope.event_id)
                sub_dispatcher.dispatch(msg.envelope)

    def _loop() -> None:
        while not stop_event.wait(0.25):
            try:
                _drain_outbox()
                fired = timer_dispatcher.fire_due_timers(engine.clock.now())
                if fired:
                    _drain_outbox()
            except Exception as exc:
                print(f"background worker error: {exc}", file=sys.stderr, flush=True)

    thread = threading.Thread(target=_loop, name="portloom-bg-worker", daemon=True)
    thread.start()
    return thread


def main(argv: list[str] | None = None) -> None:
    cfg = parse_cli_args(sys.argv[1:] if argv is None else argv)

    doc = spec.parse_file(cfg.spec_path)
    report = validator.validate_document(doc)
    if not report.valid():
        raise SystemExit(f"spec validation failed:\n{report.format()}")

    hook_registry = HookRegistry()
    gen_wiring.register_hooks(
        hook_registry,
        gen_hooks.Hooks(
            money_wire_converter=MoneyWireConverter(),
            order_not_empty_guard=OrderNotEmptyGuard(),
            order_approval_decider=OrderApprovalDecider(),
        ),
    )
    hook_registry.validate_against(doc)

    db = open_db(cfg.db_driver, cfg.db_dsn)
    ensure_schema(db, doc)

    mutable_clock: MutableControlClock | None = None
    clock: Any = RealClock()
    if cfg.test_control:
        mutable_clock = MutableControlClock()
        clock = mutable_clock

    persistence = {
        sl_name: SqlPersistenceAdapter(db, doc, doc.extension.slices[sl_name])
        for sl_name in doc.extension.slice_order
        if doc.extension.slices[sl_name].relational is not None
    }

    if cfg.customer_url or cfg.scoring_url:
        invoker: Any = UrllibHttpBindingInvoker(
            doc,
            {
                "customerService": UpstreamClientConfig(base_url=cfg.customer_url),
                "scoringPartner": UpstreamClientConfig(base_url=cfg.scoring_url),
            },
        )
    else:
        invoker = DemoHttpBindingInvoker()

    engine = Engine(
        doc=doc,
        hooks=hook_registry,
        clock=clock,
        uow=SqlUnitOfWork(db),
        outbox=SqlOutboxStore(db),
        inbox=SqlInboxStore(db, clock.now),
        timers=SqlTimerStore(db),
        http_invoker=invoker,
        persistence=persistence,
    )

    if not cfg.test_control:
        seed_demo_orders(engine)

    http_srv = PortloomHttpServer(
        engine,
        ServerConfig(
            openapi_path="/openapi.json",
            cors_origin=cfg.cors_origin,
            security=SecurityConfig(
                enabled=cfg.security,
                jwks_url=cfg.jwks_url,
                hmac_secret=cfg.hmac_secret,
            ),
        ),
    )
    register_demo_routes(http_srv, demo_auth=cfg.demo_auth)

    if not cfg.security:
        print(
            "PORTLOOM WARNING: security disabled (insecure demo mode) - all operations are anonymous and tenant isolation is off. Do not expose this process.",
            file=sys.stderr,
            flush=True,
        )

    ctrl_srv: TestControlServer | None = None
    worker_thread: threading.Thread | None = None
    stop_event = threading.Event()

    def _shutdown(_signum: int | None = None, _frame: Any = None) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    try:
        if cfg.test_control and mutable_clock is not None:
            ctrl_srv = TestControlServer(
                engine,
                mutable_clock,
                reset_fn=lambda: reset_tables(db, doc),
            )
            ctrl_url = ctrl_srv.start(cfg.test_control_host, cfg.test_control_port)
            print(f"PORTLOOM_CONTROL_URL={ctrl_url}", flush=True)

        if cfg.background_worker and not cfg.test_control:
            worker_thread = _start_background_worker(engine, stop_event)

        host, port = _split_addr(cfg.addr)
        http_url = http_srv.start(host, port)
        print(f"PORTLOOM_HTTP_URL={http_url}", flush=True)
        print(
            f"orders-py listening on {http_url} "
            f"(driver={cfg.db_driver}, security={cfg.security}, testControl={cfg.test_control})",
            file=sys.stderr,
            flush=True,
        )
        while not stop_event.is_set():
            stop_event.wait(0.5)
    finally:
        stop_event.set()
        if worker_thread is not None:
            worker_thread.join(timeout=2.0)
        http_srv.close()
        if ctrl_srv is not None:
            ctrl_srv.close()
        db.close()


if __name__ == "__main__":
    main()
