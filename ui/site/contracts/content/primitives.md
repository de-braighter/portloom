> **Compiler Principle — Minimal Core + Supporting Container Model + Deterministic Macro Desugaring.** After expanding `templates: [crud.*]` and `workspaces`, Portloom's execution and composition model reduces to **4 core backend primitives**, **4 core UI primitives**, and **4 witness-based E2E primitives**, framed by thin top-level container metadata (`context`, `types`, `upstreams`, `channels`, `navigation`, and `shell`).

## The 4 Core Backend Primitives (`x-portloom` v1.0)

| # | Primitive | Role | Replaces |
| :--- | :--- | :--- | :--- |
| **1** | **`Projection`** | Structural, expression-free schema mapping (`fromSchema`, `include`, `exclude`, `addFields`, `map` + `converterHook`). | Hand-written DTO↔Domain mappers, ACL adapters, document codecs, and event payload builders. |
| **2** | **`AdapterBinding`** | Unified outbound/storage binding on `slice.binding`: `relational`, `document`, or `http` (entity resources and RPC exchanges via `ops`). | Separate JPA/SQL repositories, Mongo/Dynamo DAOs, Feign clients, and ad-hoc HTTP exchange layers. |
| **3** | **`Flow`** | 5-step execution pipeline: `when` → `load` → `decide` / `outcome` → `commit` → `emit`. Exposes `_allowedFlows`, `_blockedFlows`, and `allowedTransitions` when `includeAllowedFlows: true`. | Scattered service methods, imperative FSM checks, and duplicated transition guards. |
| **4** | **`Triggers`** | All inbound channels — HTTP (`paths.*.*.x-portloom.flow`), async messages (`triggers.messages`), and state timers (`triggers.timers`) — target the exact same `<slice>.<flow>` `FlowRef`. | Separate REST controllers, Kafka/SQS listeners, and cron scheduler jobs. |

**Supporting root container keys (`x-portloom`):** `context` (actor/tenant claim extraction), `types` (shared portable domain value objects), `upstreams` (external OpenAPI specs & `ResiliencePolicy`), and `channels` (`event-stream` / `command-queue` outbox or direct delivery).

### The 5-Step Flow Pipeline

1. **`when`** — Validates `stateIn` (turning flows into a statically verified Finite State Machine) and pure synchronous `guards` (`HookId[]`). When unsatisfied and `blockedReason` is set, the runtime automatically returns `_blockedFlows: { "<operationId>": "<reason>" }`.
2. **`load`** — Executes concurrent query or upstream calls (`customer.read`, `scoring.creditCheck`) into typed context slots.
3. **`decide` / `outcome`** — Either executes a direct `outcome`, or calls a pure `decide` `HookId` returning a discrete enum exhaustively matched by `on:` branches.
4. **`commit`** — Persists changes atomically (`none`, `insert`, `update`, `upsert`, `delete`) with optimistic locking (`ETag` / `If-Match`) while protecting server-owned fields (key, FSM state, version, and `addFields`).
5. **`emit`** — Writes CloudEvents 1.0 or raw envelopes to declared `channels` via transactional outbox or direct dispatch.

---

## The 4 Core UI Primitives (`ui.portloom.yaml` v1.0)

| # | Primitive | Role | Scope |
| :--- | :--- | :--- | :--- |
| **1** | **`schemas` (`FieldHint`)** | Binds `labelTemplate`, widget semantics (`lookup`, `currency`, `password`, `badge` + `tones`, `sub-table`, `markdown`, `custom`), `autocomplete`, and `visibleWhen` directly to OpenAPI schemas. | Global — automatically inherited by every table, list, detail view, form, and dialog. |
| **2** | **`pages` (`PageDefinition`)** | Universal route container with `route`, `access` (`public`, `anonymous-only`, `authenticated`), `requiredScopes`, `shell`, optional local UI `states`, reactive `load` slots, `blocks`, and `dialogs`. | Page-level composition covering editorial pages through 4-zone IDE workbenches. |
| **3** | **`Block`** | Exactly four orthogonal block kinds: `content` (`hero`, `prose`, `callout`, `faq`, `links`), `view` (`table`, `list`, `detail`, `kpi`), `act` (`inline`, `button`, `modal`, `drawer`, `flow-bar` with `shortcut` & `_blockedFlows`), and `custom` (`HookId` with `inputs` & declarative `actions`). | Block-level — zero ad-hoc component wiring. |
| **4** | **`Reaction`** | Uniform client reaction on `onSuccess` / `onSelect`: `effect`, `setState`, `openDialog`, `toastKey` / `toastTone`, `navigate` (`to` or `toReturnUrlOr`), or branching via `switchOn` + exhaustive `cases`. | Client flow — e.g. `AUTHENTICATED` vs `MFA_REQUIRED`. |

