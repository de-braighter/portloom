## Contract-First Order Governance

Portloom drives this entire consumer workspace directly from **four orthogonal UI primitives** paired with an OpenAPI 3.1 service contract.

- **Single source of truth:** Validation rules, enum options, lookup schemas, and finite-state transitions come straight from `orders.openapi.yaml`.
- **Zero-drift Browser-Twin:** Run locally with deterministic in-memory state, real JSON Schema validation, `FilterExpression` search, and live `_allowedFlows` state guards.
- **Enterprise-ready auth flows:** Supports direct sign-in as well as step-up **MFA challenge verification** driven purely by local page states and `switchOn` outcome reactions.

> **Demo Accounts (Browser-Twin):** Sign in with `admin@portloom.dev` / `demo` for direct access, or `mfa@portloom.dev` / `demo` (MFA code `123456`) to test the 2-step verification flow.
