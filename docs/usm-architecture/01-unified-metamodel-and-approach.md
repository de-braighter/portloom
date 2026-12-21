# 01 — Deklarative Hexagon-Architektur & Unified System Metamodel (USM v1.0)

**Vollständige Architektur-Dokumentation: Datenmodell, Zustandsautomat, JSONLogic-Regelbibliothek und `1:1 + Delta`-Projektion über Backend, OpenAPI und Frontend.**

---

## 1. Leitidee & Motivation

### Das Grundproblem klassischer Anwendungsentwicklung
In typischen Geschäfts- und Prozessanwendungen (ERP, Auftragsabwicklung, Antragsstrecken, Backoffice-Portale, B2B-Plattformen) besteht bis zu **80 % des Quellcodes aus strukturellem Wiederholungscode**:
* Datenstrukturen werden fünfmal abgetippt (DB-Tabelle, JPA-Entity, Domänenmodell, REST-DTO, Frontend-Formularmodell).
* Mapper kopieren namensgleiche Felder von Schicht zu Schicht.
* Zustandsprüfungen und Berechtigungen (`if (status == SUBMITTED && user.hasRole(...))`) werden im Backend, im API-Controller und ein zweites Mal im Frontend zur Button-Steuerung programmiert.
* Für Standard-Operationen (Anlegen, Lesen, Paginieren, Filtern, Validieren, Audit-Logging, Optimistic Locking) entstehen pro Entität Dutzende fast identischer Klassen.

### Warum klassische Low-Code- und Generator-Ansätze oft scheitern
Historische Versuche, „Programmierung durch Konfiguration zu ersetzen“ (4GL, MDA, monolithische Low-Code-Suiten), laufen regelmäßig in vier Fallen (*Teslers Gesetz der Erhaltung der Komplexität*):
1. **Die String-/YAML-Programmierfalle:** Wenn man Schleifen, komplexe Transformationen und Imperativ-Logik in Konfigurationsdateien presst, entsteht eine schlechte Programmiersprache ohne Typprüfung, Debugger und Tests (*Inner-Platform Effect*).
2. **Fehlende Systemgrenzen:** Ein einziges durchgereichtes Datenmodell koppelt Datenbank, öffentliche API und Benutzeroberfläche hart aneinander – jede interne Änderung bricht sofort alle Clients, und interne Felder leaken nach außen.
3. **Die 90-%-Wand ohne Escape Hatch:** Die ersten 90 % gehen per Klick, aber für die letzten 10 % echter Fach- oder Integrationskomplexität muss man gegen das Framework kämpfen.
4. **Proprietäre Kopplung:** Frontend und Backend verstehen sich nur über interne Spezialprotokolle und funktionieren nicht mit bestehenden Fremdsystemen.

### Die Antwort dieses Ansatzes in einem Satz
> Ein **gehärteter Laufzeit-Kernel** ([`03-skeleton-execution-machine.md`](./03-skeleton-execution-machine.md)) implementiert die technische Mechanik über **Ports & Adapters** einmal universell; die einzelne Anwendung beschreibt in **Backend und Frontend nach exakt demselben Prinzip** nur noch **Schema, Zustandsautomat, deklarative Regeln (JSONLogic) und das minimale Abweichungs-Delta (`1:1 + Delta`)** – strikt getrennt, aber formal verbunden über **Standard-OpenAPI + HATEOAS-light**.

---

## 2. Gesamtüberblick: Zwei autonome Hexagone, eine Sprache

Backend und Frontend verschmelzen **nicht** zu einem Monolithen. Sie sind **zwei strikt getrennte Hexagone**, die intern nach identischen Gesetzen funktionieren, dieselbe **projektübergreifende Regelbibliothek** einbinden können und nach außen ausschließlich über einen normalen **OpenAPI-3.1-Vertrag** kommunizieren.

