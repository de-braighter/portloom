# Portloom Polyglot Relay & Cross-Matrix Report (`M × N`)

- **Overall Verdict:** **PASS**
- **Timestamp (UTC):** `2026-12-20T16:34:20.480Z`
- **Host Runtime:** Node `v24.18.0` · Platform `win32-x64`
- **Shared Database:** H2 `portloom_relay` (PostgreSQL Wire Port `52543`, TCP JDBC Port `52545`, `MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE`)
- **Security:** RS256 OIDC/JWKS Issuer (`http://127.0.0.1:52548/.well-known/jwks.json`)
- **Upstreams:** Stub Server (`http://127.0.0.1:52549`) — `GET /customers/{id}`, `POST /v2/credit-checks` (`Idempotency-Key`)
- **Contracts:** Unmodified `orders.openapi.yaml` & `orders.ui.portloom.yaml`

## 1. Backend Adapter Registry (Auto-Discovery)

> **Note on Startup Measurements:** `Startup (ms)` records single-run local process readiness time from `spawn()` until `PORTLOOM_HTTP_URL` / `PORTLOOM_CONTROL_URL` emission and `/openapi.json` health readiness on the host machine.

| Backend ID | Language / Stack | Status | Startup (ms) | Endpoint / Reason |
| :--- | :--- | :--- | ---: | :--- |
| `java` | Java 21 / Spring Boot 3 | **ACTIVE** | 3939.3 | `http://127.0.0.1:52551` (Control: `http://127.0.0.1:52550`) |
| `go` | Go 1.26 | **ACTIVE** | 99.9 | `http://127.0.0.1:52555` (Control: `http://127.0.0.1:52554`) |
| `rust` | Rust | **ACTIVE** | 36.4 | `http://127.0.0.1:52559` (Control: `http://127.0.0.1:52558`) |
| `python` | Python 3.14 | **ACTIVE** | 641.2 | `http://127.0.0.1:52565` (Control: `http://127.0.0.1:52563`) |
| `node` | Node.js / TypeScript | **ACTIVE** | 386.3 | `http://127.0.0.1:52570` (Control: `http://127.0.0.1:52569`) |

## 2. Client Driver Registry (Auto-Discovery)

| Client ID | Kind | Status | Description / Reason |
| :--- | :--- | :--- | :--- |
| `angular` | `browser` | **ACTIVE** | Angular 19 UI (Headless CDP) |
| `react` | `browser` | **ACTIVE** | React 19 UI (Headless CDP) |
| `vue` | `browser` | **ACTIVE** | Vue 3 UI (Headless CDP) |
| `win32-uiclient` | `native` | **ACTIVE** | Windows Native Win32 HWND UI (win32kit.AppWindow) |
| `tui` | `cli` | **ACTIVE** | Terminal TUI (tuikit 120x40 ScreenBuffer) |
| `mcp-client` | `mcp` | **ACTIVE** | Headless MCP AI-Agent Client (stdio JSON-RPC 2.0) |
| `http-direct` | `http` | **ACTIVE** | Direct OpenAPI HTTP/JSON Probe |

## 3. Suite A — Olympic Polyglot Relay

- **Relay Order ID:** `7469b838-e7c7-4ae8-995a-7c6debea33e1`
- **Auto-Approve Order ID:** `4035345d-529f-4907-9e59-f1cb4d2c0e4a`
- **Total Duration:** `5621.1 ms`
- **Status:** **PASS**

