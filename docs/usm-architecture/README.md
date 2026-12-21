# USM Architecture & Skeleton Machine (`docs/usm-architecture`)

Vollständige, in sich geschlossene Konzept- und Architektur-Dokumentation für das **Unified System Metamodel (USM v1.0)**: die Kombination aus **Datenmodell (`1:1 + Delta`), Zustandsautomat, projektübergreifender JSONLogic-Regelbibliothek, Standard-OpenAPI (`HATEOAS-light`) und minimaler Port/Adapter-Ausführungsmaschine (`SkeletonMachine`)** über Backend und Frontend hinweg.

## Inhalt dieses Ordners

| Datei | Rolle |
| :--- | :--- |
| [`01-unified-metamodel-and-approach.md`](./01-unified-metamodel-and-approach.md) | **Gesamtansatz & Architektur-Handbuch:** Motivation, Vermeidung klassischer Low-Code-Fallen, die 6 universellen Grundbausteine, `RuleLibrary`, `BackendModule`, `OpenAPI + HATEOAS-light`, `FrontendModule`, Fehler-/Versionsfluss und Systemgrenzen. |
| [`02-ui-metamodel-deep-dive.md`](./02-ui-metamodel-deep-dive.md) | **Deep-Dive Abstraktes UI-Metamodell:** Die 7 Säulen einer pixel- und frameworkfreien Oberflächenbeschreibung (JSONLogic, Statecharts, Archetypen, URL-Sync, Escape Hatches). |
| [`03-skeleton-execution-machine.md`](./03-skeleton-execution-machine.md) | **Die minimale Ausführungsmaschine (`SkeletonMachine`):** Zero-I/O-Microkernel mit 4 reinen Kernfunktionen, 2 Driving-Ports, 5 Driven-Capability-Ports, 7-Takte-Maschinenzyklus und ~110-Zeilen-Referenzskelett. |
| [`04-skeleton-linker-and-standard-adapters.md`](./04-skeleton-linker-and-standard-adapters.md) | **Build-Time-Linker & Standard-Adapter:** Die 5 Faltungs- und Beweispässe in das `ApplicationSkeleton` sowie die generischen Standard-Capability-Adapter für Backend (SQL/JSONB-Diff-Store, Outbox, OpenAPI-REST) und Frontend (Snapshot-Store, OpenAPI-Fetch, 12 Design-System-Slots). |
| [`05-portloom-consolidation-roadmap.md`](./05-portloom-consolidation-roadmap.md) | **Portloom Konsolidierungs-Roadmap:** Gegenüberstellung Portloom v1 vs. USM, 1:1-Migrationsmatrix und 4-Phasen-Plan zur Ablösung der polyglotten Generatoren durch die einheitliche TypeScript-Runtime. |
| [`usm-v1.schema.json`](./usm-v1.schema.json) | **Formales Meta-JSON-Schema (Draft 2020-12):** Validiert `RuleLibrary`, `BackendModule`, `FrontendModule` und `VerificationSuite` (inkl. SLA-Timer, `eventBindings`, `readPolicies` & `history`). |
| [`examples/`](./examples/) | **6 durchgehend harmonierende Referenzdateien:** [`governance-core.rules.yaml`](./examples/governance-core.rules.yaml), [`orders.openapi.yaml`](./examples/orders.openapi.yaml), [`customers.openapi.yaml`](./examples/customers.openapi.yaml), [`order.backend.yaml`](./examples/order.backend.yaml), [`customer.backend.yaml`](./examples/customer.backend.yaml), [`order-cockpit.frontend.yaml`](./examples/order-cockpit.frontend.yaml) und [`orders.e2e.usm.yaml`](./examples/orders.e2e.usm.yaml). |
