# `@portloom/usm-runtime` — Unified System Metamodel (USM v1.0) Runtime

TypeScript / Node.js 24 Referenzimplementierung der in [`../docs/usm-architecture/`](../docs/usm-architecture/README.md) spezifizierten Architektur:

1. **`src/kernel/` (0 externe Abhängigkeiten, 0 I/O):**
   * `SkeletonMachine` (7-Takte-Ausführungsmaschine für Backend-Aggregate, deklaratives `loadContext` für typsichere Nachbar-/Stammdaten-Lookups vor Guards & DMN, regelgesteuerte Multi-Branch-State-Transitions `decide` im Backend & Frontend, zustandsgebundene `frozenFields`, Nachbedingungs-`stateInvariants`, eventlose `always`-Completion-Transitions mit Endlosschleifen-Schutz, DSG/GDPR-PII-Schwärzung im Audit-Log sowie hierarchische Harel-Statecharts inkl. LCA-`exit.resetModels`)
   * `DecisionEngine` & `JsonLogicEval` (eingebaute DMN-artige Business-Rule-Engine mit Hit-Policies `FIRST`, `UNIQUE`, `COLLECT`, `SUM`, erstklassigem `{ var: "state" }`-Zugriff, regulatorischem `DecisionExecutionTrace` / `matchedRuleIds` sowie deterministischem JSONLogic-AST-Auswerter inkl. `len`, `count`, `sum`, `sumMap`)
   * `DeltaProjector` (zielschema-gefilterter `1:1 + Delta`-Mapper + strukturelles Feld-Diff)
   * `AffordanceCalc` (automatische HATEOAS-light-`_actions`-Berechnung & UI-Guard-Auswertung)
2. **`src/linker/` (5-stufiger Build-Time `SkeletonCompiler`):**
   * **Pass 1 (`structural-validator.ts`):** Strikte strukturelle Manifest-Key-Validierung (`UNKNOWN_MANIFEST_PROPERTY`) für `RuleLibrary`, `BackendModule` und `FrontendModule` inkl. Levenshtein-Tippfehler-Vorschlägen (`did you mean '...'?`).
   * **Pass 2–5:** Faltet `RuleLibrary` (`$useRule`, `$useDecision`, FEEL-lite-Entscheidungstabellen + eingebettete Selbsttests), `OpenAPI 3.1` und `BackendModule` / `FrontendModule` in ein unveränderliches `ApplicationSkeleton`, prüft optional mehrsprachige `i18n`-Kataloge (`verifySkeletonI18nCatalog` / `MISSING_I18N_KEY`) und beweist statisch alle Garantien inkl. Decision-Table-Vollständigkeit, Abschattungsfreiheit, State-Name-Typprüfung und Branch-Exhaustiveness.