| Stage | Client | Backend | Operation | HTTP | Order Status | ETag | Latency (ms) | Verdict | Evidence / UI Proof |
| ---: | :--- | :--- | :--- | ---: | :--- | :--- | ---: | :--- | :--- |
| 1 | `angular` | `go` | `createOrderDraft` | 201 | `DRAFT` | `"0"` | 10.4 | **PASS** | status=DRAFT; ETag="0"; _allowedFlows=["submitOrder","cancelOrder"]; uiProof=true; SQL orders=1490.00 EUR v0; SQL order_lines=2; route=/orders/7469b838-e7c7-4ae8-995a-7c6debea33e1, badge=DRAFT |
| 2 | `react` | `rust` | `getOrder -> submitOrder` | 200 | `SUBMITTED` | `"1"` | 30.7 | **PASS** | readMatch=true; status=SUBMITTED; ETag="1"; uiProof=true; outbox(order.submitted.v1)=true; route=/orders/7469b838-e7c7-4ae8-995a-7c6debea33e1, badge=DRAFT, flows=["submitOrder","cancelOrder"] \| route=/orders/7469b838-e7c7-4ae8-995a-7c6debea33e1, badge=SUBMITTED, flows=["managerApprove","cancelOrder"] |
| 3 | `http-direct` | `python` | `If-Match:"0" / auth probes` | 409 | `GUARDED` | `—` | 29.5 | **PASS** | staleIfMatch=409 (OPTIMISTIC_LOCK_CONFLICT); problemJson=true; noToken=401; tamperedJwt=401; missingApproveScope=403; {"type": "https://portloom.dev/problems/optimistic-lock-conflict", "title": "Optimistic Lock Conflict", "status": 409, "detail": "Concurrent modification detected on order '7469b838-e7c7-4ae8-995a-7c6debea33e1': expected version 0 but found 1", "errorCode": "OPTIMISTIC_LOCK_CONFLICT", "aggregate": "order", "aggregateId": "7469b838-e7c7-4ae8-995a-7c6debea33e1", "expectedVersion": 0, "actualVersion": 1} |
| 4 | `outbox-relay` | `node` | `POST /__portloom/channels/drain` | 200 | `UNDER_REVIEW` | `"2"` | 65.5 | **PASS** | customer.read=1; scoring.creditCheck=1 (Idempotency-Key=true); status=UNDER_REVIEW; ETag="2"; activeTimers=2 |
| 5 | `vue` | `java` | `managerApprove` | 200 | `APPROVED` | `"3"` | 40.0 | **PASS** | status=APPROVED; ETag="3"; _allowedFlows=[]; uiProof=true; activeTimers=0; route=/orders/7469b838-e7c7-4ae8-995a-7c6debea33e1, badge=APPROVED, flows=[] |
| 6 | `http-direct` | `java+go+rust+python+node` | `GET /api/orders/{id} (parallel)` | 200 | `APPROVED` | `"3"` | 22.9 | **PASS** | java=IDENTICAL; go=IDENTICAL; rust=IDENTICAL; python=IDENTICAL; node=IDENTICAL |
| 7 | `win32-uiclient+mcp-client+tui` | `python->java->rust->go` | `createDraft -> submit -> outbox evaluate -> TUI read` | 200 | `APPROVED` | `"2"` | 41.7 | **PASS** | amount=120.00 EUR; create=201; submit=200; status=APPROVED; ETag="2"; uiProof=true; win32kit.HWND(0xfd0bb2) route=/orders/4035345d-529f-4907-9e59-f1cb4d2c0e4a controls=29 badge=DRAFT flows=[submitOrder cancelOrder] \| MCP tools/call portloom_act(submitOrder) \| tuikit.ScreenBuffer(120x40) route=/orders/4035345d-529f-4907-9e59-f1cb4d2c0e4a status=APPROVED header=╭──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮ |

### Cross-Backend Final Parity Sweep

