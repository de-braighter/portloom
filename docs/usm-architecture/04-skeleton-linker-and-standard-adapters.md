# 04 — USM Skeleton-Linker & Standard-Capability-Adapter

Dieses Dokument vervollständigt die Architektur aus [`01-unified-metamodel-and-approach.md`](./01-unified-metamodel-and-approach.md) und [`03-skeleton-execution-machine.md`](./03-skeleton-execution-machine.md) um die beiden äußeren Säulen:
1. **Der Skeleton-Compiler / Linker:** Wie aus `YAML + OpenAPI + RuleLibrary` beim Build das flache, formal bewiesene `ApplicationSkeleton` entsteht.
2. **Die Standard-Capability-Adapter:** Wie generische Adapter an den Ports der minimalen Maschine SQL/JSONB, Transactional Outbox, OpenAPI-HTTP, URL-Routing und Design-System-Rendering ohne anwendungsspezifischen Code bereitstellen.

---

## Teil 1: Der Skeleton-Compiler & das `ApplicationSkeleton` (IR)

### 1.1 Die 5 deterministischen Compiler-Pässe
Der Linker läuft zur **Build-Zeit** und erzeugt eine einzige, signierbare Artefaktdatei (`<module>.skeleton.json`). Zur Laufzeit lädt die `SkeletonMachine` nur noch dieses fertige Artefakt.

```mermaid
flowchart TD
    IN["Quellen: Module-YAML + OpenAPI-Dateien + RuleLibraries"]
    P1["Pass 1: Meta-Schema-Check & RuleLibrary-Selbsttest"]
    P2["Pass 2: OpenAPI-Ref-Aufloesung & Schema-Delta-Faltung"]
    P3["Pass 3: Rule-Inlining ($useRule -> AST) & Statischer Typbeweis"]
    P4["Pass 4: Statechart-Flattening & Delta=0-Synthese"]
    P5["Pass 5: Storage-/Route-Planung & Capability-Manifest"]
    OUT["Unveraenderliches ApplicationSkeleton (.skeleton.json)"]

    IN --> P1 --> P2 --> P3 --> P4 --> P5 --> OUT
```

| Pass | Was wird gefaltet (wegkompiliert)? | Was wird statisch bewiesen? |
| :--- | :--- | :--- |
| **1. Parse & Self-Test** | YAML → normierter AST; Ausführung sämtlicher `RuleLibrary.tests` in einer isolierten Sandbox. | Syntaktische Gültigkeit gegen [`usm-v1.schema.json`](./usm-v1.schema.json); 100 % grüne Testvektoren aller Bibliotheksregeln. |
| **2. Schema Folding** | Alle `$ref`, `$fromSchema` und `$fromOperation` werden mit ihren `SchemaDelta`-Blöcken zu flachen `FieldDescriptorMap`-Tabellen verschmolzen. | **Constraint-Monotonie** (kein `narrow` schwächt ein OpenAPI-Constraint ab); Vollständigkeit aller `rename`-Pfade. |
| **3. Rule Inlining** | Jeder `$useRule`-Aufruf wird durch den `logic`-Baum der Bibliothek ersetzt, wobei Parameter durch die gebundenen `with`-Ausdrücke substituiert werden. | Jeder `{ var: "..." }`-Pfad existiert im Zielmodell; Operatoren sind typkompatibel; `derivations`/`computed` bilden einen zyklenfreien DAG. |
| **4. State Flattening** | Fehlende `stateMachine`-Blöcke (`Delta = 0`) werden zum Standard-Automaten expandiert; hierarchische UI-Zustände (`creating.stepBasics`) und relative Ziele (`^.^.browsing`) werden in flache Zustands-IDs mit vererbten Übergängen aufgelöst. | Jeder Zustand ist vom Startzustand erreichbar; jeder UI-`ActionTrigger` wird behandelt; jeder Overlay-Zustand (`Dialog`) besitzt einen Ausstiegspfad. |
| **5. Plan & Manifest** | Vorberechnung der SQL-Spaltenpläne (`StorageTablePlan`), HTTP-Routen-Tries (`OpenApiOperationPlan`) und des `CapabilityManifest`s. | Alle OpenAPI-`operationId`s sind gebunden; alle `required`-Felder ausgehender Ports sind abgedeckt; keine internen Felder leaken. |

