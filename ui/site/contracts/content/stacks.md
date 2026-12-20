> One contract, five backend languages, and six radically different UI & AI-agent targets (+ direct HTTP) — verified across **35 / 35 cross-combinations** and a live **Olympic Polyglot Relay** over one shared H2 database (`PgServer` + JDBC). Portloom defines the **protocol and metamodel**, never a vendor lock-in.

## The 5 × 7 Polyglot Proof Matrix (`35 / 35 PASS`)

Every row below runs against the **exact same unchanged YAML contracts** (`orders.openapi.yaml`, `orders.e2e.portloom.yaml`, `orders.ui.portloom.yaml`, and `orders.ui-e2e.portloom.yaml`).

> **Note on Startup Measurements:** Process readiness values recorded in `relay/MATRIX-REPORT.md` are per-run local host readiness measurements (from `spawn()` until `PORTLOOM_HTTP_URL` / `/openapi.json` health readiness) across all five runtimes — ranging from tens of milliseconds on compiled native Rust/Go binaries and ~0.3–0.4 s on Python/Node.js to ~4.6 s on full Java 21 Spring Boot 3 startup.

### 5 Backends (`orders.openapi.yaml` + `orders.e2e.portloom.yaml`)

| Runtime | Implementation | Persistence & Messaging | Verification |
| :--- | :--- | :--- | :--- |
| **Rust** | `orders-rust` (`axum` + `tokio`) | PostgreSQL Wire · Transactional Outbox · State Timers | `21 / 21 Black-Box E2E · 7/7 Clients PASS` |
| **Go 1.26** | `orders-go` (`net/http` + `database/sql`) | PostgreSQL / SQLite · Deterministic Clock · Zero heavy framework | `21 / 21 Black-Box E2E · 7/7 Clients PASS` |
| **Python 3.13+** | `portloom_py` (pure `dataclass` / `Protocol` delta hooks) | PostgreSQL Wire / `sqlite3` · Outbox & Timers | `21 / 21 Black-Box E2E · 7/7 Clients PASS` |
| **Node.js 24 / TS** | `@portloom/node-backend` (Web-Standard `fetch` runtime) | PostgreSQL (`pg`) / `node:sqlite` · Outbox & Timers | `21 / 21 Black-Box E2E · 7/7 Clients PASS` |
| **Java 21** | Spring Boot 3 Starter (`portloom-example-orders`) | PostgreSQL / JDBC · Virtual Threads · Outbox & Timers | `21 / 21 Black-Box E2E · 7/7 Clients PASS` |

### 6 UI & AI-Agent Clients + Direct HTTP (`orders.ui.portloom.yaml` + `orders.ui-e2e.portloom.yaml`)

| Target | Implementation | Rendering / Interaction Substrate | Verification |
| :--- | :--- | :--- | :--- |
| **Angular 19** | `@portloom/angular` + `@portloom/angular-bootstrap` (`Port 4200`) | Signals · Headless `WIDGET_KIT` · Portloom Dark Studio CSS | `Headless Chromium UI-E2E · Semantic A11y & WCAG 1.4.3 (4.5:1) Contrast Audit · 5/5 Backends` |
| **React 19** | `@portloom/react` + `examples/orders-ui-react` (`Port 4201`) | Hooks · Framework-neutral `@portloom/client-core` · `WidgetKit` | `Headless Chromium UI-E2E · Semantic A11y & WCAG 1.4.3 (4.5:1) Contrast Audit · 5/5 Backends` |
| **Vue 3** | `@portloom/vue` + `examples/orders-ui-vue` (`Port 4202`) | Composition API · `@portloom/client-core` · `WidgetKit` | `Headless Chromium UI-E2E · Semantic A11y & WCAG 1.4.3 (4.5:1) Contrast Audit · 5/5 Backends` |
| **Windows Native Win32** | `orders-win32.exe` (`golang.org/x/sys` + `gopkg.in/yaml.v3`) | **Native `HWND` controls** — 0 WebView, 0 HTML, 0 CSS | `Native Win32 HWND E2E (win32e2e) · 5/5 Backends` |
| **Terminal UI (TUI)** | `orders-tui` (`tuikit` 24-bit ANSI `120×40` `ScreenBuffer`) | **Interactive SSH / Console Workbench** — Unicode box-drawing & `Ctrl+J` | `2D ScreenBuffer UI-E2E (tuie2e) · 5/5 Backends` |
| **Headless MCP AI-Agent** | `@portloom/mcp-client` (`stdio` JSON-RPC 2.0 MCP Server) | **Zero-DOM AI Tool Surface** — `portloom_navigate` / `portloom_act` + `_blockedFlows` | `Autonomous MCP Protocol UI-E2E · 5/5 Backends` |
| **Direct OpenAPI Probe** | `@portloom/relay` HTTP/JSON + RS256 JWKS + `If-Match` | Raw RFC 9457, `ETag`, and OpenAPI 3.1 wire contract | `Olympic Relay & 5/5 Backends` |

