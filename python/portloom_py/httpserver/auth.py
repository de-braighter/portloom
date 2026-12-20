"""RS256 (JWKS) and optional HS256 Bearer JWT authentication and scope authorization."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import threading
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from .. import errors, spec

_JWKS_REFRESH_COOLDOWN_SECONDS = 5.0


@dataclass(slots=True)
class SecurityConfig:
    enabled: bool = False
    jwks_url: str = ""
    hmac_secret: str = ""


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode((segment + pad).encode("ascii"))


def _require_http_jwks_url(url: str) -> str:
    trimmed = url.strip()
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        raise errors.unauthorized_error("JWKS URL must use http:// or https:// scheme")
    return trimmed


class Authenticator:
    """Validates Bearer JWTs against a remote JWKS endpoint (RS256) or HS256 secret."""

    def __init__(self, cfg: SecurityConfig) -> None:
        self._cfg = cfg
        self._lock = threading.RLock()
        self._keys: dict[str, rsa.RSAPublicKey] = {}
        self._last_refresh_mono: float | None = None

    @property
    def enabled(self) -> bool:
        return self._cfg.enabled

    def _has_verifier(self) -> bool:
        return bool(self._cfg.jwks_url.strip() or self._cfg.hmac_secret.strip())

    def authenticate_and_authorize(
        self,
        op: spec.PathOperation,
        headers: dict[str, str],
    ) -> dict[str, Any] | None:
        return self._authenticate_operation(
            op.operation_id,
            op.has_security,
            op.required_scopes,
            headers,
        )

    def authenticate_scopes(
        self,
        operation_id: str,
        required_scopes: list[str],
        headers: dict[str, str],
    ) -> dict[str, Any] | None:
        return self._authenticate_operation(operation_id, True, required_scopes, headers)

    def _authenticate_operation(
        self,
        operation_id: str,
        has_security: bool,
        required_scopes: list[str],
        headers: dict[str, str],
    ) -> dict[str, Any] | None:
        auth_header = headers.get("authorization", "")
        has_bearer = auth_header[:7].lower() == "bearer "
        token = auth_header[7:].strip() if has_bearer else ""

        if not self._cfg.enabled:
            if has_bearer and token and self._has_verifier():
                return self._verify_jwt(token)
            return None

        if not has_security:
            if has_bearer and token and self._has_verifier():
                return self._verify_jwt(token)
            return None

        if not has_bearer or not token:
            raise errors.unauthorized_error(
                f"Missing Bearer token for secured operation '{operation_id}'"
            )

        actor = self._verify_jwt(token)
        granted: set[str] = set()
        for val in actor.get("scopes") or []:
            if isinstance(val, str):
                granted.add(val)

        for req_scope in required_scopes:
            if req_scope not in granted:
                raise errors.forbidden_error(req_scope, operation_id)
        return actor

    def _verify_jwt(self, token: str) -> dict[str, Any]:
        parts = token.split(".")
        if len(parts) != 3:
            raise errors.unauthorized_error("Malformed JWT token")
        try:
            header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
            claims = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
            sig_bytes = _b64url_decode(parts[2])
        except Exception as exc:
            raise errors.unauthorized_error("Malformed JWT encoding") from exc
        if not isinstance(header, dict) or not isinstance(claims, dict):
            raise errors.unauthorized_error("Invalid JWT JSON structure")

        alg = str(header.get("alg") or "")
        kid = str(header.get("kid") or "") or "default"
        signing_input = f"{parts[0]}.{parts[1]}".encode("ascii")

        if alg == "RS256":
            self._verify_rs256(kid, signing_input, sig_bytes)
        elif alg == "HS256":
            self._verify_hs256(signing_input, sig_bytes)
        else:
            raise errors.unauthorized_error(f"Unsupported JWT alg: {alg}")

        exp = claims.get("exp")
        if not isinstance(exp, (int, float)) or isinstance(exp, bool) or not math.isfinite(float(exp)):
            raise errors.unauthorized_error("JWT token is missing required 'exp' claim")
        if time.time() > float(exp) + 5.0:
            raise errors.unauthorized_error("JWT token has expired")

        user_id = str(claims.get("userId") or claims.get("sub") or "00000000-0000-0000-0000-000000000001")
        actor: dict[str, Any] = {"userId": user_id}
        for key in ("tenantId", "email", "displayName"):
            val = claims.get(key)
            if isinstance(val, str) and val:
                actor[key] = val

        raw_roles = claims.get("roles")
        actor["roles"] = [r for r in raw_roles if isinstance(r, str)] if isinstance(raw_roles, list) else []

        raw_scopes = claims.get("scopes")
        if isinstance(raw_scopes, list):
            actor["scopes"] = [s for s in raw_scopes if isinstance(s, str)]
        elif isinstance(claims.get("scope"), str):
            actor["scopes"] = [s for s in claims["scope"].split() if s]
        else:
            actor["scopes"] = []
        return actor

    def _verify_hs256(self, signing_input: bytes, sig_bytes: bytes) -> None:
        if not self._cfg.hmac_secret.strip():
            raise errors.unauthorized_error("HS256 token presented but no hmac-secret is configured")
        expected = hmac.new(self._cfg.hmac_secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
        if not hmac.compare_digest(expected, sig_bytes):
            raise errors.unauthorized_error("Invalid JWT signature")

    def _verify_rs256(self, kid: str, signing_input: bytes, sig_bytes: bytes) -> None:
        if not self._cfg.jwks_url.strip():
            raise errors.unauthorized_error("RS256 token presented but no jwks-url is configured")
        jwks_url = _require_http_jwks_url(self._cfg.jwks_url)
        with self._lock:
            pub = self._keys.get(kid)
            if pub is None:
                now_mono = time.monotonic()
                can_refresh = (
                    self._last_refresh_mono is None
                    or (now_mono - self._last_refresh_mono) >= _JWKS_REFRESH_COOLDOWN_SECONDS
                )
                if can_refresh:
                    self._last_refresh_mono = now_mono
                    self._refresh_jwks(jwks_url)
                    pub = self._keys.get(kid)
        if pub is None:
            raise errors.unauthorized_error(f"Unknown JWK kid: {kid}")
        try:
            pub.verify(sig_bytes, signing_input, padding.PKCS1v15(), hashes.SHA256())
        except InvalidSignature as exc:
            raise errors.unauthorized_error("Invalid JWT signature") from exc

    def _refresh_jwks(self, jwks_url: str) -> None:
        _require_http_jwks_url(jwks_url)
        req = urllib.request.Request(jwks_url, headers={"Accept": "application/json"}, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                if resp.status != 200:
                    raise errors.unauthorized_error(f"JWKS endpoint returned HTTP {resp.status}")
                doc = json.loads(resp.read().decode("utf-8"))
        except errors.ProblemError:
            raise
        except Exception as exc:
            raise errors.unauthorized_error("Failed to fetch JWKS") from exc

        keys_list = doc.get("keys") if isinstance(doc, dict) else None
        if not isinstance(keys_list, list):
            raise errors.unauthorized_error("Invalid JWKS JSON document")

        parsed: dict[str, rsa.RSAPublicKey] = {}
        for item in keys_list:
            if not isinstance(item, dict) or item.get("kty") != "RSA":
                continue
            try:
                n_int = int.from_bytes(_b64url_decode(str(item["n"])), "big")
                e_int = int.from_bytes(_b64url_decode(str(item["e"])), "big")
            except Exception:
                continue
            kid = str(item.get("kid") or "") or "default"
            parsed[kid] = rsa.RSAPublicNumbers(e_int, n_int).public_key()

        with self._lock:
            self._keys.update(parsed)