```mermaid
flowchart TB
    subgraph LIB["Projektuebergreifende Artefakte"]
        RLIB["Wiederverwendbare Regelbibliothek (kind: RuleLibrary)"]
    end

    subgraph FE_HEX["Frontend-Hexagon (kind: FrontendModule)"]
        direction LR
        FE_IN["Driving Adapters: Design-System & URL-Router"]
        FE_CORE["Frontend-Kernel: UI-Schema + Wizard-Statechart + JSONLogic"]
        FE_OUT["Driven Adapters: Generischer OpenAPI-Client / Mock / LocalDraft"]
        FE_IN <-->|"Surfaces & Intents (1:1 + UI-Delta)"| FE_CORE
        FE_CORE <-->|"Port-Invoke (1:1 + Port-Delta)"| FE_OUT
    end

    OAPI["Standard-OpenAPI 3.1 + HATEOAS-light (_actions, _version) + RFC 7807"]

    subgraph BE_HEX["Backend-Hexagon (kind: BackendModule)"]
        direction LR
        BE_IN["Driving Adapters: Generischer OpenAPI-REST / gRPC / Kafka-In"]
        BE_CORE["Backend-Kernel: Domaenenschema + Lebenszyklus-Automat + JSONLogic"]
        BE_OUT["Driven Adapters: SQL/JSONB-Persistenz + Outbox + Fremd-APIs"]
        BE_IN <-->|"Operation-Binding (1:1 + API-Delta)"| BE_CORE
        BE_CORE <-->|"Storage & Events (1:1 + DB-Delta)"| BE_OUT
    end

    RLIB -.->|"$useRule + Feld-Binding"| FE_CORE
    RLIB -.->|"$useRule + Feld-Binding"| BE_CORE
    FE_OUT <-->|"HTTP / JSON"| OAPI
    OAPI <-->|"HTTP / JSON"| BE_IN
```

---

## 3. Die 6 universellen Grundbausteine

Alle Schichten dieses Systems bestehen aus denselben sechs Konzepten:

### 3.1 Das `1:1 + Delta`-Prinzip (mit Zielschema-Whitelist)
Überall dort, wo Daten eine Grenze passieren (REST ↔ Domäne, Domäne ↔ Datenbank, OpenAPI ↔ UI-Modell, Command ↔ Aggregat), arbeitet ein **generischer Delta-Mapper**:
* **Konvention (`Delta = 0`):** Namensgleiche, typkompatible Felder werden automatisch `1:1` übertragen – kein Mapper-Code nötig.
* **Sicherheit durch Zielschema-Whitelist:** „1:1“ kopiert niemals blind alle Quellfelder, sondern **nur Felder, die im Zielschema explizit erlaubt sind**. Ein internes Backend-Feld (`internalRiskFlag`) kann dadurch niemals versehentlich über OpenAPI oder Kafka nach außen dringen.
* **Strukturelles Delta statt Transformationssprache:** Im Delta sind nur einfache, statisch prüfbare Projektionen erlaubt (`include`, `exclude`, `rename` inkl. Pfad-Flatten/Nesting, `defaults`, `constants`, `enumMap`, `narrow`). Komplexe Berechnungen gehören in Regeln oder Code-Hooks, niemals ins Mapping.

### 3.2 Der Zustandsautomat (inkl. CRUD als `Delta = 0`)
Jede geschäftliche Ressource und jeder UI-Interaktionsfluss hat einen wohldefinierten Lebenszyklus:
* **Transitionen statt blindem Überschreiben:** Änderungen passieren nicht durch unkontrolliertes `PUT` auf den Gesamtdatensatz, sondern durch fachliche Übergänge (`Transition` / `Intent`), die jeweils ein genau zugeschnittenes Eingabeschema (`Command`) erwarten:
  $$\text{Alter Zustand} + \text{Command} \xrightarrow{\text{Guard} + \text{Rules}} \text{Neuer Zustand} + \text{Änderungs-Delta}$$
* **Stufenloses Kontinuum von CRUD zu Workflow:** Einfache Stammdaten ohne besonderen Prozess benötigen keine andere Architektur. Lässt man `stateMachine` weg (`Delta = 0`), erzeugt der Kernel automatisch einen trivialen 1-Zustand-Automaten (`ACTIVE`) mit Standard-CRUD. Wächst die Fachlichkeit später, ergänzt man schrittweise Zustände und Guards.
* **Gratis-Nebeneffekte:** Weil der Kernel das exakte Änderungs-Delta zwischen Vorher und Nachher berechnet, fallen **Audit-Trail, Outbox-Domain-Events und minimale SQL-Updates** ohne Zusatzcode ab.