**Supporting root container keys (`ui.portloom.yaml`):** `defaultRoute`, `unauthenticatedRoute`, scope-aware `navigation` trees, and `workspaces` master-detail macros.

---

## The 4 E2E Witness Primitives (`e2e.portloom.yaml` & `ui-e2e.portloom.yaml`)

| # | Primitive | Backend (`e2e.portloom.yaml`) | Frontend (`ui-e2e.portloom.yaml`) |
| :--- | :--- | :--- | :--- |
| **1** | **`actors`** | Signed test principals injected via built-in OIDC/JWKS issuer for `context` and cross-tenant isolation. | Named UI session personas validating `access`, `requiredScopes`, and hidden navigation items. |
| **2** | **`fixtures`** | Reusable OpenAPI payloads, upstream stub responses, and raw legacy DB records (`from` inheritance). | OpenAPI-validated form inputs and simulated API responses (`from` inheritance). |
| **3** | **`witnesses`** | Minimal `pass`/`fail` inputs for opaque `guards`, branches for `decisions`, `upcasters`, and `errors`. | Operation inputs/responses, `variants` for `visibleWhen`, `cases` for `switchOn`, and ARIA micro-steps for custom `hooks`. |
| **4** | **`scenarios` / `journeys`** | Opt-in multi-step stories using `reach`, `inject`, `advanceClock` (portable day-time `IsoDuration`), and `seedDb`. | Opt-in multi-page user journeys (`goto`, `act`, `filter`, `hook`, `advanceClock`, `visualSnapshot`). |

---

## Deterministic Macro Desugaring

Portloom stays tiny in its runtime compiler by keeping convenience syntax strictly as **macros** that expand before validation:

- **Backend `templates: [crud.*]`** — `crud.create`, `crud.read`, `crud.update`, `crud.delete`, `crud.search`, `crud.upsert`, or `crud.all` deterministically expand into standard `FlowDefinition` entries inside `slice.flows`.
- **Frontend `workspaces.<name>`** — Deterministically expands into two standard `PageDefinition` entries:
  1. List page (`basePath`) with a `view` (`table`) block, `quickFilters`, and optional `act` (`modal`) create action.
  2. Detail page (`basePath/:id`) with reactive `load`, an `act` (`flow-bar`) reading `_allowedFlows` / `_blockedFlows`, `view` (`detail`) sections, and `related` tables with `fixedFilter`.

---

## The Boundary: YAML vs. Pure Hook / Custom Widget

Use **YAML** when describing **structural facts** that tools, compilers, and UIs share:

- Wire types, validation constraints, pagination, sort defaults, and filter operators
- Storage tables, collections, optimistic locks, foreign keys, and upstream resilience policies
- States, allowed/blocked transitions, timers, outbox channels, and shortcuts
- Page routes, scopes, shell slots, widget hints, badge tones, and response branching

Write a **Pure Hook / Custom Widget** when expressing **opaque domain behavior or bespoke visualization**:

- Multi-factor approval rules (`decide: order-approval`)
- Domain invariants beyond JSON Schema (`guards: [order-not-empty]`)
- Custom value-object wire conversions (`converterHook: money-wire-converter`)
- Legacy document migration steps (`upcasters`)
- Specialized visual workspaces (`customHook: semantic-node-diff`, `customHook: live-yaml-playground`) — receiving data via `inputs` and sending mutations back strictly through declarative `actions`

> [!IMPORTANT]
> **Golden Rule:** Custom UI hooks never inject `HttpClient`, `Router`, or `SessionStorage`. They receive plain inputs and invoke `onAction(actionKey, payload)` — Portloom validates, executes, handles RFC 9457 errors, refreshes data, and emits toasts.
