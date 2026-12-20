"""End-to-end local HTTP + RS256 JWKS + TestControl + Demo/Composer + CLI handshake tests."""

from __future__ import annotations

import base64
import http.client
import json
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from portloom_py import errors
from portloom_py.httpserver import Authenticator, SecurityConfig

PYTHON_ROOT = Path(__file__).resolve().parents[1]
ORDERS_SPEC = PYTHON_ROOT.parent / "portloom-example-orders" / "src" / "main" / "resources" / "orders.openapi.yaml"


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _int_b64url(val: int) -> str:
    length = (val.bit_length() + 7) // 8
    return _b64url(val.to_bytes(length, "big"))


def _make_rs256_issuer() -> tuple[str, Any, Any]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pub = private_key.public_key().public_numbers()
    jwks = {"keys": [{"kty": "RSA", "kid": "test-k1", "alg": "RS256", "n": _int_b64url(pub.n), "e": _int_b64url(pub.e)}]}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_GET(self) -> None:
            data = json.dumps(jwks).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    host, port = httpd.server_address[:2]

    def sign(claims: dict[str, Any]) -> str:
        header = {"alg": "RS256", "typ": "JWT", "kid": "test-k1"}
        inp = f"{_b64url(json.dumps(header).encode())}.{_b64url(json.dumps(claims).encode())}"
        sig = private_key.sign(inp.encode("ascii"), padding.PKCS1v15(), hashes.SHA256())
        return f"{inp}.{_b64url(sig)}"

    return f"http://{host}:{port}/jwks.json", sign, httpd


def _make_upstream_stub() -> tuple[str, dict[str, int], list[str], Any]:
    counts = {"customer": 0, "credit": 0}
    idemp_keys: list[str] = []
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_GET(self) -> None:
            with lock:
                counts["customer"] += 1
                n = counts["customer"]
            if n <= 2:
                self._write(503, {"detail": "transient"})
                return
            self._write(
                200,
                {
                    "id": "11111111-1111-4111-8111-111111111101",
                    "customerNumber": "CUST-1001",
                    "name": "Acme Industrial GmbH",
                    "blocked": False,
                    "autoApproveLimit": "500.00",
                },
            )

        def do_POST(self) -> None:
            with lock:
                counts["credit"] += 1
                key = self.headers.get("Idempotency-Key") or ""
                if key:
                    idemp_keys.append(key)
            self._write(200, {"solvent": True})

        def _write(self, status: int, body: dict[str, Any]) -> None:
            data = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    host, port = httpd.server_address[:2]
    return f"http://{host}:{port}", counts, idemp_keys, httpd


def _req(url: str, method: str = "GET", body: Any = None, headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], Any]:
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8")
        return err.code, {k.lower(): v for k, v in err.headers.items()}, (json.loads(raw) if raw else None)