### 3.3 JSONLogic als homogene, terminierende Regelsprache
Alle Regeln werden als **JSONLogic-Bäume** direkt in YAML/JSON notiert:
* **Kein String-Code im YAML:** Eine Regel wie `{ ">=": [{ "var": "amount" }, 1000] }` ist ein reiner Datenbaum.
* **Bewusst nicht Turing-vollständig:** Keine Endlosschleifen, keine Seiteneffekte, keine I/O-Aufrufe innerhalb einer Regel – jede Auswertung terminiert garantiert deterministisch.
* **Sprachübergreifend identisch:** Derselbe JSONLogic-Baum läuft unverändert im Backend und im Frontend.
* **Statisch typprüfbar:** Jeder Variablenzugriff `{ "var": "..." }` wird beim Build gegen die aufgelösten Schemas geprüft. Existiert ein Feld nicht oder passt ein Typ nicht zum Operator, bricht der Build sofort ab.
* **Kontrollierte Standard-Erweiterung:** Neben den JSONLogic-Kernoperatoren (`and`, `or`, `!`, `===`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `if`, `missing`) stellt der Kernel vier reine Aggregat-Operatoren bereit: `len`, `count`, `sum`, `sumMap`.

### 3.4 Die projektübergreifende Regelbibliothek (`kind: RuleLibrary`)
Damit Regeln zwischen Backend und Frontend **sowie über spätere Projekte hinweg** wiederverwendet werden können – obwohl die Datenmodelle dort unterschiedlich heißen (`entity.totalAmount` im Backend vs. `OrderView.totalAmount` im UI vs. `Invoice.grossTotal` im nächsten Projekt) –, sind Bibliotheksregeln **parametrisiert**:
* **Typisierte Parameter-Signatur:** Eine Regel in der Bibliothek kennt keine konkreten Modellnamen, sondern deklariert abstrakte Eingangsparameter (`params: { amount: { type: number }, reason: { type: string } }`).
* **Deklaratives Binding beim Einbinden (`$useRule`):** Backend und Frontend rufen dieselbe Regel per Referenz auf und binden ihre lokalen Modellpfade an die Parameter (`with: { amount: { var: "OrderView.totalAmount" }, reason: { var: "RejectCommand.reason" } }`).
* **Eingebaute Testvektoren (`tests`):** Jede Regel in der Bibliothek bringt ihre eigenen Eingabe-/Erwartungs-Beispiele direkt im YAML mit und ist damit ohne laufende Applikation zu 100 % isoliert testbar.

### 3.5 Standard-OpenAPI + HATEOAS-light als Entkopplungsanker
Die OpenAPI ist der einzige Berührungspunkt zwischen Backend und Frontend:
* **Vollständige Standardkonformität:** Keine proprietären Protokolle. Jedes API-Gateway, Swagger UI und jedes externe Partnersystem versteht die Schnittstelle sofort – und umgekehrt kann das Frontend über denselben Mechanismus jedes beliebige Fremdsystem mit OpenAPI anbinden.
* **HATEOAS-light (`_actions` & `_version`):** Jede gelesene Ressource liefert zwei schlanke, schreibgeschützte Metadatenfelder mit:
  * `_actions`: Liste der OpenAPI-`operationId`s, die für **genau diesen Datensatz in seinem aktuellen Zustand und für den aktuell angemeldeten Benutzer** jetzt erlaubt sind (z. B. `["approveOrder", "rejectOrder"]`).
  * `_version`: Ganzzahlige Versionsnummer für durchgehendes Optimistic Locking von der DB bis ins UI-Formular und zurück.