---

### 1.2 Datenstruktur des `ApplicationSkeleton`
Nach Pass 5 existieren **keine Vererbungen, keine relativen Pfade und keine externen Datei-Referenzen** mehr – nur noch `O(1)`-Nachschlagetabellen für die Maschine und ihre Adapter:

```typescript
export interface ApplicationSkeleton {
  readonly skeletonVersion: "1.0";
  readonly kind: "BackendModule" | "FrontendModule";
  readonly moduleId: string;
  readonly sourceHash: string; // SHA-256 ueber alle Eingabe-YAMLs & OpenAPIs

  readonly requiredCapabilities: {
    readonly stores: string[];
    readonly effectPorts: string[];
    readonly extensions: string[];
  };

  readonly models: Record<string, CompiledModelPlan>;
  readonly machines: Record<string, CompiledMachinePlan>;
  readonly bindings: Record<string, CompiledBindingPlan>;

  readonly adapterPlans: {
    readonly httpRoutes?: CompiledHttpRoutePlan[];
    readonly persistence?: Record<string, StorageTablePlan>;
    readonly openapiCalls?: Record<string, HttpCallPlan>;
    readonly urlRoutes?: CompiledUrlRoutePlan[];
    readonly surfaces?: CompiledSurfaceTree;
  };
}

export interface CompiledDeltaPlan {
  readonly targetWhitelist: string[];
  readonly renames: Record<string, string>;
  readonly defaults: Record<string, unknown>;
  readonly constants: Record<string, unknown>;
  readonly enumMaps: Record<string, Record<string, string>>;
  readonly customMapper?: string;
}
```

### Beispiel: Wie `$useRule` nach Pass 3 im Skeleton ankommt
Aus [`examples/order.backend.yaml`](./examples/order.backend.yaml) (`$useRule: gov.highValueJustification`) erzeugt Pass 3 direkt den fertig eingesetzten, parameterfreien JSONLogic-Baum:

```json
{
  "field": "reason",
  "errorKey": "governance.justification.tooShortForHighValue",
  "assertAst": {
    "or": [
      { "<": [{ "var": "entity.totalAmount" }, 1000] },
      { ">=": [{ "len": [{ "var": "command.reason" }] }, 20] }
    ]
  }
}
```

---

## Teil 2: Die Standard-Capability-Adapter im Backend

Alle Backend-Adapter lesen ihre gesamte Konfiguration aus `skeleton.adapterPlans` – es gibt **keine Entitäts-, Repository-, Controller- oder Mapper-Klassen pro Fachobjekt**.

```mermaid
flowchart LR
    REQ["HTTP Request (OpenAPI)"] --> REST["1. GenericOpenApiRestAdapter"]
    REST -->|"dispatch / query"| MACH["SkeletonMachine"]
    MACH -->|"UnitOfWorkPort"| TX["2. DbTxUnitOfWorkAdapter"]
    MACH -->|"StateStorePort"| SQL["3. GenericSqlJsonbStoreAdapter"]
    MACH -->|"EffectOutPort"| OBX["4. TransactionalOutboxAdapter"]
    MACH -->|"RuntimeContextPort"| SEC["5. JwtClockUuidAdapter"]
    MACH -->|"ExtensionPort"| EXT["6. ExtensionBeanLookupAdapter"]

    SQL --> PG[("PostgreSQL (Tabellen + JSONB)")]
    OBX --> PG
    RELAY["Outbox-Relay-Worker"] --> PG
    RELAY --> KAFKA["Kafka / Messaging"]
```