3. **`src/adapters/` (Austauschbare Standard-Capability-Adapter):**
   * **Common / Headless:** `InMemoryStateStoreAdapter`, `ImmediateUnitOfWorkAdapter`, `RecordingEffectAdapter`, `DeterministicContextAdapter`, `MapExtensionAdapter`
   * **Backend (Node 24):**
     * `GenericSqliteJsonStoreAdapter`, `SqliteUnitOfWorkAdapter`, `TransactionalOutboxEffectAdapter` (inkl. relationaler 1:N-`childTables`-DDL & CRUD sowie typisierter `flatten`-Spalten)
     * `GenericPostgresJsonbStoreAdapter`, `PostgresUnitOfWorkAdapter`, `PostgresTransactionalOutboxAdapter`, `PostgresOutboxRelayWorker`, `PostgresOperationalLedger`, `PostgresIdempotencyStore` & `PostgresBackendLifecycleEffectAdapter` (100 % Multi-Pod-Parität mit `FOR UPDATE SKIP LOCKED` für SLA-Timer & Outbox, Kafka-Dedup, DLQ-Replay, verteilte Idempotenz-Locks, TTL-Retention-Pruning, 1:N-`childTables` mit `ON DELETE CASCADE`, `information_schema`-Boot-Check, `$n::jsonb` & `@>` JSONB-Suche)
     * `InMemoryBlobClaimCheckAdapter` & `LocalFsBlobClaimCheckAdapter` (Claim-Check-Pattern für PDFs/Binärdaten mit MIME-/Grössen-Policy, SHA-256-Integritätscheck und HMAC-SHA256-signierten Pre-Signed-Download-Tokens)
     * `UsmProductionHost` (`production-host.ts`: Fail-Closed OIDC-Security-Boot, strikte CORS-Origin-Allowlist, koordinierte Hintergrund-Worker inkl. TTL-Pruning und 5-stufige `SIGTERM`-Shutdown-Choreographie mit finalem Outbox-Flush)
     * `OidcJwksVerifier` & `LocalRs256JwtIssuer` (kryptographische RS256-JWT-Prüfung, `alg: none`-Blockade, `tenantId`-Claim-Durchsetzung & strikte Mandanten-Isolation)
     * `BackendExternalOpenApiAdapter` & `CompositeBackendEffectAdapter` (synchrone `externalPorts` mit `AbortSignal.timeout`, exponentiellem Backoff-Retry auf `429/502/503/504`, `Idempotency-Key` & ausgehender W3C-`traceparent`-Propagierung)
     * `UsmObservabilityHub` & `InstrumentedMachineDecorator` (W3C Trace Context `traceparent`, strukturierte JSON-Span-Telemetrie, Prometheus RED- & Transition-Metriken `/metrics`, `/healthz`, `/readyz`)
     * `GenericOpenApiHttpAdapter` & `UsmSseLivePushHub` (`ETag`/`If-Match`, RFC 7807 `application/problem+json`, Streaming-Body-Limit `413`, sauberes `400`-JSON-Parsing, Inbound-`Idempotency-Key`-Deduplizierung mit Single-Flight & DB-Claim via `InMemoryIdempotencyStore` / `SqliteIdempotencyStore`, Graceful Drain `drainAndClose` & Echtzeit-SSE-Push `GET /__usm/events`)
     * `GenericOpenApiKafkaOutboxProducerAdapter`, `GenericOpenApiKafkaConsumerAdapter` & `InMemoryKafkaBroker` (**OpenAPI Message für Kafka In & Out + `referenceModels` Stammdaten-Replicas & Kontext-Architektur**: OpenAPI 3.1 `components/schemas` & `webhooks` als einziger Message-Vertrag mit statischem `1:1 + Delta`-Compile-Time-Beweis, Compacted-Topic-Upserts & Tombstone-Löschung für lokale Stammdaten-Projektionen, **Monotonic-Version-Guard** `versionField` gegen Out-of-Order-Replays, **Cold-Start High-Watermark Readiness-Gate** auf `/readyz` (`503 NOT_READY` bis Boot-End-Offsets erreicht), schreibgeschützte OpenAPI-`read`/`search`-Bindings direkt auf `referenceModels`, **Multi-Hop-Relationen** z. B. `Order -> Employee -> Team -> OrgUnit`, **rekursive Bäume variabler Tiefe** via `hierarchy.parentField` + `WITH RECURSIVE`-SQL-`subtreeOf`, **Stichtags-Gültigkeit** `temporal` `[validFrom, validTo)` für Joins & `loadContext.asOfFrom`, **revisionssicherer Snapshot-Freeze** via `captureSnapshot` + `frozenFields`, sowie **deklarative Row-Level-Security** `rules.rowPolicies` mit direktem SQL-`WHERE`-Pushdown, deterministischem Partition-Key-Routing `keyFrom` / `$key`, W3C-`traceparent`-Headern, Effectively-Once-Deduplizierung `usm_processed_events` und Poison-Pill-Routing auf `<topic>.DLT` + `usm_dead_letters`)
   * **Frontend & Agenten:**
     * `ReactiveSnapshotStore`, `GenericOpenApiFetchAdapter`, `UrlRouterSyncAdapter`, `SurfaceProjector`, `bootBrowserFrontendApp` (inkl. automatischem SSE-Live-Push-Reload über `EventSource` & kaskadierenden Stammdaten-`dependsOn`-Filtern)
     * `WebDomDesignSystemAdapter` (12-Slot Web-DOM-Renderer mit Fokus-/Cursor-Erhalt, kaskadierenden OpenAPI-Lookups & Server-Side-Autocomplete `kind: "autocomplete"` für 20'000+ Datensätze)
     * `createReactUsmBridge` & `createAngularSignalUsmBridge` (Zero-Dependency 12-Slot-Bridges für React 18/19 `useSyncExternalStore` und Angular 17+/19 Signals)
     * `UsmMcpAgentAdapter` (Headless JSON-RPC 2.0 MCP-Server auf exakt demselben UI-Skeleton & `SurfaceProjector`)
4. **`src/studio/`, `src/evolution/`, `src/migration/`, `src/verifier/` & `src/cli.ts`:**
   * **Browser-Safe Linker & Serverless Live-Studio (`browser-compiler.ts`, `in-browser-runtime.ts`, `/studio`):** 0 `node:*`-Imports — kompiliert und beweist alle Garantien direkt im Browser-Tab und verbindet Frontend- & Backend-`SkeletonMachine` über Loopback-`fetch` komplett im RAM.
   * **Day-2 Schema- & State-Evolutions-Engine (`migration-engine.ts`, `usm diff`):** Klassifiziert `ADDITIVE` vs. `BREAKING` Änderungen zwischen `v1`- und `v2`-Skeletons, generiert Postgres-/SQLite-`ALTER TABLE`-DDL, erkennt verwaiste Live-Zustände und migriert Bestandsdaten via `executeDeclarativeMigration` (`1:1 + Delta` + JSONLogic State-Splitting + `MIGRATE_V2`-Audit-Trail).
   * **Portloom v1 → USM v1.0 Konverter (`portloom-v1-converter.ts`, `usm migrate-v1`):** Überführt `x-portloom`-annotierte OpenAPI-Spezifikationen und `ui.portloom.yaml`-Verträge automatisch in sauberes, vendorfreies OpenAPI 3.1 + `BackendModule` + `FrontendModule`.
   * **Deklarative E2E-Witness-Engine (`verification-runner.ts`, `usm verify`):** Führt selektorfreie `kind: VerificationSuite`-YAMLs (`orders.e2e.usm.yaml`) über Black-Box-HTTP + OIDC-JWT **und** MCP-JSON-RPC-2.0-Agent-Tools aus.
   * **SLA-Timer, Event-Sagas, Dead-Letter-Queue (`usm_dead_letters`), RBAC-Maskierung & CLI:** `SqliteBackendLifecycleEffectAdapter`, `UsmEventAndTimerOrchestrator` (mit Retry-Zähler, Poison-Message-Quarantäne `listDeadLetters` & `replayDeadLetter` sowie SSE-Broadcast), `rules.readPolicies`, `usm_audit_log` sowie `usm`-CLI (`check`, `compile`, `diagram`, `diff`, `migrate-v1`, `verify`, `serve`).

## Build, Tests, Coverage, CLI & Live-Workbench

```bash
npm install
npm test
npm run test:coverage
npm run usm -- check ../docs/usm-architecture/examples/*.rules.yaml ../docs/usm-architecture/examples/*.backend.yaml ../docs/usm-architecture/examples/*.frontend.yaml
npm run usm -- diagram ../docs/usm-architecture/examples/order-cockpit.frontend.yaml
npm run usm -- diff ../docs/usm-architecture/examples/order.backend.yaml ../docs/usm-architecture/examples/order.backend.yaml
npm run usm -- migrate-v1 ../portloom-example-orders/src/main/resources/orders.openapi.yaml --ui ../ui/examples/orders-ui/contracts/orders.ui.portloom.yaml
npm run usm -- verify ../docs/usm-architecture/examples/orders.e2e.usm.yaml --backend ../docs/usm-architecture/examples/customer.backend.yaml --backend ../docs/usm-architecture/examples/order.backend.yaml --frontend ../docs/usm-architecture/examples/order-cockpit.frontend.yaml
npm start   # Startet SQLite/HTTP-Workbench (http://127.0.0.1:4321) & Serverless In-Browser Live-Studio (http://127.0.0.1:4321/studio)
```
