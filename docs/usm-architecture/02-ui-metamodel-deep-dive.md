# 02 — Abstraktes UI-Metamodell (UIM) — YAML/JSON, JSONLogic & HATEOAS-light

Dieses Dokument spezifiziert das technologie- und Layout-pixelunabhängige **UI-Metamodell (UIM)** als Frontend-Ausprägung (`kind: FrontendModule`) von [`usm-v1.schema.json`](./usm-v1.schema.json). Es überträgt das Backend-Architekturprinzip (**Hexagon + Schema + Zustandsautomat + Rule Engine + `1:1-Konvention mit Delta`**) auf das Frontend und verankert es auf **Standard-OpenAPI**.

> [!IMPORTANT]
> **Festgelegte Kernentscheidungen:**
> 1. **Homogenes Format (`YAML / JSON`):** Das gesamte UI-Modul ist reines Daten-AST, validiert über [`usm-v1.schema.json`](./usm-v1.schema.json) (`$schema`) für volle IDE-Autovervollständigung ohne eigenen Language-Server.
> 2. **Regelsprache (`JSONLogic`):** Regeln sind keine eingebetteten String-Skripte, sondern native JSONLogic-Bäume in YAML/JSON (inkl. `$useRule`-Aufrufen aus einer [`RuleLibrary`](./examples/governance-core.rules.yaml)) – garantiert terminierend, identisch ausführbar in Backend und Frontend und über `{"var": "..."}` beim Build statisch gegen die Schemas typprüfbar.
> 3. **Laufzeit-Berechtigungen (`HATEOAS-light`):** Ressourcen liefern erlaubte Übergänge als Liste von OpenAPI-`operationId`s mit (Konvention: `_actions: string[]`). Dadurch steuert der UI-Kernel Buttons und Transitionen im Standardfall mit **`Delta = 0`** vollautomatisch.

---

## 1. Gesamtarchitektur des UI-Hexagons

```mermaid
flowchart LR
    subgraph DRIVING["Driving Adapters (Links)"]
        RENDER["Design-System Renderer"]
        ROUTER["URL / Router Port"]
    end

    subgraph KERNEL["UI-Kernel (Deklaratives YAML/JSON)"]
        SURFACE["5. Abstrakte Surfaces & Archetypen"]
        RULES["4. JSONLogic Rule-Engine"]
        FSM["3. Hierarchischer Zustandsautomat"]
        MODEL["2. UI-Schema (1:1 OpenAPI + UI-Delta)"]
        SURFACE --> FSM
        FSM --> MODEL
        RULES --> MODEL
        RULES --> SURFACE
        RULES --> FSM
    end

    subgraph DRIVEN["Driven Adapters (Rechts)"]
        OAPI_ADAPT["1. Generischer OpenAPI-Adapter (1:1 + API-Delta)"]
        LOCAL_ADAPT["LocalDraft / Storage-Adapter"]
        MOCK_ADAPT["OpenAPI-Mock-Adapter (Tests)"]
    end

    RENDER -- "User Intents (Events)" --> FSM
    SURFACE -- "View-Projektion" --> RENDER
    ROUTER <-->|"Bidirektionaler State-Sync"| FSM
    FSM -- "operationId + Payload" --> OAPI_ADAPT
    FSM -- "Draft-Persistenz" --> LOCAL_ADAPT
    OAPI_ADAPT -. "Austauschbar im Test" .- MOCK_ADAPT
    OAPI_ADAPT -- "HTTP + HATEOAS-light (_actions)" --> BACKEND["Backend / Fremdsystem"]
```

---

## 2. Der HATEOAS-light-Vertrag in der OpenAPI

Damit Frontend und Backend strikt getrennt bleiben, das Frontend aber niemals Backend-Zustandsautomaten oder Berechtigungsregeln nachprogrammieren muss, gilt in der OpenAPI eine minimale, 100 % standardkonforme Schema-Konvention:

```yaml
# Ausschnitt aus examples/orders.openapi.yaml
components:
  schemas:
    ResourceAffordances:
      type: object
      properties:
        _actions:
          type: array
          readOnly: true
          description: "Erlaubte OpenAPI operationIds fuer diese Instanz und den aktuellen User"
          items:
            type: string
          example: ["approveOrder", "rejectOrder"]
        _version:
          type: integer
          readOnly: true
          description: "Optimistic-Locking-Version (wird bei Commands via If-Match / Payload zurueckgesendet)"
```

**Der `Delta = 0`-Hebel durch HATEOAS-light:**
Wenn im UI-Zustandsautomaten ein Übergang über `affordance` oder `invoke` mit `ordersApi.rejectOrder` verknüpft ist, erkennt der UI-Kernel die `operationId: rejectOrder` automatisch und prüft ohne jede manuelle Guard-Regel, ob `"rejectOrder"` in `_actions` der geladenen Ressource enthalten ist. Ist sie nicht enthalten, wird der zugehörige `ActionTrigger` automatisch gesperrt bzw. ausgeblendet.

---

## 3. Die 7 Säulen des UI-Metamodells

```mermaid
classDiagram
    direction TB
    class FrontendModule {
        +$schema: URI
        +usmVersion: String
        +module: String
    }
    class ContractImport {
        +alias: String
        +openapi: URI
        +affordanceField: String = "_actions"
    }
    class FrontendModel {
        +$fromSchema: OpenAPIRef
        +$fromOperation: OperationId
        +delta: SchemaDelta
    }
    class FrontendStateMachine {
        +initial: StateId
        +states: Map~StateId, StateNode~
    }
    class FrontendRuleSet {
        +guards: Map
        +fieldPolicies: Map
        +derivations: Map
    }
    class SurfaceNode {
        +archetype: SurfaceArchetype
        +uiDelta: PresentationDelta
        +regions: Map
    }
    class RouteBinding {
        +path: PathTemplate
        +state: StateId
    }
    class CustomEscapeHatch {
        +customComponent: String
    }

    FrontendModule *-- ContractImport : "1. importiert OpenAPI"
    FrontendModule *-- FrontendModel : "2. Daten (1:1 + Delta)"
    FrontendModule *-- FrontendStateMachine : "3. Ablauf & Wizards"
    FrontendModule *-- FrontendRuleSet : "4. JSONLogic AST"
    FrontendModule *-- SurfaceNode : "5. Semantik-UI"
    FrontendModule *-- RouteBinding : "6. URL-Sync"
    SurfaceNode o-- CustomEscapeHatch : "7. Escape Hatch"
```

### Säule 1: Contract & Out-Port Layer (`contracts`)
* Importiert 1..n OpenAPI-Dokumente. Jede `operationId` wird ein typisierter Out-Port.
* Konfiguriert standardmäßig `affordanceField: _actions` (abschaltbar oder per Delta umbenennbar für externe Drittsystem-OpenAPIs ohne HATEOAS-light).
* System-Ports (`navigation`, `notification`, `storage`, `session`) werden vom Frontend-Kernel bereitgestellt.

### Säule 2: UI-Datenmodell (`models` — `1:1` + Delta)
* **`$fromSchema`:** Übernimmt ein OpenAPI-Schema `1:1` (Typen, `required`, `enum`, Zahlen-/String-Grenzen, `format`, `readOnly`).
* **`$fromOperation`:** Übernimmt `1:1` Request-Body und Parameter einer `operationId`.
* **`ephemeral: true`:** Rein lokaler UI-Kontext (Filter, Selektion, aktive Tab-/Step-IDs).
* **`delta`-Operationen:** `include`, `exclude` (Whitelist-Schnitt), `extend` (lokale Zusatzfelder), `narrow` (strengere UI-Constraints), `semantics` (`money`, `lookup` auf eine andere `operationId`, `multiline`, `markdown`).