### The Olympic Polyglot Relay (One Record Across 5 Languages)

In `@portloom/relay`, **all 5 backend processes run concurrently** against **one shared H2 database** speaking the PostgreSQL wire protocol (`PgServer`) + TCP JDBC and **one RS256 JWKS issuer**, handing a single live order (`1490.00 EUR`, 2 line items) across stacks without changing a byte of YAML:

1. **Angular 19 → Go:** Creates `DRAFT` order (`ETag: "0"`, `_allowedFlows: ["submitOrder", "cancelOrder"]`).
2. **React 19 → Rust:** Reads the Go-created row, submits (`SUBMITTED`, `ETag: "1"`), and commits `order.submitted.v1` to `portloom_outbox`.
3. **Concurrency & JWT Guard → Python:** Stale `If-Match: "0"` is deterministically rejected with `409 OPTIMISTIC_LOCK_CONFLICT` (`application/problem+json`); invalid JWTs/scopes return `401`/`403`.
4. **Outbox Worker → Node.js / TypeScript:** Drains the Rust-emitted outbox event, calls `customerDirectory` + idempotent `fraudScoring` (`Idempotency-Key`), and arms 2 SLA timers (`UNDER_REVIEW`, `ETag: "2"`).
5. **Vue 3 → Java 21 Spring Boot:** Approves the order (`APPROVED`, `ETag: "3"`), cancels active timers, and passes a simultaneous 5-backend JSON key-set & value parity check (`java = go = rust = python = node = IDENTICAL`).

> [!IMPORTANT]
> **Why Win32 `HWND`, Terminal TUI, and MCP matter:** Most "framework-agnostic" UI specs secretly leak HTML/DOM assumptions. Rendering the exact same `orders.ui.portloom.yaml` — including login + 2FA `switchOn`, lookup combos, sub-tables, FSM `flow-bar` with `_blockedFlows`, and the 4-zone Composer Studio workbench — into genuine Windows OS `HWND` controls, a `120×40` SSH terminal buffer, and a deterministic MCP tool surface proves that Portloom's 4 core UI primitives capture **pure interaction semantics**, not disguised web markup.

---

## Why Backends Swap Cleanly Across Languages

Every compliant Portloom backend runtime honors four narrow black-box contracts:

- **Wire Schema** — OpenAPI 3.1 + JSON Schema Draft 2020-12 (`uuid`, `decimal`, `date-time`, portable day-time `duration`).
- **Error Envelope** — RFC 9457 Problem Details (`status`, `title`, `detail`, `errorCode`, `fieldErrors`) with internal failure redaction (`INTERNAL_ERROR`).
- **Lifecycle Introspection** — `_allowedFlows: string[]`, `_blockedFlows: Record<operationId, reason>`, and `allowedTransitions: string[]` when `includeAllowedFlows: true`.
- **Optimistic Concurrency & Paging** — Standard `ETag` / `If-Match` headers and unified `{ items, page, size, totalElements, totalPages, hasNext }` search pages.

---

## Shared Web Core: `@portloom/client-core` + Angular 19, React 19 & Vue 3

