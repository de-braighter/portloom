# Contributing to Portloom

Thank you for your interest in contributing to **Portloom**!

## Core Design Principles

Every change to Portloom is evaluated against five non-negotiable architectural invariants:

1. **Schema-First & Language-Neutral Contracts:** `schemas/v1/*.schema.json` (JSON Schema Draft 2020-12) are the normative truth. Never introduce language-specific class names, SQL driver syntax, HTML tags, or CSS utility classes into `x-portloom`, `ui.portloom.yaml`, `e2e.portloom.yaml`, or `ui-e2e.portloom.yaml`.
2. **4 Core Primitives per Layer — Resist Feature Creep:** Prefer deterministic macro desugaring (`templates`, `workspaces`) or pure typed `HookId` deltas over adding ad-hoc keywords or expression languages inside YAML. The one exception is `doc.portloom.yaml`: beyond its core of paths and comparisons, a closed set of expressions (arithmetic, `sum`, `count`, `round`) computes displayed values and becomes live Excel formulas. A host that computes its values elsewhere uses the core alone.
3. **Hexagonal Purity for Delta Hooks:** Guards, deciders, mutators, converters, and custom UI widgets must remain pure, framework-free in their domain logic, and unit-testable without containers, routers, or DOM globals.
4. **Black-Box Wire Parity:** Every backend runtime must pass the unchanged 21-test `orders.e2e.portloom.yaml` suite (RFC 9457 Problem Details, server-owned field protection, `ETag`/`If-Match`, `_allowedFlows`/`_blockedFlows`, transactional outbox, and state timers). Every UI/Agent runtime must pass the unchanged `orders.ui-e2e.portloom.yaml` suite.
5. **Dogfooding:** Keep `@portloom/site` (`ui/site/contracts/site.ui.portloom.yaml`) valid against the exact same schemas and runtimes shipped to users.

## Pre-PR Verification Checklist

Before opening a pull request:

- **Schemas & Showroom:** `cd ui && npm run build && npm run typecheck && npm test`
- **Java 21 Engine (standalone):** `mvn -s .mvn/settings.xml package "-Dtest=!Orders*PolyglotBlackBoxE2ETest"`
- **Polyglot Runtimes (for touched runtimes or schema changes):**
  - Go: `cd go && go test ./...`
  - Rust: `cd rust && cargo test`
  - Python: `cd python && pip install -e ".[dev]" && pytest`
  - Node Backend: `cd node-backend && npm run build && npm test`
  - Win32 Native (Windows): `cd win32 && go test ./...`
  - Terminal TUI: `cd tui && go test ./...`
  - MCP Client: `cd mcp-client && npm run build && npm run typecheck && npm test`
  - Document Renderer: `cd doc && npm run build && npm test`
  - Full `5 × 21` Polyglot Black-Box E2E: `mvn -s .mvn/settings.xml test`
  - Full `5 × 7` Cross-Matrix Relay: `cd relay && npm run relay`

## License & Developer Certificate of Origin

By submitting a contribution, you agree that your contribution is licensed under the **[Apache License, Version 2.0](LICENSE)** (Section 5). Never submit proprietary or employer-confidential code, credentials, or internal datasets.