| Backend | HTTP | Status | Amount | Lines | ETag | `_allowedFlows` | Latency (ms) | Parity |
| :--- | ---: | :--- | :--- | ---: | :--- | :--- | ---: | :--- |
| `java` | 200 | `APPROVED` | `1490.00 EUR` | 2 | `"3"` | `[]` | 22.9 | **IDENTICAL** |
| `go` | 200 | `APPROVED` | `1490.00 EUR` | 2 | `"3"` | `[]` | 17.6 | **IDENTICAL** |
| `rust` | 200 | `APPROVED` | `1490.00 EUR` | 2 | `"3"` | `[]` | 16.3 | **IDENTICAL** |
| `python` | 200 | `APPROVED` | `1490.00 EUR` | 2 | `"3"` | `[]` | 18.2 | **IDENTICAL** |
| `node` | 200 | `APPROVED` | `1490.00 EUR` | 2 | `"3"` | `[]` | 18.7 | **IDENTICAL** |

### Upstream Calls & Outbox Events (Suite A)

- **Outbox Events:** `order.approved.v1`, `order.submitted.v1`, `order.approved.v1`, `order.submitted.v1`, `review.requested.v1`
- **Upstream Calls (17):**
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.read`: `GET /customers/11111111-1111-4111-8111-111111111101`
  - `scoring.creditCheck`: `POST /v2/credit-checks` · `Idempotency-Key: 7469b838-e7c7-4ae8-995a-7c6debea33e1`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`
  - `scoring.creditCheck`: `POST /v2/credit-checks` · `Idempotency-Key: 4035345d-529f-4907-9e59-f1cb4d2c0e4a`
  - `customer.read`: `GET /customers/11111111-1111-4111-8111-111111111101`
  - `customer.search`: `GET /customers`
  - `customer.search`: `GET /customers`

## 4. Suite B — Cross-Matrix Compatibility Sweep (`M × N`)

- **Total Duration:** `51963.4 ms`
- **Combinations:** 35 (35 PASS, 0 FAIL)

| Client \ Backend | `java` | `go` | `rust` | `python` | `node` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `angular` | **PASS** (3056 ms) | **PASS** (3130 ms) | **PASS** (2903 ms) | **PASS** (3089 ms) | **PASS** (2979 ms) |
| `react` | **PASS** (2209 ms) | **PASS** (2468 ms) | **PASS** (2226 ms) | **PASS** (2285 ms) | **PASS** (2261 ms) |
| `vue` | **PASS** (2524 ms) | **PASS** (2441 ms) | **PASS** (2480 ms) | **PASS** (2488 ms) | **PASS** (2439 ms) |
| `win32-uiclient` | **PASS** (667 ms) | **PASS** (617 ms) | **PASS** (647 ms) | **PASS** (626 ms) | **PASS** (678 ms) |
| `tui` | **PASS** (293 ms) | **PASS** (185 ms) | **PASS** (185 ms) | **PASS** (218 ms) | **PASS** (313 ms) |
| `mcp-client` | **PASS** (1537 ms) | **PASS** (1505 ms) | **PASS** (1461 ms) | **PASS** (1551 ms) | **PASS** (1541 ms) |
| `http-direct` | **PASS** (110 ms) | **PASS** (77 ms) | **PASS** (92 ms) | **PASS** (140 ms) | **PASS** (136 ms) |

### Detailed Results per Combination