### 3.6 Typsichere Escape Hatches auf jeder Ebene
Das System erzwingt niemals Konfigurations-Akrobatik für die letzten 10 % Spezialfälle. Jede Schicht besitzt einen benannten Ausstiegspunkt in echten Code:
* **In Regeln:** `customFunction` (reine Funktion für komplexe Tarif-/Finanzmathematik).
* **An Adaptern:** `customMapper`, `customService`, `customAdapter` (für komplexe SQL-Abfragen oder eigenwillige Legacy-Systeme).
* **In der Oberfläche:** `customComponent` (für Spezial-Widgets wie Landkarten, Kalender-Plantafeln oder 2D/3D-Canvas, eingebettet in denselben Zustands- und Datenvertrag).

---

## 4. Die Schichten im Detail

### 4.1 Die Regelbibliothek (`RuleLibrary`)
Eine Regelbibliothek ist ein eigenständiges, versionierbares Paket (siehe [`examples/governance-core.rules.yaml`](./examples/governance-core.rules.yaml)):
1. **`params`:** JSON-Schema der erwarteten Parameter.
2. **`logic`:** JSONLogic-Baum, der ausschließlich auf diese Parameter zugreift.
3. **`defaultErrorKey`:** Standardisierter i18n-/Fehlercode bei Verletzung.
4. **`tests`:** Liste von `{ name, given, expect }`-Fällen, die der Build-Validator vor jeder Veröffentlichung ausführt.

### 4.2 Das Backend-Hexagon (`BackendModule`)
Ein Backend-Modul (siehe [`examples/order.backend.yaml`](./examples/order.backend.yaml)) beschreibt einen fachlichen Service ohne Boilerplate-Klassen:
* **`domain.aggregates`:** Definiert das kanonische Domänenschema (entweder eigenständig oder per `$fromSchema` + `delta` abgeleitet, ergänzt um rein interne Domänenfelder), die erlaubten `commands` und den `stateMachine`-Graphen.
* **`rules`:** Gliedert sich in vier klare Rollen:
  * `accessPolicies`: Wer darf welchen Übergang grundsätzlich auslösen? (JSONLogic über `principal` und `entity`).
  * `guards`: Fachliche Zustands-Vorbedingungen ohne Command-Payload.
  * `invariants`: Prüfungen über `(entity, command)` während des Übergangs – bei Verletzung antwortet der Kernel automatisch mit **HTTP 400/422 im RFC-7807-Format** inklusive Feldzuordnung (`field` + `errorKey`).
  * `computed`: Abgeleitete Felder, die der Kernel nach erfolgreichem Übergang setzt (z. B. `rejectedBy: principal.subject`, Summen, Risiko-Flags).
* **Automatische HATEOAS-light-Engine im Backend:** Beim Laden eines Aggregats prüft der Kernel alle im aktuellen `status` definierten Übergänge gegen `accessPolicy` und `guard`. Alle erfüllten Übergänge werden über das `inbound.openapiBindings`-Mapping in ihre OpenAPI-`operationId` aufgelöst und in `_actions` ausgegeben.
* **`inbound.openapiBindings`:** Verbindet jede `operationId` der OpenAPI mit `create`, `read`, `search`, `delete` oder einem `transitionIntent` des Automaten (inkl. optionalem `requestDelta` / `responseDelta` zur Entkopplung von `v1`- und `v2`-APIs).
* **`outbound.persistence`:** Ein einziger generischer SQL/JSONB-Adapter ersetzt Entity-, Mapper-, Repository- und PredicateBuilder-Klassen:
  * Konvertiert standardmäßig `camelCase ↔ snake_case`, vergibt `UUID v7`, pflegt `created_at`/`updated_at` und prüft bei jedem Schreibvorgang `WHERE id = ? AND version = ?`.
  * Löst verschachtelte Aggregat-Daten über drei deklarative Strategien auf: `flatten` (flache Spalten), `jsonbColumns` (typisierte JSONB-Spalte) oder `childTables` (echte 1:N-Kindtabellen).
  * Übersetzt `SearchRequest`-Filter, Sortierung und Paginierung automatisch anhand des Domänenschemas in parametrisiertes SQL.
* **`outbound.outboxEvents`:** Schreibt Domänen-Events samt berechnetem Änderungs-Delta in derselben Datenbank-Transaktion in die Outbox-Tabelle (Transactional Outbox Pattern), gefiltert durch ein eigenes Event-`delta`.

