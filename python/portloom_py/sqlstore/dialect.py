"""Database dialects, thread-safe connection wrapper (pg8000 + sqlite3), and portable encoders."""

from __future__ import annotations

import queue
import sqlite3
import ssl
import threading
import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Callable, TypeVar

import pg8000.dbapi

T = TypeVar("T")


class Dialect(str, Enum):
    POSTGRES = "postgres"
    SQLITE = "sqlite"

    def placeholder(self, _index: int) -> str:
        return "%s" if self == Dialect.POSTGRES else "?"

    def timestamp_param(self, dt: datetime) -> str:
        utc = dt.astimezone(timezone.utc)
        if self == Dialect.SQLITE:
            return utc.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        # UTC text format works reliably across PostgreSQL and H2 PgServer.
        return utc.strftime("%Y-%m-%d %H:%M:%S.%f")

    def bool_param(self, val: bool) -> Any:
        if self == Dialect.SQLITE:
            return 1 if val else 0
        return bool(val)


def parse_timestamp(raw: Any) -> datetime:
    if isinstance(raw, datetime):
        if raw.tzinfo is None:
            return raw.replace(tzinfo=timezone.utc)
        return raw.astimezone(timezone.utc)
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str):
        text = raw.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        for candidate in (text, text.replace(" ", "T")):
            try:
                parsed = datetime.fromisoformat(candidate)
                if parsed.tzinfo is None:
                    return parsed.replace(tzinfo=timezone.utc)
                return parsed.astimezone(timezone.utc)
            except ValueError:
                pass
        for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
            try:
                return datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
            except ValueError:
                pass
    return datetime.fromtimestamp(0, tz=timezone.utc)


def parse_bool(raw: Any) -> bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return raw != 0
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str):
        return raw.strip().lower() in {"true", "t", "1", "yes"}
    return False


@dataclass(slots=True)
class _PostgresConfig:
    host: str
    port: int
    user: str
    password: str
    database: str
    ssl_context: ssl.SSLContext | None


def _parse_postgres_dsn(dsn: str) -> _PostgresConfig:
    parsed = urllib.parse.urlparse(dsn)
    if parsed.scheme not in {"postgres", "postgresql"}:
        raise ValueError(f"unsupported postgres DSN scheme {parsed.scheme!r}")
    query = urllib.parse.parse_qs(parsed.query)
    sslmode = (query.get("sslmode") or ["prefer"])[0].lower()
    ssl_ctx: ssl.SSLContext | None = None
    if sslmode in {"require", "verify-ca", "verify-full"}:
        ssl_ctx = ssl.create_default_context()
    return _PostgresConfig(
        host=parsed.hostname or "127.0.0.1",
        port=parsed.port or 5432,
        user=urllib.parse.unquote(parsed.username or ""),
        password=urllib.parse.unquote(parsed.password or ""),
        database=urllib.parse.unquote(parsed.path.lstrip("/")),
        ssl_context=ssl_ctx,
    )


