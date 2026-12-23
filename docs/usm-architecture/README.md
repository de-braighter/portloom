# USM Architecture & Skeleton Machine (`docs/usm-architecture`)

> **Übergeordnetes Architektur-Manifest & Benchmark (Englisch):** [**The Declarative Hexagon (`../DECLARATIVE-HEXAGON.md`)**](../DECLARATIVE-HEXAGON.md)

Vollständige, in sich geschlossene Konzept- und Architektur-Dokumentation für das **Unified System Metamodel (USM v1.0)** — unsere Referenzimplementierung des **Declarative Hexagon**: die Kombination aus **Datenmodell (`1:1 + Delta`), Zustandsautomat, projektübergreifender `= ...`-Formel-/DMN-/JSONLogic-Regelbibliothek, Standard-OpenAPI 3.1 (`HATEOAS-light`, Kafka Messages, `@portloom/doc` & OpenXML-Workbooks), Zero-Code-`HostManifest` und minimaler Port/Adapter-Ausführungsmaschine (`SkeletonMachine`)** über Backend und Frontend hinweg.

## Inhalt dieses Ordners

| Datei | Rolle |
| :--- | :--- |
| [`01-unified-metamodel-and-approach.md`](./01-unified-metamodel-and-approach.md) | **Gesamtansatz & Architektur-Handbuch:** Motivation, Vermeidung klassischer Low-Code-Fallen, die 6 universellen Grundbausteine, `RuleLibrary`, `BackendModule`, `OpenAPI + HATEOAS-light`, `FrontendModule`, Fehler-/Versionsfluss und Systemgrenzen. |
| [`02-ui-metamodel-deep-dive.md`](./02-ui-metamodel-deep-dive.md) | **Deep-Dive Abstraktes UI-Metamodell:** Die 7 Säulen einer pixel- und frameworkfreien Oberflächenbeschreibung (JSONLogic, Statecharts, Archetypen, URL-Sync, Escape Hatches). |
| [`03-skeleton-execution-machine.md`](./03-skeleton-execution-machine.md) | **Die minimale Ausführungsmaschine (`SkeletonMachine`):** Zero-I/O-Microkernel mit 4 reinen Kernfunktionen, 2 Driving-Ports, 5 Driven-Capability-Ports, 7-Takte-Maschinenzyklus und ~110-Zeilen-Referenzskelett. |
| [`04-skeleton-linker-and-standard-adapters.md`](./04-skeleton-linker-and-standard-adapters.md) | **Build-Time-Linker & Standard-Adapter:** Die 5 Faltungs- und Beweispässe in das `ApplicationSkeleton` sowie die generischen Standard-Capability-Adapter für Backend (SQL/JSONB-Diff-Store, Outbox, OpenAPI-REST) und Frontend (Snapshot-Store, OpenAPI-Fetch, 12 Design-System-Slots). |
| [`05-portloom-consolidation-roadmap.md`](./05-portloom-consolidation-roadmap.md) | **Portloom Konsolidierungs-Roadmap:** Gegenüberstellung Portloom v1 vs. USM, 1:1-Migrationsmatrix und 4-Phasen-Plan zur Ablösung der polyglotten Generatoren durch die einheitliche TypeScript-Runtime. |
| [`06-enterprise-launch-capabilities.md`](./06-enterprise-launch-capabilities.md) | **Enterprise Launchpad Capabilities:** OpenAPI-Kafka-Messages & `KafkaJsTransportBridgeAdapter`, Compacted-Stammdaten-Replikate (`referenceModels`) mit `WITH RECURSIVE`-Hierarchien, Stichtags-Temporalität, `captureSnapshot` & SQL-RLS (`rowPolicies`), kaskadierende 3-Level-UI-Lookups sowie die durchgängige Claim-Check-Dokumentenarchitektur inkl. Zero-Dependency `S3CompatibleBlobClaimCheckAdapter` & WORM Legal-Hold. |
| [`usm-v1.schema.json`](./usm-v1.schema.json) | **Formales Meta-JSON-Schema (Draft 2020-12):** Validiert `RuleLibrary`, `BackendModule`, `FrontendModule` und `VerificationSuite` über den gesamten USM-v1.0-Sprachumfang. |
| [`examples/`](./examples/) | **Klassische Auftrags-Referenz (`order.backend.yaml` / `order-cockpit.frontend.yaml`)** sowie die vollständige **[Golden Reference Mission (`examples/golden-mission/`)](./examples/golden-mission/)** (`usm serve --mission`). |