def test_cli_handshake_rs256_tenant_isolation_timers_and_demo_routes() -> None:
    jwks_url, sign_jwt, jwks_srv = _make_rs256_issuer()
    stub_url, counts, idemp_keys, stub_srv = _make_upstream_stub()
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "examples.orders",
            "-spec",
            str(ORDERS_SPEC),
            "-addr",
            "127.0.0.1:0",
            "-db-driver",
            "sqlite",
            "-db-dsn",
            ":memory:",
            "-test-control=true",
            "-test-control-host",
            "127.0.0.1",
            "-test-control-port",
            "0",
            "-security=true",
            "-jwks-url",
            jwks_url,
            "-customer-url",
            stub_url,
            "-scoring-url",
            stub_url,
        ],
        cwd=str(PYTHON_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        http_url = ""
        ctrl_url = ""
        assert proc.stdout is not None
        deadline = time.time() + 10
        while time.time() < deadline and (not http_url or not ctrl_url):
            line = proc.stdout.readline().strip()
            if line.startswith("PORTLOOM_HTTP_URL="):
                http_url = line.split("=", 1)[1]
            elif line.startswith("PORTLOOM_CONTROL_URL="):
                ctrl_url = line.split("=", 1)[1]
        assert http_url and ctrl_url

        exp = int(time.time()) + 3600
        tok_a = sign_jwt({"sub": "u1", "tenantId": "11111111-1111-4111-8111-111111111111", "scopes": ["orders:read", "orders:write", "orders:approve", "customers:read"], "roles": ["MANAGER"], "exp": exp})
        tok_b = sign_jwt({"sub": "u2", "tenantId": "22222222-2222-4222-8222-222222222222", "scopes": ["orders:read", "orders:write", "orders:approve", "customers:read"], "roles": ["MANAGER"], "exp": exp})
        tok_ro = sign_jwt({"sub": "u3", "tenantId": "11111111-1111-4111-8111-111111111111", "scopes": ["orders:read"], "roles": ["VIEWER"], "exp": exp})

        # Unauthenticated -> 401
        st, hdrs, err = _req(f"{http_url}/api/orders/search", "POST", {})
        assert st == 401 and hdrs["access-control-expose-headers"] == "ETag" and err["errorCode"] == "AUTHENTICATION_REQUIRED"

        # Insufficient scope -> 403
        st, _, err = _req(f"{http_url}/api/orders", "POST", {"customerId": "11111111-1111-4111-8111-111111111101", "amount": "1490.00", "currency": "EUR", "lines": [{"position": 1, "productId": "33333333-3333-4333-8333-333333333301", "quantity": 2}]}, {"Authorization": f"Bearer {tok_ro}"})
        assert st == 403 and err["errorCode"] == "INSUFFICIENT_SCOPE"

        # Create draft -> 201 + ETag + _allowedFlows
        st, hdrs, draft = _req(
            f"{http_url}/api/orders",
            "POST",
            {"customerId": "11111111-1111-4111-8111-111111111101", "amount": "1490.00", "currency": "EUR", "lines": [{"position": 1, "productId": "33333333-3333-4333-8333-333333333301", "quantity": 2}]},
            {"Authorization": f"Bearer {tok_a}"},
        )
        assert st == 201
        assert hdrs["etag"] == '"0"'
        assert "submitOrder" in draft["_allowedFlows"]
        assert "DRAFT" == draft["status"]
        oid = draft["id"]

        st, _, invalid_id = _req(f"{http_url}/api/orders/{oid.replace('-', '')}", "GET", headers={"Authorization": f"Bearer {tok_a}"})
        assert st == 400 and invalid_id["errorCode"] == "DOMAIN_VALIDATION_FAILED"

        # Tenant isolation -> 404 for buyerB
        st, _, _ = _req(f"{http_url}/api/orders/{oid}", "GET", headers={"Authorization": f"Bearer {tok_b}"})
        assert st == 404

        # Invalid versions and pagination must fail before the runtime executes.
        st, _, err = _req(f"{http_url}/api/orders/{oid}/submit", "POST", headers={"Authorization": f"Bearer {tok_a}", "If-Match": "garbage"})
        assert st == 400 and err["errorCode"] == "DOMAIN_VALIDATION_FAILED"
        st, hdrs, unchanged = _req(f"{http_url}/api/orders/{oid}", headers={"Authorization": f"Bearer {tok_a}"})
        assert st == 200 and hdrs["etag"] == '"0"' and unchanged["status"] == "DRAFT"
        for query in ("page=-1", "size=0", "size=abc"):
            st, _, err = _req(f"{http_url}/api/orders/search?{query}", "POST", {}, {"Authorization": f"Bearer {tok_a}"})
            assert st == 400 and err["errorCode"] == "DOMAIN_VALIDATION_FAILED", query
        st, _, clamped = _req(f"{http_url}/api/orders/search?size=101", "POST", {}, {"Authorization": f"Bearer {tok_a}"})
        assert st == 200 and clamped["size"] == 100

        # Wrong If-Match -> 409
        st, _, err = _req(f"{http_url}/api/orders/{oid}/submit", "POST", headers={"Authorization": f"Bearer {tok_a}", "If-Match": '"99"'})
        assert st == 409 and err["errorCode"] == "OPTIMISTIC_LOCK_CONFLICT"

        # Submit -> relay outbox -> 3 customer retries + 1 scoring call with Idempotency-Key -> UNDER_REVIEW
        st, hdrs, submitted = _req(f"{http_url}/api/orders/{oid}/submit", "POST", headers={"Authorization": f"Bearer {tok_a}", "If-Match": '"0"'})
        assert st == 200 and submitted["status"] == "SUBMITTED" and hdrs["etag"] == '"1"'
        st, _, drained = _req(f"{ctrl_url}/__portloom/channels/drain", "POST", {})
        assert st == 200
        assert drained["deadLetters"] == [], f"Unexpected DLQ entries: {drained['deadLetters']}"
        assert {m["eventType"] for m in drained["messages"]} == {"order.submitted.v1", "review.requested.v1"}, drained
        assert counts["customer"] == 3 and counts["credit"] == 1 and idemp_keys == [oid]

        # Cancel stops timers -> advancing clock 48H emits nothing
        st, _, cancelled = _req(f"{http_url}/api/orders/{oid}/cancel", "POST", headers={"Authorization": f"Bearer {tok_a}"})
        assert st == 200 and cancelled["status"] == "CANCELLED"
        st, _, adv = _req(f"{ctrl_url}/__portloom/clock/advance", "POST", {"duration": "PT48H"})
        assert st == 200 and adv["firedTimers"] == []

        # Sanitized OpenAPI + Demo + Composer routes (security=true gates demo login & enforces composer auth)
        st, _, oas = _req(f"{http_url}/openapi.json")
        assert st == 200 and "x-portloom" not in oas
        st, _, prods = _req(f"{http_url}/api/products")
        assert st == 200 and len(prods) == 3
        st, _, custs = _req(f"{http_url}/api/customers")
        assert st == 200 and len(custs) == 3
        st, hdrs, login_err = _req(f"{http_url}/api/auth/login", "POST", {"email": "dev@portloom.dev", "password": "secret"})
        assert st == 404 and "application/problem+json" in hdrs["content-type"] and login_err["errorCode"] == "RESOURCE_NOT_FOUND"
        st, hdrs, demo_login_err = _req(f"{http_url}/api/demo/auth/login", "POST", {"email": "dev@portloom.dev", "password": "secret"})
        assert st == 404 and "application/problem+json" in hdrs["content-type"] and demo_login_err["errorCode"] == "RESOURCE_NOT_FOUND"
        st, _, cs_unauth = _req(f"{http_url}/api/composer/change-sets/search", "POST", {})
        assert st == 401 and cs_unauth["errorCode"] == "AUTHENTICATION_REQUIRED"
        st, _, cs_page = _req(f"{http_url}/api/composer/change-sets/search", "POST", {}, {"Authorization": f"Bearer {tok_ro}"})
        assert st == 200 and cs_page["totalElements"] == 4
        st, _, cs_forb = _req(f"{http_url}/api/composer/change-sets/lead-statement/promote", "POST", {}, {"Authorization": f"Bearer {tok_ro}"})
        assert st == 403 and cs_forb["errorCode"] == "INSUFFICIENT_SCOPE"

        # P1 Mass-assignment spoofing blocked
        chosen_id = "77777777-7777-4777-8777-777777777777"
        st, _, spoofed = _req(
            f"{http_url}/api/orders",
            "POST",
            {
                "id": chosen_id,
                "tenantId": "22222222-2222-4222-8222-222222222222",
                "status": "APPROVED",
                "version": 99,
                "customerId": "11111111-1111-4111-8111-111111111101",
                "amount": "200.00",
                "currency": "EUR",
                "lines": [{"position": 1, "productId": "33333333-3333-4333-8333-333333333301", "quantity": 1}],
            },
            {"Authorization": f"Bearer {tok_a}"},
        )
        assert st == 201
        assert spoofed["id"] != chosen_id
        assert spoofed["status"] == "DRAFT"
        st, _, _ = _req(f"{http_url}/api/orders/{chosen_id}", "GET", headers={"Authorization": f"Bearer {tok_b}"})
        assert st == 404
        st, _, _ = _req(f"{http_url}/api/orders/{spoofed['id']}", "GET", headers={"Authorization": f"Bearer {tok_b}"})
        assert st == 404
        st, _, _ = _req(f"{http_url}/api/orders/{spoofed['id']}", "GET", headers={"Authorization": f"Bearer {tok_a}"})
        assert st == 200

        # P2 Missing tenantId claim rejected with 403 TENANT_CLAIM_REQUIRED
        tok_no_tenant = sign_jwt({"sub": "u-notenant", "scopes": ["orders:read", "orders:write"], "exp": exp})
        st, hdrs, no_tenant_err = _req(f"{http_url}/api/orders/search", "POST", {}, {"Authorization": f"Bearer {tok_no_tenant}"})
        assert st == 403 and "application/problem+json" in hdrs["content-type"]
        assert no_tenant_err["errorCode"] == "TENANT_CLAIM_REQUIRED"
        assert no_tenant_err["type"] == "https://portloom.dev/problems/tenant-claim-required"
        assert no_tenant_err["title"] == "Tenant Claim Required"

        # JWT hardening: missing exp -> 401; roles & '*' do not grant scopes -> 403; malformed Content-Length -> 400
        tok_no_exp = sign_jwt({"sub": "u1", "tenantId": "11111111-1111-4111-8111-111111111111", "scopes": ["orders:read"]})
        st, _, _ = _req(f"{http_url}/api/orders/search", "POST", {}, {"Authorization": f"Bearer {tok_no_exp}"})
        assert st == 401
        tok_wild = sign_jwt({"sub": "u1", "tenantId": "11111111-1111-4111-8111-111111111111", "roles": ["orders:read"], "scopes": ["*"], "exp": exp})
        st, _, _ = _req(f"{http_url}/api/orders/search", "POST", {}, {"Authorization": f"Bearer {tok_wild}"})
        assert st == 403
        st, hdrs, _ = _req(f"{http_url}/openapi.json", "GET", headers={"Origin": "http://localhost:4200"})
        assert st == 200 and hdrs.get("vary") == "Origin"

        # Malformed Content-Length -> 400 problem+json; >10 MiB Content-Length -> 413 problem+json
        parsed_u = urllib.parse.urlsplit(http_url)
        conn_bad = http.client.HTTPConnection(parsed_u.hostname, parsed_u.port, timeout=5)
        conn_bad.putrequest("POST", "/api/orders/search")
        conn_bad.putheader("Content-Length", "not-an-int")
        conn_bad.endheaders()
        r_bad = conn_bad.getresponse()
        bad_payload = json.loads(r_bad.read().decode("utf-8"))
        conn_bad.close()
        assert r_bad.status == 400 and bad_payload["errorCode"] == "DOMAIN_VALIDATION_FAILED"

        conn_big = http.client.HTTPConnection(parsed_u.hostname, parsed_u.port, timeout=5)
        conn_big.putrequest("POST", "/api/orders/search")
        conn_big.putheader("Content-Length", str(10 * 1024 * 1024 + 1))
        conn_big.endheaders()
        r_big = conn_big.getresponse()
        big_payload = json.loads(r_big.read().decode("utf-8"))
        conn_big.close()
        assert r_big.status == 413 and big_payload["errorCode"] == "PAYLOAD_TOO_LARGE"
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        jwks_srv.shutdown()
        jwks_srv.server_close()
        stub_srv.shutdown()
        stub_srv.server_close()


def test_file_scheme_jwks_rejected_and_500_errors_sanitized() -> None:
    # 500 error sanitization never leaks internal SQL/driver message
    st, prob = errors.to_problem_dict(RuntimeError("SELECT * FROM secret_table WHERE password='abc'"))
    assert st == 500
    assert prob["errorCode"] == "INTERNAL_ERROR"
    assert prob["detail"] == "An unexpected internal error occurred."
    assert "secret_table" not in json.dumps(prob)

    # file:// JWKS URL rejected with 401 (no SSRF)
    jwks_url, sign_jwt, jwks_srv = _make_rs256_issuer()
    try:
        tok = sign_jwt({"sub": "u1", "tenantId": "t1", "scopes": ["orders:read"], "exp": int(time.time()) + 300})
        auth = Authenticator(SecurityConfig(enabled=True, jwks_url="file:///etc/passwd"))
        from portloom_py import spec as spec_mod

        op = spec_mod.PathOperation(
            path="/api/orders/search",
            method="POST",
            operation_id="searchOrders",
            binding=spec_mod.OperationBinding(flow=spec_mod.FlowRef("order", "search")),
            has_security=True,
            required_scopes=["orders:read"],
        )
        try:
            auth.authenticate_and_authorize(op, {"authorization": f"Bearer {tok}"})
            raise AssertionError("Expected ProblemError for file:// JWKS URL")
        except errors.ProblemError as exc:
            assert exc.status == 401
    finally:
        jwks_srv.shutdown()
        jwks_srv.server_close()
