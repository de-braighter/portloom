# 06 — Enterprise Launch Capabilities: Kafka Messages, Master-Data Replicas, Hierarchies, Temporal RLS & Claim-Check Documents

Dieses Kapitel ergänzt die Grundarchitektur ([`01`](./01-unified-metamodel-and-approach.md)–[`05`](./05-portloom-consolidation-roadmap.md)) um sämtliche **Enterprise-Produktionsbausteine von USM v1.0**, die das deklarative Mini-OS für verteilte Cloud-/Kubernetes-Landschaften startbereit machen.

---

## 1. OpenAPI 3.1 als universeller Vertrag für REST **und** Kafka Messages

USM benötigt kein separates AsyncAPI-Metamodell: `components/schemas/*` einer OpenAPI-3.1-Spezifikation definieren die kanonischen Schemata sowohl für synchrone HTTP-Operationen als auch für asynchrone **Kafka-Messages**:

- **Inbound Kafka (`inbound.messageBindings`):** Validiert eingehende Payloads vor Ausführung gegen `$fromSchema`, erzwingt Idempotenz im Transaktions-Ledger, führt `create`- oder `transition`-Intents atomar in der `SkeletonMachine` aus und leitet nicht verarbeitbare Poison-Pills deterministisch auf ein Dead-Letter-Topic (`<topic>.dlt`) um.
- **Outbound Kafka (`outbound.outboxEvents`):** Validiert ausgehende Payloads zur Laufzeit gegen `$fromSchema`, projiziert `1:1 + Delta` (mit Compile-Time-Tightness-Beweis), setzt deterministische Partition-Keys (`keyFrom`) sowie W3C-`traceparent`-Header und publiziert über den `TransactionalOutbox`-Relay (`FOR UPDATE SKIP LOCKED`).
- **Produktions-Treiber (`KafkaJsTransportBridgeAdapter`):** Strukturelle Zero-Dependency-Bridge für echte **`kafkajs`**- und **`@confluentinc/kafka-javascript`**-Cluster (`autoCommit: false`, Offset-Commit strikt *nach* erfolgreicher USM-Transaktion sowie Broker-High-Watermark-Abfrage via `admin().fetchTopicOffsets()`).

---

## 2. Verteilte Stammdaten, Hierarchien, Stichtags-Temporalität & Row-Level Security (20.000+ Skala)

Wenn Stammdaten (Organisationseinheiten, Teams, Mitarbeitende, Zolltarife) aus fremden Quellsystemen stammen, löst USM den Cross-Source-Join deklarativ nach **Strategie B (Compacted Kafka Replica + SQL Pushdown)**:

1. **`referenceModels` mit `kafkaReplica`:**
   - Synchronisiert Compacted-Topics (inkl. Tombstone-Löschungen `value = null / ""`) in indizierte lokale SQL-Tabellen (`SQLite` & `PostgreSQL`).
   - **Monotonic-Version-Guard (`versionField`):** `ON CONFLICT (id) DO UPDATE ... WHERE excluded.<ver> > <table>.<ver>` verwirft veraltete Out-of-Order-Events atomar in SQL (`STALE_IGNORED`).
   - **Cold-Start High-Watermark Readiness Gate (`readinessGate: true`):** `/readyz` meldet `503 NOT_READY`, bis alle Replikat-Partitionen ihren Boot-End-Offset erreicht haben.
2. **Multi-Hop-Relationen & Rekursive Hierarchien (`WITH RECURSIVE`):**
   - `relations` kompilieren zu indizierten `LEFT JOIN`-Ketten über beliebig viele Hops (`Dossier -> Officer -> Team -> OrgUnit`) für Filterung, Sortierung, Paginierung und Zero-N+1-Hydrierung virtueller ReadOnly-Felder.
   - `hierarchy.parentField` schaltet den Filteroperator `:subtreeOf` frei — kompiliert zu einer zyklenfesten (`_depth < 32`) `WITH RECURSIVE`-CTE in SQLite & PostgreSQL.
3. **Effektiv-datierte Temporalität & Regulatorische Snapshots:**
   - `temporal: { keyField, validFromField, validToField }` löst Joins (`effectiveAtField`) und Transition-Kontexte (`loadContext.*.asOfFrom`) exakt zum fachlichen Stichtag (`[validFrom, validTo)`) auf.
   - `captureSnapshot` kopiert geprüfte Kontextwerte bei Freigabe in persistente Aggregatfelder, die durch `frozenFields` im Zielzustand unveränderbar eingefroren werden.
4. **Kontextgetriebene Row-Level Security (`rules.rowPolicies`):**
   - Deklarative DNF-Policies (`anyOf` über Rollen, Principal-Claims und Multi-Hop-/Subtree-Pfade) werden direkt in die SQL-`WHERE`-Klausel gepusht (`search`) und vor `read`, `history`, `transition`, `delete` sowie Dokument-Downloads erzwungen.
5. **Kaskadierende 3-Stufen-UI-Lookups (`dependsOn` & `autocomplete`):**
   - Setzt abhängige Kinderfelder in der `SkeletonMachine` transitiv zurück (`OrgUnit -> Team -> Officer`) und führt ab `minQueryLength` serverseitige `:like`-Suchen für 20.000+ Datensätze aus.

---

## 3. First-Class Claim-Check-Dokumentenarchitektur & WORM Legal-Hold