class SqlDatabase:
    """Portable DB facade handling thread-safe sqlite3 and pooled pg8000 connections."""

    def __init__(self, dialect: Dialect, dsn: str, max_pool_size: int = 16) -> None:
        self.dialect = dialect
        self.dsn = dsn
        self._lock = threading.RLock()
        self._local = threading.local()
        self._closed = False
        self._pg_cfg: _PostgresConfig | None = None
        self._pg_pool: queue.LifoQueue[Any] = queue.LifoQueue()
        self._pg_sem = threading.BoundedSemaphore(max(max_pool_size, 1))
        self._pg_all_conns: set[Any] = set()
        self._sqlite_conn: sqlite3.Connection | None = None

        if dialect == Dialect.SQLITE:
            is_uri = dsn.startswith("file:")
            self._sqlite_conn = sqlite3.connect(
                dsn,
                uri=is_uri,
                check_same_thread=False,
                isolation_level=None,
            )
        else:
            self._pg_cfg = _parse_postgres_dsn(dsn)
            # Fail fast on unreachable endpoint and warm the pool with 1 idle connection.
            warm = self._acquire_pg_conn()
            self._release_pg_conn(warm)

    def _acquire_pg_conn(self) -> Any:
        self._pg_sem.acquire()
        try:
            while True:
                try:
                    return self._pg_pool.get_nowait()
                except queue.Empty:
                    break
            assert self._pg_cfg is not None
            conn = pg8000.dbapi.connect(
                user=self._pg_cfg.user,
                password=self._pg_cfg.password,
                host=self._pg_cfg.host,
                port=self._pg_cfg.port,
                database=self._pg_cfg.database,
                ssl_context=self._pg_cfg.ssl_context,
            )
            conn.autocommit = True
            with self._lock:
                if self._closed:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    raise RuntimeError("SqlDatabase is closed")
                self._pg_all_conns.add(conn)
            return conn
        except BaseException:
            self._pg_sem.release()
            raise

    def _release_pg_conn(self, conn: Any, *, broken: bool = False) -> None:
        try:
            with self._lock:
                is_closed = self._closed
            if broken or is_closed:
                with self._lock:
                    self._pg_all_conns.discard(conn)
                try:
                    conn.close()
                except Exception:
                    pass
            else:
                try:
                    conn.autocommit = True
                    self._pg_pool.put_nowait(conn)
                except Exception:
                    with self._lock:
                        self._pg_all_conns.discard(conn)
                    try:
                        conn.close()
                    except Exception:
                        pass
        finally:
            self._pg_sem.release()

    def execute(self, query: str, params: list[Any] | tuple[Any, ...] = ()) -> int:
        if self.dialect == Dialect.SQLITE:
            assert self._sqlite_conn is not None
            with self._lock:
                cur = self._sqlite_conn.execute(query, tuple(params))
                return cur.rowcount
        tx_conn = getattr(self._local, "tx_pg_conn", None)
        borrowed = tx_conn is None
        conn = self._acquire_pg_conn() if borrowed else tx_conn
        broken = False
        cur = None
        try:
            cur = conn.cursor()
            if params:
                cur.execute(query, tuple(params))
            else:
                cur.execute(query)
            return cur.rowcount if cur.rowcount is not None else 0
        except (pg8000.dbapi.InterfaceError, OSError):
            broken = True
            raise
        finally:
            if cur is not None:
                try:
                    cur.close()
                except Exception:
                    pass
            if borrowed:
                self._release_pg_conn(conn, broken=broken)

    def query_all(self, query: str, params: list[Any] | tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        if self.dialect == Dialect.SQLITE:
            assert self._sqlite_conn is not None
            with self._lock:
                cur = self._sqlite_conn.execute(query, tuple(params))
                return list(cur.fetchall())
        tx_conn = getattr(self._local, "tx_pg_conn", None)
        borrowed = tx_conn is None
        conn = self._acquire_pg_conn() if borrowed else tx_conn
        broken = False
        cur = None
        try:
            cur = conn.cursor()
            if params:
                cur.execute(query, tuple(params))
            else:
                cur.execute(query)
            return list(cur.fetchall())
        except (pg8000.dbapi.InterfaceError, OSError):
            broken = True
            raise
        finally:
            if cur is not None:
                try:
                    cur.close()
                except Exception:
                    pass
            if borrowed:
                self._release_pg_conn(conn, broken=broken)

    def query_one(self, query: str, params: list[Any] | tuple[Any, ...] = ()) -> tuple[Any, ...] | None:
        rows = self.query_all(query, params)
        return rows[0] if rows else None

    def run_in_tx(self, fn: Callable[[], T]) -> T:
        depth = int(getattr(self._local, "tx_depth", 0))
        if depth > 0:
            return fn()

        if self.dialect == Dialect.SQLITE:
            assert self._sqlite_conn is not None
            with self._lock:
                self._sqlite_conn.execute("BEGIN")
                self._local.tx_depth = 1
                try:
                    result = fn()
                except BaseException:
                    try:
                        self._sqlite_conn.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                    raise
                else:
                    self._sqlite_conn.execute("COMMIT")
                    return result
                finally:
                    self._local.tx_depth = 0

        conn = self._acquire_pg_conn()
        broken = False
        conn.autocommit = False
        self._local.tx_pg_conn = conn
        self._local.tx_depth = 1
        try:
            result = fn()
        except BaseException:
            try:
                conn.rollback()
            except Exception:
                broken = True
            raise
        else:
            try:
                conn.commit()
            except Exception:
                broken = True
                raise
            return result
        finally:
            self._local.tx_depth = 0
            self._local.tx_pg_conn = None
            self._release_pg_conn(conn, broken=broken)

    def close(self) -> None:
        with self._lock:
            self._closed = True
            if self._sqlite_conn is not None:
                try:
                    self._sqlite_conn.close()
                finally:
                    self._sqlite_conn = None
            while True:
                try:
                    self._pg_pool.get_nowait()
                except queue.Empty:
                    break
            for conn in list(self._pg_all_conns):
                try:
                    conn.close()
                except Exception:
                    pass
            self._pg_all_conns.clear()


def open_db(driver: str, dsn: str) -> SqlDatabase:
    """Open a portable SqlDatabase using postgres (pg8000) or sqlite (stdlib sqlite3)."""
    normalized = driver.strip().lower()
    if normalized in {"postgres", "postgresql", "pgx", "pg8000"}:
        return SqlDatabase(Dialect.POSTGRES, dsn)
    if normalized in {"sqlite", "sqlite3"}:
        return SqlDatabase(Dialect.SQLITE, dsn)
    raise ValueError(f"unsupported db driver {driver!r} (expected postgres or sqlite)")
