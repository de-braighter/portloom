> An open architecture project by **de-braighter** (`https://de-braighter.cloud`)

Modern engineering teams have a strange addiction: we use billion-dollar AI models to generate thousands of lines of plumbing faster than any human can read it.

Controllers wrapping services wrapping use-cases wrapping mappers wrapping repositories wrapping entities. State-transition `if`-chains duplicated across backend handlers, frontend buttons, and end-to-end tests. Every new feature inflates the codebase with 38 layered files and 4,500 lines of accidental complexity — and then we marvel at how fast the autocomplete typed it.

**Faster shovels do not fix a bad foundation. AI does not need more boilerplate throughput. It needs compressed architecture.**

---

## Entropy Inflation Is the Real Enemy

Software systems do not collapse because developers forget how to write a `for` loop. They collapse because the **same topological fact** is re-expressed seven times in seven incompatible dialects:

1. The OpenAPI DTO defines a field, its type, and its constraints.
2. The persistence entity repeats the column, precision, and optimistic lock version.
3. The mapper copies field A to field B and flattens value objects.
4. The service re-checks the current state and authorization scope.
5. The event publisher builds an outbox payload and serializes an envelope.
6. The frontend rebuilds the form, badge tones, disabled button state, and validation messages.
7. The E2E suite hard-codes CSS selectors, mock data, and step-by-step journeys to re-verify all six copies.

Change one rule — say, add a `blockedReason` or a new lifecycle state — and six copies silently drift. Worse, when an AI agent edits that repository, it must load thousands of tokens of repetitive scaffolding into its context window just to avoid breaking an invisible convention.

Token inflation produces entropy. Entropy produces hallucinations.

---

## Why Low-Code Hits the 90% Cliff

For twenty years, the industry tried to escape boilerplate with low-code platforms and monolithic code generators. They all failed for the exact same reason: **the 90% cliff**.

- The first 90% of an application — CRUD screens, search filters, pagination, optimistic locking, outbox dispatch, authentication guards — feels effortless.
- The last 10% — the actual business differentiator, the nuanced approval decider, the 3-way semantic diff workbench, the bespoke domain invariant — does not fit the dropdown menu.

So teams either contort their business logic to fit the platform's DSL, or they click "Eject" and inherit an unmaintainable dump of generated code.

**Portloom refuses both traps.**

---

## Compressed Architecture: Declare Topology, Write Only the Delta

Portloom rests on a compiler-grade insight borrowed from programming language design: **separate the irreducible structural topology from the opaque domain delta.**

- **Topology belongs in a compact, schema-verified contract.** Four core backend primitives (`Projection`, `AdapterBinding`, `Flow`, `Triggers` — supported by container metadata for `context`, `types`, `upstreams`, and `channels`) and four core UI primitives (`FieldHint`, `PageDefinition`, `Block`, `Reaction` — supported by `navigation` and `shell` layouts) express structural wiring: persistence bindings, finite state machines, resilience policies, outbox channels, timers, forms, tables, studio layouts, and reactive transitions.
- **Business logic belongs in pure, typed delta hooks.** Every rule that cannot be expressed structurally is referenced by a language-neutral `kebab-case` `HookId` (such as `order-approval`, `order-not-empty`, or `semantic-node-diff`). In Java 21 it compiles to a `@FunctionalInterface`. In Go it is a typed function signature. In Angular, React, or Vue it is a pure presentation component emitting declarative `onAction(key, payload)`.
- **No expression languages in YAML.** There is no Turing-complete template script hiding inside manifests. If logic needs branching over domain values, it lives in real, unit-testable, compiler-checked code.

> **The result:** A single-slice order lifecycle that traditionally spans ~4,500 lines of generated controllers, repositories, mappers, forms, and selector-based E2E scripts across ~38 layered files compresses into compact Draft 2020-12 schema-verified YAML contracts plus pure domain delta functions — with zero generated controller or repository boilerplate.

---

## Why Small Contracts Make AI Reliable

When an AI agent works against strict YAML contracts validated by four Draft 2020-12 JSON Schemas (`additionalProperties: false`), three remarkable things happen immediately:

1. **Zero hallucinated wiring.** Invalid `operationId` references, missing enum branches in `switchOn`, unknown schema fields, and unreachable FSM states are rejected statically before a single line of runtime code runs.
2. **5×7 Polyglot portability becomes real — across Web, Native OS, SSH Terminals, and AI Agents.** In the Portloom reference repository, the exact same `orders.openapi.yaml` and 21 black-box E2E tests (`orders.e2e.portloom.yaml`) pass unchanged across **five radically different backend runtimes**: **Rust** (`axum` + `tokio`), **Go 1.26** (`net/http` + `database/sql`), **Python 3.13+**, **Node.js 24 / TypeScript**, and **Java 21 / Spring Boot 3**. Even more radically, the exact same `orders.ui.portloom.yaml` and `orders.ui-e2e.portloom.yaml` pass unchanged across **Angular 19**, **React 19**, **Vue 3**, a **browser-free Windows Native Win32 (`HWND`) desktop binary**, an interactive **ANSI/Truecolor Terminal TUI (`orders-tui`)**, and a **Headless MCP AI-Agent client** (`stdio` JSON-RPC 2.0) — verified across all **35 / 35 cross-combinations** and a live **Olympic Polyglot Relay** where all five backend processes run concurrently against one shared H2 database (`PgServer` + JDBC). Changing runtimes or presentation platforms is an adapter choice, not a rewrite.
3. **Verification becomes automatic.** When the contract exposes states, guards, `blockedReason`, `FieldHint` tones, and `HookId` witnesses, a runner synthesizes Layer-0 security checks, FSM transition paths, negative validation boundaries, semantic A11y & WCAG 1.4.3 (`4.5:1`) contrast audits, and responsive overflow gates without fragile hand-written scripts.

---

## The Five Laws of Portloom

1. **One contract of record.** OpenAPI 3.1 + `x-portloom` v1.0 governs wire, domain, storage, events, and triggers.
2. **Four core primitives per layer — no feature creep.** Syntactic sugar (`crud.*` templates and `workspaces` macros) desugars deterministically into the exact same core AST.
3. **Hexagonal purity for deltas.** Guards, deciders, converters, and custom UI widgets never touch HTTP clients, routers, databases, or session storage.
4. **Black-box interoperability.** Every compliant backend and UI speaks RFC 9457 Problem Details, standard pagination envelopes, `_allowedFlows` / `_blockedFlows`, and the semantic `data-pl-*` DOM contract.
5. **Dogfood everything.** This very website — showroom, manifesto, docs, and live YAML playground — is declared in `site.ui.portloom.yaml` and rendered by `@portloom/angular`.

---

*Portloom is an open architecture project by **de-braighter** (`https://de-braighter.cloud`). Explore the [5-Minute Quickstart](/docs/quickstart) or inspect the [4+4+Witness Architecture](/docs/primitives).*