| Client | Backend | Verdict | Create (ms) | Read (ms) | Submit (ms) | Stale 409 | Approve (ms) | Total (ms) | Verified Transitions |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `angular` | `java` | **PASS** | 31.3 | 32.7 | 18.6 | 409 | 19.9 | 3055.7 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `angular` | `go` | **PASS** | 8.3 | 23.9 | 10.1 | 409 | 14.4 | 3129.8 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `angular` | `rust` | **PASS** | 8.9 | 26.3 | 10.7 | 409 | 12.9 | 2902.8 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `angular` | `python` | **PASS** | 10.0 | 30.2 | 18.0 | 409 | 17.2 | 3088.8 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `angular` | `node` | **PASS** | 11.9 | 26.8 | 12.5 | 409 | 13.9 | 2978.7 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `react` | `java` | **PASS** | 17.9 | 11.9 | 16.1 | 409 | 15.9 | 2209.1 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `react` | `go` | **PASS** | 8.7 | 8.8 | 10.9 | 409 | 314.0 | 2468.4 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `react` | `rust` | **PASS** | 10.0 | 10.9 | 14.2 | 409 | 12.9 | 2226.0 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `react` | `python` | **PASS** | 11.4 | 11.4 | 14.8 | 409 | 26.5 | 2285.0 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `react` | `node` | **PASS** | 9.7 | 11.5 | 14.6 | 409 | 16.8 | 2261.2 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `vue` | `java` | **PASS** | 12.0 | 34.7 | 11.8 | 409 | 15.1 | 2523.8 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `vue` | `go` | **PASS** | 7.5 | 37.6 | 8.5 | 409 | 11.6 | 2440.6 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `vue` | `rust` | **PASS** | 8.5 | 31.6 | 9.3 | 409 | 12.9 | 2480.1 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `vue` | `python` | **PASS** | 9.5 | 31.5 | 16.5 | 409 | 20.0 | 2487.6 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `vue` | `node` | **PASS** | 7.7 | 31.3 | 11.0 | 409 | 16.6 | 2439.4 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `win32-uiclient` | `java` | **PASS** | 5.7 | 3.5 | 7.0 | 409 | 6.7 | 666.5 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `win32-uiclient` | `go` | **PASS** | 3.2 | 1.6 | 5.2 | 409 | 6.2 | 617.3 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `win32-uiclient` | `rust` | **PASS** | 2.5 | 1.1 | 3.5 | 409 | 4.4 | 646.7 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `win32-uiclient` | `python` | **PASS** | 4.5 | 2.5 | 7.1 | 409 | 9.3 | 626.0 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `win32-uiclient` | `node` | **PASS** | 3.9 | 3.4 | 8.5 | 409 | 5.9 | 678.1 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `tui` | `java` | **PASS** | 6.7 | 4.5 | 7.9 | 409 | 10.1 | 292.5 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `tui` | `go` | **PASS** | 2.5 | 1.8 | 5.0 | 409 | 7.5 | 184.9 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `tui` | `rust` | **PASS** | 1.5 | 1.5 | 3.5 | 409 | 4.6 | 184.8 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `tui` | `python` | **PASS** | 5.0 | 2.5 | 6.8 | 409 | 9.1 | 217.5 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `tui` | `node` | **PASS** | 3.3 | 3.4 | 5.9 | 409 | 8.1 | 313.3 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `mcp-client` | `java` | **PASS** | 35.0 | 11.5 | 34.8 | 409 | 31.3 | 1536.9 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `mcp-client` | `go` | **PASS** | 17.4 | 13.1 | 33.0 | 409 | 34.5 | 1505.2 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `mcp-client` | `rust` | **PASS** | 31.2 | 7.7 | 34.1 | 409 | 27.4 | 1461.4 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `mcp-client` | `python` | **PASS** | 34.6 | 15.0 | 27.3 | 409 | 35.6 | 1551.4 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `mcp-client` | `node` | **PASS** | 28.8 | 13.4 | 28.5 | 409 | 30.5 | 1541.4 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `http-direct` | `java` | **PASS** | 19.8 | 14.2 | 13.2 | 409 | 12.0 | 110.1 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `http-direct` | `go` | **PASS** | 6.4 | 5.0 | 5.2 | 409 | 19.7 | 77.4 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `http-direct` | `rust` | **PASS** | 17.0 | 5.1 | 11.2 | 409 | 5.4 | 92.4 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `http-direct` | `python` | **PASS** | 21.5 | 7.6 | 27.6 | 409 | 14.7 | 140.0 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
| `http-direct` | `node` | **PASS** | 22.7 | 6.9 | 26.1 | 409 | 24.6 | 136.2 | createDraft(DRAFT) → read(DRAFT) → submit(SUBMITTED) → If-Match(409) → drain(UNDER_REVIEW) → approve(APPROVED) |