### 4.3 Das Frontend-Hexagon (`FrontendModule`)
Das Frontend (siehe [`02-ui-metamodel-deep-dive.md`](./02-ui-metamodel-deep-dive.md) und [`examples/order-cockpit.frontend.yaml`](./examples/order-cockpit.frontend.yaml)) ist ein vollwertiges Interaktions-Hexagon:
* **`contracts` & `models`:** Importiert OpenAPI-Schemas und Operationen `1:1` und ergänzt im `delta` nur lokale UI-Hilfsfelder (`extend`), verschärfte Eingaberegeln (`narrow`) und semantische Hinweise (`semantics` wie `money` oder `lookup` gegen einen Such-Endpunkt).
* **`stateMachine` (UI-Statechart):**
  * Kann einen einzelnen Backend-API-Call (`createOrder`) in beliebig viele lokale UI-Zustände auffächern (z. B. `creating.stepBasics → creating.stepReview`), Entwürfe lokal zwischenspeichern und Dialog-Überlagerungen (`viewing.confirmingReject`) steuern.
  * Bringt für jeden `invoke`-Aufruf einen **eingebauten Transport-Subautomaten** (`idle → pending → success | error`) mit.
  * Koppelt Aktionen über `affordance` automatisch an `_actions` aus der HATEOAS-light-Antwort (`Delta = 0`).
* **`rules`:** Wertet lokale `guards`, `derivations` und `fieldPolicies` (`visibleWhen`, `editableWhen`, `requiredWhen`, `validWhen`) sofort reaktiv während der Benutzereingabe aus – inklusive geteilter Regeln aus der `RuleLibrary`.
* **`routes`:** Koppelt Browser-URLs (Pfad- und Query-Parameter) bidirektional an Zustände und Kontextfelder.
* **`surfaces` (Abstrakte UI-Archetypen ohne HTML/CSS):** Beschreibt die Oberfläche rein nach ihrer semantischen Absicht (`Workspace`, `Dialog`, `Sheet`, `Section`, `Steps`, `Tabs`, `Split`, `Collection`, `ReadView`, `Form`, `ActionBar`, `FeedbackRegion`).

---

## 5. Betrieb, Fehlerfluss, Versionierung & Statische Beweiskette

### 5.1 Durchgängiger Fehler- und Konfliktfluss
Alle Ebenen sprechen denselben RFC-7807-Vertrag (`application/problem+json`):
* **Feldvalidierung (400 / 422):** Schlägt im Backend eine `invariant`-Regel fehl (`field: "reason"`, `errorKey: "order.reject.detailedReasonRequired"`), serialisiert der Backend-In-Adapter ein RFC-7807-Problem mit Feld-Array; der Frontend-Out-Adapter mappt das Feld über sein `portDelta` zurück und markiert exakt das Eingabefeld im aktiven `Form`.
* **Nebenläufigkeits-Konflikt (409 Conflict):** Ändern zwei Benutzer denselben Auftrag gleichzeitig, erkennt der Backend-Persistenz-Adapter die abweichende `_version` (`0 rows updated`) und liefert `409 Conflict`; der Frontend-Transport-Automat wechselt deterministisch in den Konflikt-Feedback-Zustand.

### 5.2 API-Evolution (`v1` und `v2` parallel ohne Code-Duplizierung)
Muss das Backend eine neue OpenAPI `v2` einführen (z. B. Feld `reason` heißt neu `comment`), während ältere Clients noch `v1` nutzen:
1. Das Domänenmodell und der Zustandsautomat in der Mitte bleiben **einmalig**.
2. Unter `contracts` werden `ordersApiV1` und `ordersApiV2` eingebunden.
3. In `inbound.openapiBindings` binden beide auf denselben Übergang `REJECT` – `v1` mit einem einzeiligen `requestDelta: { rename: { reason: rejectionReason } }`, `v2` mit `requestDelta: { rename: { comment: rejectionReason } }`.

### 5.3 Die 7 statischen Build- & Startup-Garantien