Binärdateien berühren niemals den JSON-State der `SkeletonMachine`, keine JSONB-Spalte, kein Audit-Log und keinen Kafka-Broker — überall fliesst ausschliesslich eine typisierte `DocumentRef` (`blobId`, `filename`, `mimeType`, `sizeBytes`, `sha256`, `scanStatus`, `wormLocked`, `extractedMeta`):

- **Inbound-Upload & Asynchroner AV/OCR-Scan (`inbound.documentBindings`, `kind: upload`):**
  - Prüft Grösse (`413`) & MIME-Allowlist (`415`), berechnet `SHA-256` und markiert Uploads bei `requireScan: true` als `PENDING_SCAN`.
  - Eingehende Scan-/OCR-Events patchen `DocumentRef`-Listen über die reinen JSONLogic-Operatoren `updateByKey`, `all`, `some` und `none`; `always`-Transitionen schalten das Aggregat automatisch weiter, sobald alle Dokumente `CLEAN` sind.
  - Unfertige (`409 BLOB_SCAN_PENDING`) und infizierte (`423 BLOB_QUARANTINED`) Blobs sind für Downloads hart gesperrt.
- **Deklarative Dokumentgenerierung auf Transitionen (`outbound.documentTemplates` + `generateDocuments`):**
  - Projiziert Aggregatdaten via `1:1 + Delta`, rendert valide `%PDF-1.4`-Dokumente (Zero-Dependency-Generator oder Custom-Renderer), legt sie im `BlobClaimCheckPort` ab und hängt die `DocumentRef` vor Outbox-/Kafka-Events an das Aggregat.
- **Automatischer WORM Legal-Hold & Cloud-S3-Adapter:**
  - Friert ein Zielzustand Dokumentfelder via `frozenFields` ein, setzt die `SkeletonMachine` automatisch `wormLocked: true` und sperrt alle enthaltenen `blobId`s im Tresor (`blob.wormLock`).
  - Neben `InMemoryBlobClaimCheckAdapter` und `LocalFsBlobClaimCheckAdapter` bietet **`S3CompatibleBlobClaimCheckAdapter`** reines Node-24-AWS-SigV4-Signing (`AWS4-HMAC-SHA256`, Path- & Virtual-Hosted-Style für AWS S3 / MinIO / Ceph, STS Session Tokens, Presigned Download URLs sowie natives **S3 Object Lock** `COMPLIANCE` / `GOVERNANCE`) ohne externe npm-Abhängigkeit.
- **RLS-, Mandanten- & IDOR-geschützter Download (`kind: download`):**
  - Prüft zuerst RBAC, Mandant und `rowPolicies` des Eltern-Aggregats, verifiziert danach gegen IDOR/BOLA, dass die `blobId` tatsächlich an diesem Aggregat referenziert ist, und prüft beim Streamen die `SHA-256`-Checksumme.
- **Frontend, Serverless Studio & MCP (`kind: document` / `documentList`):**
  - Deklarative Datei-Slots mit Client-MIME-/Grössenprüfung, Scan-/SHA-256-/WORM-Badges im DOM, Web-Crypto-Vault im In-Browser-Studio (`0 node:*`-Imports) und MCP-Tool `usm_upload_document`.

---

## 4. Die «Golden Reference Mission» (`examples/golden-mission/`)

Unter [`examples/golden-mission/`](./examples/golden-mission/) vereint ein durchgängiges Schweizer Zollfreigabe-System sämtliche USM-v1.0-Fähigkeiten in 5 harmonierenden Dateien:

| Datei | Inhalt |
| :--- | :--- |
| [`customs-governance.rules.yaml`](./examples/golden-mission/customs-governance.rules.yaml) | Wiederverwendbare `RuleLibrary` inkl. DMN-Risikorouting-Tabelle `customsClearanceRouting` (`FAST_TRACK_CLEARANCE` vs. `ESCALATED_AUDIT`) mit Compile-Time-Selbsttests. |
| [`customs-events.openapi.yaml`](./examples/golden-mission/customs-events.openapi.yaml) | OpenAPI-3.1-Message-Verträge für 4 Compacted-Stammdaten-Topics (`OrgUnit`, `Team`, `Officer`, `Tariff`), AV/OCR-Scan-Resultate und Outbox-Freigabe-Events. |
| [`customs-api.openapi.yaml`](./examples/golden-mission/customs-api.openapi.yaml) | OpenAPI-3.1-REST-, `HATEOAS-light`- und Claim-Check-Dokument-Vertrag. |
| [`customs-mission.backend.yaml`](./examples/golden-mission/customs-mission.backend.yaml) | `BackendModule` mit 3-Hop-Hierarchie, Temporal-Tarifen, RLS-`rowPolicies`, RBAC-`readPolicies`, AV-Scan-`always`-Transition, DMN-`decide`, `captureSnapshot`, PDF-1.4-Generierung und WORM-Freeze. |
| [`customs-cockpit.frontend.yaml`](./examples/golden-mission/customs-cockpit.frontend.yaml) | `FrontendModule` mit 3-stufiger Lookup-/Autocomplete-Kaskade (`OrgUnit -> Team -> Officer`), `documentList`-Upload, `document`-Zertifikatskarte und 3-Level-Harel-Statechart. |

Direkt startbar im Browser & Serverless Live-Studio mit:

```bash
npm --prefix usm run usm -- serve --mission
```
