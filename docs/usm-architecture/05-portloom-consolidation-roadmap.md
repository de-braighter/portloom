# 05 — Portloom Konsolidierungs-Roadmap: Von 5 Sprach-Generatoren zu einer TypeScript-Runtime

Dieses Dokument beschreibt, wie die in [`usm/`](../../usm/README.md) implementierte **USM-Referenzlaufzeit (`@portloom/usm-runtime`)** den bisherigen polyglotten Generator-Stack (`Java`, `Go`, `Rust`, `Python`, `Node` + `x-portloom` OpenAPI-Extensions) zu **einer einzigen, nativen TypeScript/JSON-Runtime** konsolidiert.

---

## 1. Warum die Konsolidierung auf eine TypeScript-Runtime radikal vereinfacht

| Dimension | Bisheriger Portloom-v1-Ansatz | Neuer Portloom-USM-Ansatz (`@portloom/usm-runtime`) |
| :--- | :--- | :--- |
| **Laufzeiten & Pflegeaufwand** | 5 parallele Backend-Engines + Codegeneratoren (Java, Go, Rust, Python, Node) müssen bei jedem Feature synchron nachgezogen werden. | **Eine einzige TypeScript-Runtime** (`src/kernel/` ~450 Zeilen, 0 externe Abhängigkeiten), die identisch in Node.js 24, im Browser und im Headless-Test-Runner läuft. |
| **OpenAPI-Vertrag** | Öffentliche OpenAPI ist mit Backend-Implementierungsdetails (`x-portloom` Flows, SQL-Bindings, Timers) durchsetzt und muss vor Veröffentlichung per `OpenApiSanitizer` bereinigt werden. | **100 % reine Standard-OpenAPI 3.1** (+ schlankes HATEOAS-light `_actions` & `_version`). Backend-Interna (`order.backend.yaml`) und UI-Interna (`order-cockpit.frontend.yaml`) bleiben strikt in ihren eigenen Hexagonen. |
| **Geschäftsregeln** | Imperative Hook-/Witness-Klassen pro Zielsprache implementiert. | **Deklarative JSONLogic-ASTs** + projektübergreifend wiederverwendbare **`RuleLibrary`** (mit eingebetteten Selbsttests), identisch im Backend *und* live beim Tippen im Frontend ausgewertet. |
| **Daten-Mapping** | Generierte DTOs & Record-Mapper. | **Generischer `1:1 + Delta`-Projector** mit Zielschema-Whitelist, Diff-Berechnung, Partial-SQL-`UPDATE` und rollenbasierter Feld-Maskierung (`readPolicies`). |
| **Clients & KI-Agenten** | Separate Codegen-Pipelines pro UI-Framework und MCP-Client. | Ein einziger **`SurfaceProjector`** treibt sowohl beliebige **12-Slot-Design-Systeme** (Web-DOM, React, Angular, Vue, TUI) als auch den **Headless MCP JSON-RPC 2.0 Agent-Adapter**. |

---

## 2. Konkrete 1:1-Abbildung von Portloom v1 auf USM v1.0

Bestehende Portloom-v1-Spezifikationen lassen sich verlustfrei in die vier USM-Artefakttypen überführen:

| Portloom v1 Konzept | USM v1.0 Äquivalent | Gewinn bei der Überführung |
| :--- | :--- | :--- |
| `x-portloom.projections` & `slices` | `BackendModule.domain.aggregates` (`$fromSchema` + `SchemaDelta`) | Interne Domänenfelder (`extend`) sind durch Zielschema-Whitelisting automatisch vor API- und Kafka-Leakage geschützt. |
| `x-portloom.adapters` (`relational \| http`) | `outbound.persistence` (`SQLite` / `Postgres JSONB`), `outbound.externalPorts` | Diff-basierte Partial-Updates, `usm_audit_log`-Historie und `Idempotency-Key` ohne Codegenerierung. |
| `x-portloom.flows` (`when.guards`, `_allowedFlows`) | `stateMachine` + `rules` (`accessPolicies`, `guards`, `invariants`, `computed`) → `_actions` | Guards und Invarianten sind keine opaken Code-Hooks mehr, sondern statisch typgeprüfte JSONLogic-Bäume / `RuleLibrary`-Aufrufe. |
| `x-portloom.triggers` (`messages`, `timers`) | `inbound.eventBindings` & `states.<STATE>.timers` (`after: PT24H`) | Transaktionale SLA-Timer (automatisch storniert bei Zustandswechsel) & modulübergreifende Kompensations-Sagas. |
| `ui.portloom.yaml` (`pages`, `blocks`, `reactions`) | `FrontendModule` (`models`, hierarchische `stateMachine`, `routes`, `surfaces` mit `uiDelta`) | Echte Harel-Statecharts (mehrstufige Wizards über einem einzigen API-Call) + Live-Feldvalidierung über dieselbe `RuleLibrary`. |
| `e2e.portloom.yaml` & `ui-e2e.portloom.yaml` | `VerificationSuite` (`orders.e2e.usm.yaml`) via `usm verify` | Eine einzige selektorfreie Suite prüft API-Verträge (inkl. RS256-OIDC & RFC 7807) und UI-Flows direkt über MCP JSON-RPC 2.0. |

---

## 3. Vierstufiger Migrations- und Konsolidierungsplan

### Phase 1 — Referenzkern & CLI etablieren *(Abgeschlossen auf `feat/usm-skeleton-runtime`)*
* Zero-I/O `SkeletonMachine`, 5-Pass-`SkeletonCompiler`, `RuleLibrary`, SQLite- & Postgres-`JSONB`-Adapter, RS256-OIDC/JWKS + Multi-Tenancy, `externalPorts`, SLA-Timer & Sagas, RBAC-Maskierung & Audit-Timeline, 12-Slot Web-DOM-Adapter, MCP-Agent-Adapter, `VerificationSuite` und `usm`-CLI (`check`, `compile`, `diagram`, `verify`, `serve`).

### Phase 2 — Live-Showroom & In-Browser-Playground (`ui/site`) auf USM umstellen
* Da `src/kernel/` und `src/adapters/frontend/` **null Node.js-Abhängigkeiten** besitzen, kann der Portloom-Showroom (`portloom.de-braighter.cloud`) den kompletten Backend- **und** Frontend-Kernel (mit `InMemoryStateStoreAdapter`) direkt im Browser-Tab des Besuchers ausführen.
* Änderungen im Live-YAML-Editor kompilieren in `< 15 ms` ein neues `ApplicationSkeleton`, aktualisieren sofort die generierten Mermaid-Diagramme (`generateMermaidDiagrams`) und rendern sowohl die 12-Slot-Oberfläche als auch die MCP-Agent-Sicht live ohne Backend-Roundtrip.

### Phase 3 — dünne 12-Slot-Wrapper für bestehende Enterprise-Design-Systeme
* Statt eigener Codegeneratoren für `@portloom/angular`, `@portloom/react` und `@portloom/vue` schrumpft jede Framework-Anbindung auf **eine einzige ~150-Zeilen-Datei**, die lediglich `ReactiveSnapshotStore.subscribe` einbindet und die 12 Slots der `DesignSystemRegistry` auf die Komponentenbibliothek des Kunden (z. B. Post Design System, Material, Bootstrap) abbildet.

### Phase 4 — Rückbau der polyglotten Generator-Matrix (`v2.0` Cutover)
* Überführung des `orders`-Referenzbeispiels als kanonisches USM-Paket.
* Archivierung der redundanten Sprach-Implementierungen (`portloom-*` Java-Codegen, `go/`, `rust/`, `python/`) zugunsten der einheitlichen TypeScript/Node-24-Produktionsruntime (`@portloom/usm-runtime`).
