# `@portloom/usm-runtime` — Unified System Metamodel (USM v1.0) Runtime

TypeScript / Node.js 24 Referenzimplementierung der in [`../docs/usm-architecture/`](../docs/usm-architecture/README.md) spezifizierten Architektur:

1. **`src/kernel/` (0 externe Abhängigkeiten, 0 I/O):**
   * `SkeletonMachine` (7-Takte-Ausführungsmaschine für Backend-Aggregate **und** hierarchische Frontend-Statecharts)
   * `JsonLogicEval` (deterministischer AST-Auswerter inkl. `len`, `count`, `sum`, `sumMap`)
   * `DeltaProjector` (zielschema-gefilterter `1:1 + Delta`-Mapper + strukturelles Feld-Diff)
   * `AffordanceCalc` (automatische HATEOAS-light-`_actions`-Berechnung & UI-Guard-Auswertung)
2. **`src/linker/` (5-stufiger Build-Time `SkeletonCompiler`):**
   * Faltet `RuleLibrary` (`$useRule` + eingebettete Selbsttests), `OpenAPI 3.1` und `BackendModule` / `FrontendModule` in ein unveränderliches `ApplicationSkeleton` und beweist statisch alle 7 Garantien.
3. **`src/adapters/` (Austauschbare Standard-Capability-Adapter):**
   * **Common / Headless:** `InMemoryStateStoreAdapter`, `ImmediateUnitOfWorkAdapter`, `RecordingEffectAdapter`, `DeterministicContextAdapter`, `MapExtensionAdapter`
   * **Backend (Node 24):**
     * `GenericSqliteJsonStoreAdapter`, `SqliteUnitOfWorkAdapter`, `TransactionalOutboxEffectAdapter`
     * `GenericPostgresJsonbStoreAdapter`, `PostgresUnitOfWorkAdapter`, `PostgresTransactionalOutboxAdapter`, `PostgresOutboxRelayWorker` (`FOR UPDATE SKIP LOCKED`, `information_schema`-Boot-Check, `$n::jsonb` & `@>` JSONB-Suche)
     * `OidcJwksVerifier` & `LocalRs256JwtIssuer` (kryptographische RS256-JWT-Prüfung, `alg: none`-Blockade, `tenantId`-Claim-Durchsetzung & strikte Mandanten-Isolation)
     * `BackendExternalOpenApiAdapter` & `CompositeBackendEffectAdapter` (synchrone `externalPorts` mit `requestDelta`/`responseDelta` & `Idempotency-Key`)
     * `GenericOpenApiHttpAdapter` (`ETag`/`If-Match` + RFC 7807 `application/problem+json`)
   * **Frontend & Agenten:**
     * `ReactiveSnapshotStore`, `GenericOpenApiFetchAdapter`, `UrlRouterSyncAdapter`, `SurfaceProjector`
     * `WebDomDesignSystemAdapter` (12-Slot Web-DOM-Renderer mit Fokus-/Cursor-Erhalt & automatischer OpenAPI-Lookup-Auflösung)
     * `UsmMcpAgentAdapter` (Headless JSON-RPC 2.0 MCP-Server auf exakt demselben UI-Skeleton & `SurfaceProjector`)
4. **`src/verifier/` & `src/cli.ts` (Deklarative E2E-Witness-Engine & Developer-CLI):**
   * `runVerificationSuiteFromFile` — Führt selektorfreie `kind: VerificationSuite`-YAMLs (`orders.e2e.usm.yaml`) über Black-Box-HTTP + OIDC-JWT **und** MCP-JSON-RPC-2.0-Agent-Tools aus.
   * `SqliteBackendLifecycleEffectAdapter` & `UsmEventAndTimerOrchestrator` — Transaktionale ISO-8601-SLA-Timer (`timers`), automatische Stornierung bei Zustandswechsel und modulübergreifende Event-/Kompensations-Sagas (`inbound.eventBindings`).
   * Rollenbasierte Feld-Maskierung / PII-Redaction (`rules.readPolicies`) & revisionssichere Änderungs-Timeline (`usm_audit_log` / `kind: history`).
   * `generateMermaidDiagrams` & `usm`-CLI (`check`, `compile`, `diagram`, `verify`, `serve`).

## Build, Tests, CLI & Live-Workbench

```bash
npm install
npm test
npm run usm -- check ../docs/usm-architecture/examples/*.rules.yaml ../docs/usm-architecture/examples/*.backend.yaml ../docs/usm-architecture/examples/*.frontend.yaml
npm run usm -- diagram ../docs/usm-architecture/examples/order-cockpit.frontend.yaml
npm run usm -- verify ../docs/usm-architecture/examples/orders.e2e.usm.yaml --backend ../docs/usm-architecture/examples/customer.backend.yaml --backend ../docs/usm-architecture/examples/order.backend.yaml --frontend ../docs/usm-architecture/examples/order-cockpit.frontend.yaml
npm start   # Startet Multi-Modul-Backend (SQLite + Outbox + OpenAPI) & 12-Slot Web-DOM-UI auf http://127.0.0.1:4321
```

