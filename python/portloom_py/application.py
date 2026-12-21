"""Generic SQL runtime composition and local HTTP application host."""

from __future__ import annotations

import argparse
import runpy
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

from . import spec, validator
from .httpserver import PortloomHttpServer, ServerConfig
from .runtime import Clock, Engine, HookRegistry, HttpBindingInvoker, MutableControlClock
from .runtime.hooks import GuardFn
from .sqlstore import (
    SqlDatabase, SqlInboxStore, SqlOutboxStore, SqlPersistenceAdapter,
    SqlTimerStore, SqlUnitOfWork, ensure_schema, open_db, reset_tables,
)
from .testcontrol import TestControlServer


@dataclass
class SqlRuntime:
    document: spec.Document
    database: SqlDatabase
    engine: Engine
    server: PortloomHttpServer

    def reset(self) -> None:
        reset_tables(self.database, self.document)

    def close(self) -> None:
        self.database.close()


def assemble_sql_runtime(
    document: spec.Document, hooks: HookRegistry, clock: Clock, *,
    database_driver: str = "sqlite", database_path: str = ":memory:",
    http_invoker: HttpBindingInvoker | None = None,
    server_config: ServerConfig | None = None,
) -> SqlRuntime:
    """Validate the contract and assemble its relational slices and generic adapters."""
    report = validator.validate_document(document)
    if not report.valid():
        raise ValueError(f"spec validation failed:\n{report.format()}")
    hooks.validate_against(document)
    database = open_db(database_driver, database_path)
    try:
        ensure_schema(database, document)
        persistence = {
            slice_name: SqlPersistenceAdapter(database, document, sl)
            for slice_name, sl in document.extension.slices.items() if sl.relational is not None
        }
        engine = Engine(
            doc=document, hooks=hooks, clock=clock, persistence=persistence,
            uow=SqlUnitOfWork(database), outbox=SqlOutboxStore(database),
            inbox=SqlInboxStore(database, clock.now), timers=SqlTimerStore(database),
            http_invoker=http_invoker,
        )
        return SqlRuntime(document, database, engine, PortloomHttpServer(engine, server_config))
    except BaseException:
        database.close()
        raise


@dataclass
class Application:
    http_url: str
    control_url: str
    runtime: SqlRuntime
    control: TestControlServer
    stop_event: threading.Event
    worker: threading.Thread | None = None
    closed: bool = False

    def advance_hours(self, hours: int) -> None:
        if self.closed:
            raise RuntimeError("application is closed")
        if isinstance(hours, bool) or not isinstance(hours, int) or hours < 0:
            raise ValueError("hours must be a non-negative integer")
        status, result = self.control.advance_clock(f"PT{hours}H")
        if status != 200:
            raise RuntimeError(str(result))

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.stop_event.set()
        if self.worker is not None:
            self.worker.join()
        try:
            self.control.close()
        finally:
            try:
                self.runtime.server.close()
            finally:
                self.runtime.close()


def _start_realtime_worker(control: TestControlServer, stop: threading.Event) -> threading.Thread:
    def run() -> None:
        last_tick = time.monotonic()
        while not stop.wait(0.25):
            now = time.monotonic()
            elapsed_ms = int((now - last_tick) * 1000)
            if elapsed_ms:
                status, result = control.advance_clock(f"PT{elapsed_ms / 1000}S")
                if status != 200:
                    print(f"background worker error: {result}", file=sys.stderr)
                last_tick = now

    worker = threading.Thread(target=run, name="portloom-application-clock", daemon=True)
    worker.start()
    return worker


def start_application(
    spec_path: str | Path, database_path: str = ":memory:", *,
    hooks: HookRegistry | Mapping[str, GuardFn] | None = None,
    realtime: bool = False, http_port: int = 0, control_port: int = 0,
    database_driver: str = "sqlite", http_invoker: HttpBindingInvoker | None = None,
    server_config: ServerConfig | None = None,
) -> Application:
    """Start local listeners for the application and its isolated test control port."""
    registry = hooks if isinstance(hooks, HookRegistry) else HookRegistry()
    if hooks is not None and not isinstance(hooks, HookRegistry):
        for name, fn in hooks.items():
            registry.register_guard(name, fn)
    clock = MutableControlClock()
    runtime = assemble_sql_runtime(
        spec.parse_file(spec_path), registry, clock,
        database_path=database_path, database_driver=database_driver,
        http_invoker=http_invoker, server_config=server_config,
    )
    control = TestControlServer(runtime.engine, clock, runtime.reset)
    stop = threading.Event()
    application = Application("", "", runtime, control, stop)
    try:
        application.http_url = runtime.server.start("127.0.0.1", http_port)
        application.control_url = control.start("127.0.0.1", control_port)
        if realtime:
            application.worker = _start_realtime_worker(control, stop)
        return application
    except BaseException:
        application.close()
        raise


def load_hooks(path: str | None) -> HookRegistry:
    registry = HookRegistry()
    if path:
        module = runpy.run_path(path)
        for name, fn in module.get("guards", {}).items():
            if not callable(fn):
                raise ValueError(f"guard {name} is not callable")
            registry.register_guard(name, fn)
        register = module.get("register_hooks")
        if register is not None:
            register(registry)
    return registry


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--spec", required=True)
    parser.add_argument("--database", default=":memory:")
    parser.add_argument("--hooks", help="Python file exporting guards and/or register_hooks(registry)")
    parser.add_argument("--realtime", action="store_true")
    args = parser.parse_args()
    application = start_application(args.spec, args.database, hooks=load_hooks(args.hooks), realtime=args.realtime)
    try:
        print(f"HTTP_URL={application.http_url}", flush=True)
        print(f"CONTROL_URL={application.control_url}", flush=True)
        sys.stdin.readline()
    except KeyboardInterrupt:
        pass
    finally:
        application.close()


if __name__ == "__main__":
    main()