```mermaid
sequenceDiagram
    participant RL as 1. RuleLibrary
    participant DB as 2. DB-Schema (Flyway)
    participant BE as 3. BackendModule
    participant OA as 4. OpenAPI 3.1
    participant FE as 5. FrontendModule

    RL->>RL: Selbsttest aller Regel-Testvektoren & Parameter-Typen
    RL->>BE: Typpruefung aller $useRule-Bindings gegen Backend-Modelle
    DB->>BE: Abgleich (Domaenenschema + DB-Delta == echte SQL-Spalten)
    BE->>OA: Abgleich (Alle operationIds gebunden, Whitelist schuetzt interne Felder)
    OA->>FE: Abgleich (Alle Frontend-Invokes + portDelta erfuellen OpenAPI-Constraints)
    RL->>FE: Typpruefung aller $useRule-Bindings gegen Frontend-Modelle
    FE->>FE: Erreichbarkeit aller States, Routen, Trigger-Intents & JSONLogic-Pfade
```

1. **Regel-Korrektheit:** Keine Regelbibliothek kann gebaut werden, wenn einer ihrer eingebetteten `tests` fehlschlägt.
2. **Parameter-Typsicherheit:** Jedes `$useRule`-Binding in Backend und Frontend muss auf existierende Modellpfade mit exakt passenden JSON-Schema-Typen zeigen.
3. **Datenbank-Konsistenz:** Beim Backend-Start prüft der Kernel `(Domänenschema + Persistenz-Delta)` gegen die echten JDBC-Tabellenmetadaten nach Flyway.
4. **Leakage-Freiheit:** Interne Domänenfelder ohne Freigabe im Zielschema können weder über OpenAPI noch über Outbox-Topics abfließen.
5. **Constraint-Monotonie:** Ein Frontend-Delta darf OpenAPI-Regeln nur verschärfen, niemals unterlaufen.
6. **HATEOAS-Konsistenz:** Jede `affordance` im Frontend verweist auf eine reale `operationId`, für die im Backend ein Übergang existiert.
7. **Deadlock-Freiheit der UI:** Jeder `ActionTrigger` wird im Automaten behandelt, und jeder `Dialog` hat einen gültigen Rückweg.

---

## 6. Bewusste Grenzen des Ansatzes (Was NICHT hiermit modelliert wird)

Das Metamodell ist maßgeschneidert für **diskrete, transaktionale Geschäfts-, Steuerungs- und Workflow-Systeme (Control Plane / OLTP)**. Es ist bewusst *nicht* gedacht für:
* **Kontinuierliche Echtzeit- & Signal-Datenpfade (Data Plane):** Audio-/Video-Codecs, Physik-/Game-Loops, High-Frequency-Trading, Netzwerk-Proxies.
* **Schwerlast-Algorithmik & Subsymbolische KI:** Mathematische Solver (Touren-/Schichtoptimierung), ML-Inferenz, 3D-Geometrie-Kerne → *diese leben als eigenständiger Code hinter einem Driven Port (`externalPorts` / `customAdapter`), während der Kernel nur Auftrag und Ergebnis orchestriert*.
* **Formlose Kreativ-Werkzeuge:** Freie Zeichenflächen (Whiteboards, Grafikeditoren) → *werden als `customComponent` in eine Surface eingehängt*.
* **Komplexe historische Datenmigrationen:** Wenn ein alter Zustand in zwei neue fachliche Zustände aufgespalten wird, entscheidet ein explizites Migrationsskript (Flyway), in welchen Zielzustand Altdaten wandern.

---

## 7. Referenzartefakte

* Formales JSON Schema (Draft 2020-12): [`usm-v1.schema.json`](./usm-v1.schema.json)
* Durchgehendes 4-Dateien-Beispiel:
  1. [`examples/governance-core.rules.yaml`](./examples/governance-core.rules.yaml)
  2. [`examples/orders.openapi.yaml`](./examples/orders.openapi.yaml)
  3. [`examples/order.backend.yaml`](./examples/order.backend.yaml)
  4. [`examples/order-cockpit.frontend.yaml`](./examples/order-cockpit.frontend.yaml)