### 2.1 Driving Adapter: `GenericOpenApiRestAdapter`
1. **Route-Match:** Sucht Methode + Pfad im vorberechneten `httpRoutes`-Trie des Skeletons (z. B. `POST /api/orders/{id}/transitions/reject` → `bindingId: "ordersApi.rejectOrder"`, `targetId: path.id`).
2. **Versionsextraktion:** Liest `expectedVersion` wahlweise aus dem `If-Match`-Header oder `_version` im Payload.
3. **Aufruf & Fehler-Übersetzung:** Ruft `machine.dispatch(...)` auf und übersetzt das normierte `Result` deterministisch:
   * `ok: true` → HTTP `200`/`201`, setzt `ETag: "<_version>"` und JSON-Body inkl. `_actions`.
   * `INVARIANT_VIOLATION` → HTTP `422 Unprocessable Content` als **RFC 7807 `application/problem+json`** mit `errors: [{ field, code }]`.
   * `VERSION_CONFLICT` / `STATE_CONFLICT` → HTTP `409 Conflict` (RFC 7807).
   * `FORBIDDEN` → HTTP `403`, `NOT_FOUND` → HTTP `404`.

### 2.2 Capability 1 (`StateStorePort`): `GenericSqlJsonbStoreAdapter`
Ersetzt ORM-Schichten komplett durch direktes, schema-geführtes SQL anhand des `StorageTablePlan`s:
* **Boot-Verifikation:** Liest beim Start einmal `information_schema.columns` für jede konfigurierte Tabelle und beweist, dass jede Spalte aus `StorageTablePlan` mit passendem SQL-Typ existiert.
* **Diff-basiertes Partial-Update + Optimistic Lock:** Da die `SkeletonMachine` bei `save(...)` das exakte `diff`-Objekt mitliefert, aktualisiert der Adapter bei einem Zustandsübergang **nur die tatsächlich veränderten Spalten**:
  ```sql
  UPDATE orders
     SET status = :status,
         rejection_reason = :rejection_reason,
         rejected_by = :rejected_by,
         updated_at = :now,
         version = version + 1
   WHERE id = :id
     AND version = :expectedVersion;
  ```
  Liefert die Datenbank `0 updated rows`, meldet der Adapter `VERSION_CONFLICT` zurück.
* **3 Verschachtelungs-Modi ohne ORM:** Flache Unterobjekte (`flatten`) landen in normalen Spalten, komplexe Aggregat-Listen (`jsonbColumns: ["items"]`) als `::jsonb`, und echte `childTables` werden über ihr Teil-Diff in derselben Transaktion synchronisiert.
* **Generische Suche:** Übersetzt `SearchCriteria` (Filter-Operatoren `eq`, `in`, `like`, `gte`, `lte`, Sortierfeld, Limit/Offset) anhand der `Domänenfeld → SQL-Spalte`-Tabelle direkt in parametrisiertes SQL plus `COUNT(*)`.

### 2.3 Capability 3 (`EffectOutPort`): `TransactionalOutboxAdapter` & `GenericOpenApiClientAdapter`
* **Outbox:** Jeder `emit("outbox.<EventName>", payload, meta)`-Aufruf führt ein `INSERT INTO usm_outbox (id, topic, aggregate_id, payload, created_at)` innerhalb der laufenden DB-Transaktion aus. Ein separater **Relay-Worker** (`SELECT ... FOR UPDATE SKIP LOCKED`) publiziert die Einträge zuverlässig nach Kafka/SQS.
* **Synchrone Fremd-APIs:** Verweist `effectId` auf eine externe OpenAPI-Operation (`externalPorts`), führt derselbe generische `HttpCallPlan`-Client den typgeprüften HTTP-Aufruf aus.

---

## Teil 3: Die Standard-Capability-Adapter im Frontend

Im Client umgeben fünf schlanke Adapter exakt dieselbe `SkeletonMachine`:

