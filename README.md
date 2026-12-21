# Portloom

> **Declare topology. Write only the delta.**  
> One OpenAPI 3.1 contract · 4 core backend primitives · 4 core UI primitives · Zero generated controller/repository boilerplate.  
> **Showroom & Live YAML Playground:** [portloom.de-braighter.cloud](https://portloom.de-braighter.cloud) · **Repository:** [github.com/de-braighter/portloom](https://github.com/de-braighter/portloom) · **License:** [Apache-2.0](LICENSE)

Portloom is a language-, framework-, and design-system-neutral **Declarative Hexagonal Flow, State-Machine & UI Engine** built directly on **OpenAPI 3.1** and **JSON Schema Draft 2020-12**.

Instead of using AI or code generators to inflate repositories with thousands of lines of duplicated controllers, DTOs, mappers, entities, services, forms, and brittle CSS-selector E2E tests, Portloom separates **structural topology** (declared once in schema-verified YAML) from **pure domain deltas** (small, framework-free functions and bespoke presentation widgets).

```mermaid
flowchart LR
  OA["orders.openapi.yaml<br/>(OpenAPI 3.1 + x-portloom v1.0)"]
  UI["orders.ui.portloom.yaml<br/>(4 Core UI Primitives)"]
  E2E["orders.e2e.portloom.yaml<br/>orders.ui-e2e.portloom.yaml"]

  subgraph Backends["5 Compliant Backends (21/21 Black-Box E2E)"]
    B1["Rust (axum + tokio)"]
    B2["Go 1.26 (net/http)"]
    B3["Python 3.13+ (portloom_py)"]
    B4["Node.js 24 / TypeScript"]
    B5["Java 21 / Spring Boot 3"]
  end

  subgraph Clients["6 UI & Agent Clients + Direct HTTP"]
    C1["Angular 19 (Web)"]
    C2["React 19 (Web)"]
    C3["Vue 3 (Web)"]
    C4["Windows Native Win32 (HWND .exe)"]
    C5["Terminal TUI (120x40 ANSI / SSH)"]
    C6["Headless MCP AI-Agent (JSON-RPC 2.0)"]
  end

  OA --> Backends
  OA --> Clients
  UI --> Clients
  E2E -.->|"35 / 35 Matrix & Olympic Relay"| Backends
  E2E -.->|"Selector-Free Verification"| Clients
```

---

## Verified `5 × 7` Polyglot Proof Matrix (`35 / 35 PASS`)

Every row and column in this repository consumes the **exact same unchanged YAML files** ([`orders.openapi.yaml`](portloom-example-orders/src/main/resources/orders.openapi.yaml), [`orders.e2e.portloom.yaml`](portloom-example-orders/src/test/resources/orders.e2e.portloom.yaml), [`orders.ui.portloom.yaml`](ui/examples/orders-ui/contracts/orders.ui.portloom.yaml), and [`orders.ui-e2e.portloom.yaml`](ui/examples/orders-ui/contracts/orders.ui-e2e.portloom.yaml)) — verified live in [`relay/MATRIX-REPORT.md`](relay/MATRIX-REPORT.md) (which also records per-run local process readiness startup measurements across all five runtimes, from native Rust/Go through Java 21 Spring Boot):

| Client \ Backend | Rust | Go 1.26 | Python 3.13+ | Node.js 24 / TS | Java 21 / Spring Boot 3 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Angular 19** *(Headless Chromium · Semantic A11y & WCAG 1.4.3 4.5:1 Contrast Audit)* | PASS | PASS | PASS | PASS | PASS |
| **React 19** *(Headless Chromium · Semantic A11y & WCAG 1.4.3 4.5:1 Contrast Audit)* | PASS | PASS | PASS | PASS | PASS |
| **Vue 3** *(Headless Chromium · Semantic A11y & WCAG 1.4.3 4.5:1 Contrast Audit)* | PASS | PASS | PASS | PASS | PASS |
| **Windows Native Win32 (`HWND`)** *(0 WebView / 0 HTML)* | PASS | PASS | PASS | PASS | PASS |
| **Terminal TUI (`120×40` ANSI / SSH)** *(0 Browser)* | PASS | PASS | PASS | PASS | PASS |
| **Headless MCP AI-Agent** *(stdio JSON-RPC 2.0)* | PASS | PASS | PASS | PASS | PASS |
| **Direct OpenAPI 3.1 Probe** *(RFC 9457 + `ETag` + JWKS)* | PASS | PASS | PASS | PASS | PASS |

### The Olympic Polyglot Relay (`relay/`)

In [`relay/`](relay), **all 5 backend processes run concurrently** against **one shared H2 database** speaking the PostgreSQL wire protocol (`PgServer`) + TCP JDBC and **one RS256 OIDC/JWKS issuer**, passing a single live `Order` (`1490.00 EUR`, 2 line items) across languages and UIs without modifying a single byte of YAML:

1. **Angular 19 → Go:** Creates `DRAFT` order (`ETag: "0"`, `_allowedFlows: ["submitOrder", "cancelOrder"]`).
2. **React 19 → Rust:** Reads the Go-persisted order, executes `submitOrder` (`SUBMITTED`, `ETag: "1"`), and writes `order.submitted.v1` into the shared transactional outbox.
3. **Concurrency & JWT Guard → Python:** Rejects stale `If-Match: "0"` with `409 OPTIMISTIC_LOCK_CONFLICT` (`application/problem+json`) and enforces RS256 JWT scopes (`401`/`403`).
4. **Outbox Worker → Node.js / TypeScript:** Drains the Rust-written outbox event, calls `customerDirectory` + idempotent `fraudScoring` (`Idempotency-Key`), and arms 2 transactional SLA timers (`UNDER_REVIEW`, `ETag: "2"`).
5. **Vue 3 → Java 21 Spring Boot:** Executes `managerApprove` (`APPROVED`, `ETag: "3"`), cancels active timers, and passes a simultaneous 5-language JSON key-set & value parity check (`java = go = rust = python = node = IDENTICAL`).

---

## The `4 + 4 + Witness` Metamodel

Portloom resists DSL bloat. Syntactic sugar (`templates: [crud.read, crud.search]` and `workspaces`) desugars deterministically into a **4-primitive core execution/composition model per layer** (supported by top-level container metadata for `context`, `types`, `upstreams`, `channels`, `navigation`, and page `shell` layouts), governed by four strict Draft 2020-12 JSON Schemas in [`schemas/v1/`](schemas/v1):

| Layer | Canonical Schema | 4 Core Primitives & Supporting Container Model |
| :--- | :--- | :--- |
| **Backend (`x-portloom` v1.0)** | [`schemas/v1/x-portloom.schema.json`](schemas/v1/x-portloom.schema.json) | `Projection` · `AdapterBinding` (`relational \| document \| http`) · `Flow` (FSM, `when.guards`, `when.blockedReason` → `_allowedFlows` & `_blockedFlows`) · `Triggers` (`messages`, `timers`), plus `context`, `types`, `upstreams`, and `channels` |
| **Consumer & UI (`ui.portloom.yaml` v1.0)** | [`schemas/v1/ui-portloom.schema.json`](schemas/v1/ui-portloom.schema.json) | `FieldHint` · `PageDefinition` (shells incl. 4-zone `studio-workbench` & local UI `states`) · `Block` (`content \| view \| act \| custom`) · `Reaction` (`switchOn`, navigation, toasts), plus `navigation` and `workspaces` macros |
| **API Black-Box E2E (`e2e.portloom.yaml` v1.0)** | [`schemas/v1/e2e-portloom.schema.json`](schemas/v1/e2e-portloom.schema.json) | `Actors` · `Fixtures` · `Witnesses` (opaque hook pass/fail inputs) · `Scenarios` (+ automatic Layer-0 boundary & tenant-isolation synthesis) |
| **UI & Full-Stack E2E (`ui-e2e.portloom.yaml` v1.0)** | [`schemas/v1/ui-e2e-portloom.schema.json`](schemas/v1/ui-e2e-portloom.schema.json) | Selector-free semantic witnesses & journeys verified across **Headless Chromium (Semantic A11y & WCAG 1.4.3 4.5:1 Contrast Audit)**, **Native Win32 `HWND` messages**, **2D Terminal ScreenBuffers**, and **MCP JSON-RPC** |

> **AI-Agent Ready:** Point any LLM or coding agent at [`ui/site/public/llms-full.txt`](ui/site/public/llms-full.txt) (served at `https://portloom.de-braighter.cloud/llms-full.txt`) for the complete single-file handbook and normative schemas.

---

## Resource profile authoring

[Resource profiles](resource-profile/README.md) are an optional compact authoring contract for relational resources, explicit public flows, timers and workspaces. A deterministic compiler produces the existing OpenAPI and UI contracts. The local application host starts them with the existing Node or Python engine and generic React workspace.

See the [canonical profile schema](schemas/v1/resource-profile.schema.json) and the compiler and host commands in the resource profile guide.

## Repository Layout

| Path | Description |
| :--- | :--- |
| [`schemas/v1/`](schemas/v1) | Canonical Draft 2020-12 JSON Schemas (`x-portloom`, `ui-portloom`, `e2e-portloom`, `ui-e2e-portloom`). |
| [`portloom-*`](pom.xml) | **Java 21 / Spring Boot 3** reference engine (`portloom-core`, `portloom-spec`, `portloom-codegen`, `portloom-maven-plugin`, `portloom-runtime`, `portloom-testkit-inmemory`, `portloom-spring-boot-starter`, `portloom-e2e`, `portloom-example-orders`). |
| [`go/`](go) | **Go 1.26** CGo-free runtime, codegen, Postgres/SQLite adapter, and `orders-go` example. |
| [`rust/`](rust) | **Rust** (`axum` + `tokio`) native runtime and `orders-rust` example. |
| [`python/`](python) | **Python 3.13+** (`portloom_py`) runtime with pure `dataclass`/`Protocol` delta hooks. |
| [`node-backend/`](node-backend) | **TypeScript / Node.js 24** Web-Standard `fetch` backend runtime (`pg` + `node:sqlite`). |
| [`ui/`](ui) | Web workspace: `@portloom/client-core`, `@portloom/ui-codegen`, `@portloom/angular`, `@portloom/angular-bootstrap`, `@portloom/react`, `@portloom/vue`, `@portloom/ui-e2e`, example apps (`orders-ui`, `orders-ui-react`, `orders-ui-vue`), and [`ui/site`](ui/site) (Showroom, Docs & Live YAML Playground). |
| [`win32/`](win32) | **Windows Native Win32 (`HWND`)** desktop client (`user32.dll`/`gdi32.dll`/`dwmapi.dll`, 0 WebView/HTML) + `win32e2e` runner. |
| [`tui/`](tui) | **Terminal UI (TUI)** 24-bit ANSI/Unicode console & SSH workbench + `tuie2e` 2D `ScreenBuffer` E2E runner. |
| [`mcp-client/`](mcp-client) | **Headless MCP AI-Agent Adapter** exposing any `ui.portloom.yaml` + `openapi.yaml` pair as stateful JSON-RPC 2.0 MCP tools. |
| [`relay/`](relay) | **`5 × 7` Cross-Matrix & Olympic Polyglot Relay** orchestrator generating [`relay/MATRIX-REPORT.md`](relay/MATRIX-REPORT.md). |

---

## Quickstart Commands

### 1. Showroom, Documentation & Live YAML Playground (`@portloom/site`)
```bash
cd ui
npm install
npm run build
npm run dev:site   # http://localhost:4300
```

### 2. Web Frontends (Angular `4200`, React `4201`, Vue `4202`) & Headless Chromium E2E
```bash
cd ui
npm test           # Runs Vitest + real Headless Chromium UI-E2E (Semantic A11y & WCAG 1.4.3 4.5:1 Contrast Audit)
```

### 3. Backends & 21-Test Black-Box API E2E (`orders.e2e.portloom.yaml`)
```bash
# Java 21 standalone build + unit/integration/Java E2E (no external Go/Rust/Python/Node binaries required)
mvn -s .mvn/settings.xml package "-Dtest=!Orders*PolyglotBlackBoxE2ETest"

# Go 1.26 standalone tests
cd go && go test ./...

# Rust standalone tests
cd rust && cargo test

# Python 3.13+ standalone tests (cross-platform)
cd python && pip install -e ".[dev]" && pytest

# TypeScript / Node.js 24 backend tests
cd node-backend && npm install && npm run build && npm test

# Full 5 × 21 Polyglot Black-Box E2E JUnit suite (once Go, Rust, Python .venv, and Node backends are built)
mvn -s .mvn/settings.xml test
```

### 4. Security Mode vs. Local Demo Mode

All five backend executables bind exclusively to loopback (`127.0.0.1:8080`) by default:

- **Local Demo Mode (default for standalone local exploration):** When started without `-security=true` (or `--portloom.security.enabled=true` in Spring Boot), the runtime prints an explicit `PORTLOOM WARNING: security disabled (insecure demo mode)` banner to `stderr` and mounts local demo login routes so developers can explore UIs without standing up an external IdP. Never expose a demo-mode process off loopback.
- **Enforced Production / E2E Security Mode:** Pass `-security=true -jwks-url=<https://issuer/.well-known/jwks.json>` (or `--portloom.security.enabled=true --portloom.security.jwks-url=...` on Java; add `-addr 0.0.0.0:8080` inside containers). Runtimes enforce RS256 JWT verification, operation scopes, mandatory `tenantId` claims (`403 TENANT_CLAIM_REQUIRED`), server-owned field protection, and automatically unmount demo authentication routes (`404`).

### 5. Non-Browser Clients (Windows Native Win32 `HWND`, Terminal TUI & MCP AI-Agent)
```bash
# Native Win32 Desktop GUI + Win32 HWND UI-E2E (Windows)
cd win32 && go test ./... && go build -o orders-win32.exe ./cmd/orders-win32

# Terminal UI (interactive or instant ASCII/ANSI frame dump)
cd tui && go test ./... && go build -o orders-tui ./cmd/orders-tui
./orders-tui -dump-screen /composer

# Headless MCP AI-Agent Client + MCP JSON-RPC UI-E2E
cd mcp-client && npm install && npm run build && npm test
```

### 6. Full `35 / 35` Cross-Matrix & Olympic Polyglot Relay
```bash
cd relay
npm run relay      # Runs all 5 backends + 7 clients on one shared H2 PgServer/JDBC DB and writes MATRIX-REPORT.md
```

---

## Governance & License

Portloom is an open architecture project by **[de-braighter](https://de-braighter.cloud)**, released under the **[Apache License 2.0](LICENSE)** (including an explicit patent grant for enterprise adoption). See [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`SECURITY.md`](SECURITY.md) for contribution and disclosure guidelines.