### Säule 3: Hierarchischer Zustandsautomat (`stateMachine`)
* **Standard-Automat (`Delta = 0`):** Ohne eigene Deklaration liefert der Kernel `browsing ↔ viewing ↔ creating / confirmingAction`.
* **Hierarchie:** Beliebige Unterzustände für Wizards (z. B. `creating.stepBasics → creating.stepReview`), bevor ein einzelner OpenAPI-Out-Port aufgerufen wird.
* **Impliziter Transport-Subautomat:** Jeder `invoke`-Aufruf verwaltet `idle → pending → success | error(rfc7807)` automatisch inkl. Ladezustand, Doppelklick-Sperre und Feld-Fehlermapping.
* **Impliziter HATEOAS-Guard:** Hat ein Übergang eine `affordance`-Referenz auf `ordersApi.rejectOrder`, koppelt der Kernel die Ausführbarkeit automatisch an `_actions`.

### Säule 4: JSONLogic Rule Engine (`rules`)
Alle Regeln sind reine **JSONLogic-Objektbäume** oder `$useRule`-Referenzen auf eine [`RuleLibrary`](./examples/governance-core.rules.yaml):
* **Keine String-Parser-Lücke:** Das Regelwerk hat exakt dieselbe YAML/JSON-Struktur wie der Rest des Metamodells.
* **Volle statische Prüfbarkeit:** Jeder Datenzugriff läuft über `var: "ModelName.fieldPath"`. Der Build-Validator prüft jeden `var`-Pfad gegen das aufgelöste Schema.
* **Kategorien:** `guards` (Transition-Freigabe), `fieldPolicies` (`visibleWhen`, `editableWhen`, `requiredWhen`, `validWhen`), `derivations` (berechnete Felder).

### Säule 5: Abstrakte Oberflächen-Topologie (`surfaces`)

| Kategorie | Abstrakter Archetyp | Semantische Bedeutung & `1:1`-Ableitung aus Modell/OpenAPI |
| :--- | :--- | :--- |
| **Raum / Fokus** | `Workspace` | Hauptarbeitsfläche mit benannten Regionen (`header`, `primary`, `detail`, `toolbar`). |
| **Fokus-Overlay** | `Dialog` / `Sheet` | An einen Zustand gekoppelter Fokus-Container für gezielte Transitionen (z. B. `confirmingReject`). |
| **Struktur** | `Section`, `Steps`, `Tabs`, `Split` | Logische Gruppierung zusammengehöriger Informationen oder Prozessschritte. |
| **Mengen** | `Collection` | Bindet an einen Search-Port: liefert automatisch Spalten/Karten, Sortierung, Paginierung, Filter-Bindung und Zeilen-Intents. |
| **Lesen** | `ReadView` | Schreibgeschützte Projektion eines Entity-Modells nach Feldgruppen. |
| **Eingabe** | `Form` | Bindet an ein `Command`- oder `Entity`-Modell: erzeugt abstrakte `Field`-Knoten (`Text`, `Number`, `Money`, `Temporal`, `Choice`, `Lookup`, `Boolean`, `CompositeList`) direkt aus dem Schema. |
| **Aktion** | `ActionBar` / `triggers` | Feuert ausschließlich einen benannten `intent` in den Zustandsautomaten (mit Rolle `primary`, `destructive`, `neutral`). |
| **Rückmeldung** | `FeedbackRegion` | Abstrakter Slot für Validierungszusammenfassungen, Konflikt-Auflösung (409) und Leerzustände. |

### Säule 6 & 7: URL-Routing (`routes`) & Escape Hatches (`customComponent`)
* **`routes`:** Synchronisiert URL-Pfade und Query-Parameter bidirektional `1:1 + Delta` mit Zuständen und `context`-Feldern (Deep-Linking, Reload, Browser-History).
* **`customComponent`:** Typsicherer Adapter-Hook für Spezial-Visualisierungen (Karten, Graphen, Canvas), die denselben Port-Vertrag (`value`, `onIntent`, `errors`, `disabled`) erfüllen.

---

## 4. Vollständiges Referenzbeispiel

Siehe [`examples/order-cockpit.frontend.yaml`](./examples/order-cockpit.frontend.yaml) (im Zusammenspiel mit [`examples/orders.openapi.yaml`](./examples/orders.openapi.yaml) und [`examples/governance-core.rules.yaml`](./examples/governance-core.rules.yaml)).