```mermaid
flowchart LR
    USER["Benutzer / Client"] --> SURF["1. AbstractSurfaceRenderer"]
    USER <--> ROUTER["2. UrlRouterSyncAdapter"]

    SURF -->|"dispatch(intent)"| MACH["SkeletonMachine"]
    ROUTER <-->|"dispatch / State-Observer"| MACH

    MACH -->|"StateStorePort"| STORE["3. ReactiveSnapshotStore (+ IndexedDB)"]
    MACH -->|"EffectOutPort"| FETCH["4. GenericOpenApiFetchAdapter"]
    MACH -->|"ExtensionPort"| REG["5. CustomWidgetAndFnRegistry"]

    STORE -->|"Snapshot-Update"| SURF
    FETCH <-->|"HTTP + RFC 7807 + _actions"| API["Backend OpenAPI"]
```

### 3.1 Capability 1 (`StateStorePort`): `ReactiveSnapshotStore`
* Hält alle aktuellen `UIModel`-Instanzen, den aktuellen Statechart-Zustand sowie den Transport-Status laufender Requests (`pendingOperations`, `fieldErrors`) in einem unveränderlichen Speicher-Snapshot.
* Bietet eine einzige Observer-Schnittstelle (`subscribe` + `getSnapshot`), an die sich Web-Frameworks, Native-Desktop-Clients oder Terminal-UIs direkt binden lassen.
* **Optionaler Draft-Spiegel:** Modelle mit `persistDraft: true` spiegelt der Store automatisch lokal (z. B. `IndexedDB`) – ein Reload mitten im Wizard stellt den Entwurf verlustfrei wieder her.

### 3.2 Capability 3 (`EffectOutPort`): `GenericOpenApiFetchAdapter`
1. Markiert die Operation im Store als `pending` (UI sperrt den Submit-Trigger automatisch).
2. Setzt Pfadparameter, Query-Parameter, JSON-Body und `If-Match: "<_version>"` anhand des `HttpCallPlan`s ein.
3. **Bei HTTP 2xx:** Schreibt das Antwort-JSON (inkl. aktualisierter `_actions` und `_version`) in das Ziel-`UIModel` (`outputTo`) und feuert den Folgezustand aus `onSuccess` in die Maschine.
4. **Bei HTTP 400/422/409 (RFC 7807):** Mappt `problem.errors[].field` über das inverse `portDelta` zurück auf die Felder des `UIModel`s und setzt den Fehlerstatus für die `FeedbackRegion`.

### 3.3 Driving/Driven Adapter: `UrlRouterSyncAdapter`
Verbindet Pfad-/Router-Zustand bidirektional mit der `SkeletonMachine` anhand von `skeleton.adapterPlans.urlRoutes`.

### 3.4 Driving Adapter: `AbstractSurfaceRenderer` & die 12 Design-System-Slots
1. **Der generische `SurfaceProjector`:** Nimmt `skeleton.adapterPlans.surfaces` + den aktuellen `StoreSnapshot` und berechnet daraus einen fertig ausgewerteten Render-Baum (Sichtbarkeit, `fieldPolicies`, HATEOAS-`_actions`, `i18n`-Labels).
2. **Die schmale `DesignSystemRegistry` (nur 12 Komponenten-Slots):**

| Slot-Kategorie | Zu implementierende Slots im Design-System-Adapter | Übergabe-Props vom `SurfaceProjector` |
| :--- | :--- | :--- |
| **Layout & Fokus (5)** | `Workspace`, `Dialog`, `Sheet`, `Section`, `Steps` / `Tabs` | Benannte Kinder-Slots (`header`, `primary`, `detail`), Fokus-/Close-Intent |
| **Daten-Sichten (2)** | `Collection`, `ReadView` | Spaltendefinitionen, Zeilen, Sort-/Page-/Filter-Callbacks, Zeilen-Actions |
| **Formular & Felder (3)** | `Form`, `Field[kind]` (`text`, `number`, `money`, `date`, `choice`, `lookup`, `boolean`), `CompositeList` | `value`, `label`, `required`, `disabled`, `errors[]`, `onChange(val)` |
| **Aktion & Status (2)** | `ActionBar` / `ActionTrigger`, `FeedbackRegion` | `label`, `role` (`primary`/`destructive`/`neutral`), `disabled`, `busy`, `onPress()` |
