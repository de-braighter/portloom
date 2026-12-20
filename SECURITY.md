# Security Policy

## Architectural Security Posture

Portloom treats security boundaries as first-class contract invariants rather than optional middleware:

- **Strict Wire Validation & Server-Owned Field Protection:** Malformed formats (`uuid`, `decimal`, `date-time`, portable day-time `duration`, `email`), out-of-range inputs, and unknown properties (`additionalProperties: false`) are rejected before domain hooks execute. Server-owned fields (slice primary key, FSM state field, optimistic-lock version, and `model.addFields` such as `tenantId`) can never be mass-assigned from client wire payloads.
- **Cryptographic Token, Scope & Tenant Enforcement (`-security=true`):** When security is enabled (`-security=true -jwks-url=...` on Go/Rust/Python/Node, or `--portloom.security.enabled=true --portloom.security.jwks-url=...` on Java Spring Boot), compliant runtimes verify RS256 OIDC/JWKS tokens, enforce operation scopes (`401`/`403` RFC 9457 `application/problem+json`), reject requests missing required tenant claims on multi-tenant slices (`403 TENANT_CLAIM_REQUIRED`), isolate rows by `tenantId`, and do not mount demo login endpoints (`404`).
- **Loopback-Only Safe Defaults & Explicit Local Demo Warning:** Runtimes bind to loopback (`127.0.0.1:8080`) by default (use `-addr 0.0.0.0:8080` or `--server.address=0.0.0.0` explicitly for container deployments). Running locally with security disabled prints a prominent startup warning to `stderr` (`PORTLOOM WARNING: security disabled (insecure demo mode)`) and must never be exposed to untrusted networks.
- **Redacted Internal Failure Details:** Unexpected internal or storage failures return a generic HTTP `500 application/problem+json` (`INTERNAL_ERROR`) without leaking SQL queries, DSNs, stack traces, or raw upstream error payloads to callers.
- **Test-Control Port Isolation:** Deterministic E2E control endpoints (`/__portloom/*` for clock advancement and channel draining) bind exclusively to an opt-in isolated loopback port and are disabled by default in production builds.
- **Zero Embedded Scripting:** Portloom YAML manifests intentionally forbid `eval`, embedded expression languages, or dynamic code strings.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for suspected security vulnerabilities.

Report security issues privately via the contact channel listed on **[de-braighter.cloud](https://de-braighter.cloud)** (or via GitHub Private Vulnerability Reporting once enabled on the public repository), including:

1. Affected runtime or schema (`java`, `go`, `rust`, `python`, `node-backend`, `ui`, `win32`, `tui`, `mcp-client`, or `schemas/v1`).
2. Minimal reproduction contract (`openapi.yaml` / `ui.portloom.yaml`) and request sequence.
3. Expected vs. observed security boundary behavior.

We aim to acknowledge reports within **72 hours** and coordinate a tested fix across all affected polyglot runtimes prior to public disclosure.