`@portloom/angular`, `@portloom/react`, and `@portloom/vue` all sit atop the zero-framework `@portloom/client-core` engine:

- **Manifest Compiler & Desugarer** — Expands `workspaces` macros and validates every `operationId`, `schema`, `lookup`, `switchOn` enum branch, and `shortcut` against OpenAPI 3.1.
- **Transport Twin** — Switches seamlessly between `HttpTransportAdapter` (connecting to Java 21, Go, Rust, Python, or Node.js) and `BrowserMockAdapter` (in-memory Browser Twin enforcing JSON Schema validation, filter expressions, ETag locking, and FSM transitions locally).
- **12-Component `WidgetKit` Port** — All three web runtimes delegate visual markup to 12 semantic widget contracts:

```ts
import { provideBootstrapWidgetKit } from '@portloom/angular-bootstrap';

// Swap in Bootstrap, Tailwind, Material, or your corporate design system
// without touching a single line of ui.portloom.yaml:
export const appConfig = {
  providers: [
    providePortloom({ client, i18n, contentLoader, customHooks }),
    provideBootstrapWidgetKit(), // or { provide: WIDGET_KIT, useValue: MY_CORP_KIT }
  ],
};
```

| Slot | Component Responsibility |
| :--- | :--- |
| `shell` | Page layout chrome (`app-workspace`, `split-showcase`, `centered-card`, `public-content`, `fullscreen`, `custom.*`) |
| `nav` | Scope-filtered navigation bar / sidebar and session controls |
| `content` | Editorial variants (`hero`, `prose`, `callout`, `faq`, `links`) |
| `table` / `list` | Paginated sortable data table and master-selection list |
| `detail` / `kpi` | Sectioned record inspector (including sub-tables) and KPI metric cards |
| `field` / `button` | Accessible schema-typed inputs (`lookup`, `currency`, `sub-table`, `toggle`) and shortcut/blocked-reason buttons |
| `flowBar` | Dynamic action bar rendering `_allowedFlows` and disabled `_blockedFlows` with reasons |
| `dialog` / `toast` / `badge` | Native modal/drawer dialog, live status toast region, and semantic tone pill |

This website (`@portloom/site`) uses the exact same mechanism: overriding only `shell` and `content` for documentation navigation and GFM Markdown tables while reusing `@portloom/angular-bootstrap` in the shared **Portloom Dark Studio** theme.

---

## Pixel-Level Control & E2E: The Semantic `data-pl-*` Contract

On the web, CSS theming and selector-free Chromium E2E automation target semantic `data-pl-*` attributes (while `win32e2e` maps the exact same semantic roles and identifiers directly to Win32 `HWND` window trees and `WM_COMMAND` messages):

| Attribute | Meaning |
| :--- | :--- |
| `data-pl-page="<pageKey>"` | Identifies the active page landmark (`<main>`) |
| `data-pl-state="<state>"` | Exposes the current local UI state machine value (`CREDENTIALS` / `MFA_CHALLENGE`) |
| `data-pl-block="<kind>"` | Marks `content`, `view`, `act`, or `custom` blocks (paired with `data-pl-variant`) |
| `data-pl-operation="<operationId>"` | Identifies the bound OpenAPI operation on forms, buttons, and flow-bar actions |
| `data-pl-blocked-reason="<reason>"` | Annotates disabled guarded flows with their user-facing reason |
| `data-pl-field="<name>"` | Marks fields, table cells, badges, and detail attributes (paired with `data-pl-widget`) |
| `data-pl-tone="<tone>"` | Semantic tone (`neutral`, `info`, `primary`, `success`, `warning`, `danger`) |
| `data-pl-hook="<hookId>"` | Scopes custom hook widgets for W3C ARIA micro-step testing |
| `data-pl-nav="<route>"` | Navigation link target verified by scope-gating checks |
| `data-pl-toast-key="<i18nKey>"` | Locale-independent toast assertion hook |
| `data-pl-dialog="<id>"` | Open modal/drawer dialog identity |
