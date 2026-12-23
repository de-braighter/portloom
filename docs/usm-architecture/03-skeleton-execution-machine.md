# 03 — USM Execution Machine — Minimaler Microkernel auf einem Skeleton

Dieses Dokument entwirft die **Ausführungsmaschine (USM Runtime Kernel)** für valide Anwendungsmodelle aus [`01-unified-metamodel-and-approach.md`](./01-unified-metamodel-and-approach.md).

Die Maschine folgt radikal dem **Microkernel- und Hexagonal-Prinzip**: Sie besitzt **keinerlei eigene technische Fähigkeiten** (kein HTTP, kein SQL, kein DOM, keine Systemuhr, keinen Zufallsgenerator, keinen YAML-Parser). Sie führt lediglich vier reine, deterministische Funktionen entlang eines unveränderlichen **Skeletons** aus und bezieht alle Fähigkeiten über **fünf minimale Capability-Ports** von austauschbaren Adaptern.

> [!IMPORTANT]
> **Ein einziger Maschinenbauplan für den gesamten Stack:** Weil alle Umgebungsfähigkeiten aus Adaptern stammen, führt **exakt dieselbe logische Maschine** im Backend Geschäftsaggregate, im Frontend UI-Statecharts/Surfaces und im Testmodus tausende deterministische In-Memory-Szenarien pro Sekunde aus.

---

## 1. Trennung von Build-Time und Run-Time: Was ist das „Skeleton“?

Damit die Laufzeitmaschine winzig bleibt, interpretiert sie zur Laufzeit **keine rohen YAML-Dateien**, löst keine OpenAPI-`$ref`-Ketten auf und sucht keine externen `RuleLibrary`-Dateien.

Ein vorgeschalteter **Linker / Validator** (siehe [`04-skeleton-linker-and-standard-adapters.md`](./04-skeleton-linker-and-standard-adapters.md)) kompiliert die validen USM-Artefakte beim Build in ein flaches, unveränderliches Datenobjekt – das **`ApplicationSkeleton`** – und übergibt es der Maschine:

```mermaid
flowchart LR
    YAML["Valide USM-Modelle (YAML + OpenAPI + RuleLibrary)"]
    COMP["Build/Boot-Linker (Validiert & Faltet)"]
    SKEL["Unveraenderliches ApplicationSkeleton (O(1) Lookup-Tabellen)"]
    MACH["Minimale USM-Maschine (Reiner 7-Takte-Zyklus)"]

    YAML --> COMP --> SKEL --> MACH
```

Der Begriff **Skeleton** hat dabei bewusst eine Doppelbedeutung:
1. **Daten-Skeleton (`ApplicationSkeleton`):** Alle `$fromSchema`-Vererbungen sind zu fertigen Feld-Whitelists gefaltet, alle `$useRule`-Aufrufe sind als fertige JSONLogic-AST-Bäume inline eingesetzt, `Delta = 0`-Defaults (z. B. 1-State-CRUD-Automat) sind explizit ausgeschrieben, und alle benötigten externen Capabilities stehen in einem **Port-Manifest**.
2. **Ablauf-Skeleton (Template-Pipeline):** Die Maschine arbeitet jeden Befehl und jede Abfrage in einer festen, unverrückbaren **7-Takte-Schablone** ab. Das Anwendungsmodell füllt nur die Daten-Slots dieser Schablone, ändert aber niemals den Kontrollfluss der Maschine.

---

## 2. Topologie der Maschine: 4 reine Kernfunktionen, 2 In-Ports, 5 Out-Ports

Im Inneren der Maschine existieren ausschließlich **vier kleine, seiteneffektfreie Funktionen** (zusammen typischerweise unter 400 Zeilen Code ohne externe Abhängigkeiten):

```mermaid
flowchart LR
    subgraph IN_ADAPT["Driving Adapters (Aussen Links)"]
        HTTP_IN["OpenAPI REST / gRPC In-Adapter"]
        UI_IN["UI-Surface-Renderer & Router"]
    end

    subgraph MACHINE["USM Skeleton Machine (Zero-I/O Core)"]
        direction TB
        P_CMD["Driving Port 1: DispatchPort"]
        P_QRY["Driving Port 2: QueryPort"]

        subgraph PURE["Die 4 minimalen Kernfunktionen"]
            F1["1. DeltaProjector (1:1 Whitelist + Delta)"]
            F2["2. JsonLogicEval (Reiner AST-Interpreter)"]
            F3["3. StateStepper (Transition + Diff-Berechnung)"]
            F4["4. AffordanceCalc (_actions & Surface-Status)"]
        end

        P_CMD --> PURE
        P_QRY --> PURE
    end

    subgraph OUT_PORTS["5 Driven Capability Ports"]
        CP1["1. StateStorePort"]
        CP2["2. UnitOfWorkPort"]
        CP3["3. EffectOutPort"]
        CP4["4. RuntimeContextPort"]
        CP5["5. ExtensionPort"]
    end

    subgraph OUT_ADAPT["Capability Adapters (Aussen Rechts)"]
        A1["SQL/JSONB oder Reactive UI-Store"]
        A2["DB-Transaction oder UI-Batch"]
        A3["Outbox / Fetch-Client / Toast"]
        A4["JWT-Principal + SystemClock + UUIDv7"]
        A5["Custom Beans / Custom Widgets"]
    end

    HTTP_IN --> P_CMD
    HTTP_IN --> P_QRY
    UI_IN --> P_CMD
    UI_IN --> P_QRY

    PURE --> CP1 --> A1
    PURE --> CP2 --> A2
    PURE --> CP3 --> A3
    PURE --> CP4 --> A4
    PURE --> CP5 --> A5
```

### Die 4 minimalen Funktionen im Kern
Mehr Logik darf der Maschinenkern **nicht** enthalten:
1. **`DeltaProjector.project(input, targetWhitelist, deltaSpec)`:** Filtert ein Datenobjekt strikt gegen die `targetWhitelist`, wendet `rename`/Pfad-Flattening, `defaults`, `constants` und `enumMap` an (oder delegiert bei gesetztem `customMapper` an `ExtensionPort`).
2. **`JsonLogicEval.eval(ast, scope)`:** Wertet einen JSONLogic-Knoten deterministisch über einem schreibgeschützten `scope` (`entity`, `command`, `context`, `principal`, `now`) aus (inkl. `len`, `count`, `sum`, `sumMap`).
3. **`StateStepper.step(transitionSpec, currentState, commandSlice, scope)`:** Prüft Quellzustand, führt `invariants` über `JsonLogicEval` aus, mergt `commandSlice`, berechnet `computed`-Felder, setzt `targetState` und erzeugt das exakte **Feld-Diff (`before ↔ after`)**.
4. **`AffordanceCalc.inspect(aggregateSpec, currentState, scope)`:** Prüft für alle vom aktuellen Zustand ausgehenden Transitionen deren `accessPolicy` und parameterfreie `guard`-Regel und gibt die Liste erlaubter `operationId`s (`_actions`) bzw. aktiver UI-Policies zurück.

---

## 3. Die minimalen Port-Verträge der Maschine

### 3.1 Boot-Handshake (Fail-Fast vor dem ersten Takt)
Beim Instanziieren prüft die Maschine als einzige Initialisierungslogik, ob für jede im `ApplicationSkeleton` verlangte Capability ein Adapter angesteckt wurde:

```typescript
interface CapabilityBundle {
  readonly store: StateStorePort;
  readonly uow: UnitOfWorkPort;
  readonly effects: EffectOutPort;
  readonly context: RuntimeContextPort;
  readonly extensions: ExtensionPort;
}
function bootMachine(skeleton: ApplicationSkeleton, caps: CapabilityBundle): MachineInPorts;
```

### 3.2 Die 2 Driving Ports (Inbound)

```typescript
interface DispatchPort {
  dispatch(envelope: {
    bindingId: string;                 // z. B. "ordersApi.rejectOrder" oder UI-Intent "CONFIRM_REJECT"
    targetId?: string;                 // Aggregat-ID (fehlt bei Create oder singulaerem UI-State)
    expectedVersion?: number;          // Optimistic Locking (_version)
    payload: Record<string, unknown>;  // Roher Eingabe-Payload des In-Adapters
  }): Promise<ExecutionResult>;
}

interface QueryPort {
  read(envelope: { bindingId: string; targetId: string }): Promise<QueryResult>;
  search(envelope: { bindingId: string; criteria: SearchCriteria }): Promise<SearchPageResult>;
}
```

### 3.3 Die 5 Driven Capability Ports (Outbound)

| Capability-Port | Minimale Methoden | Warum nicht im Kern? |
| :--- | :--- | :--- |
| **`1. StateStorePort`** | `load(model, id)`, `search(model, querySpec)`, `save(model, id, expectedVer, next, diff)` | Die Maschine weiß nicht, ob Zustand in PostgreSQL, DynamoDB, IndexedDB oder einer `HashMap` liegt. |
| **`2. UnitOfWorkPort`** | `executeAtomically<T>(work: () => Promise<T>): Promise<T>` | Kapselt JDBC-Transaktionen im Backend bzw. atomare State-Batches im Frontend. |
| **`3. EffectOutPort`** | `emit(portId, operation, payload, metadata): Promise<unknown>` | Bedient Transactional Outbox, HTTP-Calls an `ordersApi`, Router-URL-Updates oder Toast-Meldungen über denselben Mechanismus. |
| **`4. RuntimeContextPort`** | `now(): string`, `newId(strategy): string`, `principal(): PrincipalContext` | Macht Zeit, UUIDs und Auth-Rollen zu injizierten Fakten – dadurch wird die Maschine zu **100 % deterministisch testbar**. |
| **`5. ExtensionPort`** | `has(key): boolean`, `invokeFunction(key, args)`, `invokeMapper(key, val, dir)`, `invokeHandler(key, ctx)` | Einziger, streng kontrollierter Durchstich für Escape-Hatches. |

---

## 4. Das Ablauf-Skeleton: Der 7-Takte-Maschinenzyklus

```mermaid
sequenceDiagram
    participant IN as Driving Adapter
    participant M as USM Skeleton Machine
    participant UOW as UnitOfWorkPort
    participant CTX as RuntimeContextPort
    participant ST as StateStorePort
    participant EFF as EffectOutPort

    IN->>M: dispatch(bindingId, targetId, payload)
    M->>M: Takt 1: Descriptor O(1) aus Skeleton laden
    M->>CTX: Takt 2: Fakten holen (principal, now, ggf. newId)
    M->>UOW: executeAtomically(...)
    activate UOW
    UOW->>ST: Takt 3: load(model, targetId)
    ST-->>M: currentRecord + currentVersion (oder 404)
    M->>M: Takt 4: AccessPolicy & State-Guard pruefen (sonst 403 / 409)
    M->>M: Takt 5: Input via DeltaProjector filtern + Invariants pruefen (sonst 422)
    M->>M: Takt 6: StateStepper -> nextRecord + exactDiff + Affordances (_actions)
    M->>ST: Takt 7a: save(model, id, expectedVersion, nextRecord, exactDiff)
    M->>EFF: Takt 7b: emit(projectedEvent / outboundCall)
    deactivate UOW
    M-->>IN: Takt 7c: DeltaProjector(nextRecord + _actions) -> ExecutionResult
```

---

## 5. Dieselbe Maschine in 3 Umgebungen (Capability-Bestückung)

| Capability-Port | Bestückung A: Backend | Bestückung B: Frontend | Bestückung C: Headless-Verifikations-Runner |
| :--- | :--- | :--- | :--- |
| **Driving Adapter** | Generischer OpenAPI-HTTP/gRPC-Endpoint | Design-System-Renderer + URL-Router | Tabellengetriebener Test-Runner |
| **`StateStorePort`** | Generischer SQL-&-JSONB-Adapter (`camelToSnake`, `flatten`, `version`-Check) | Reaktiver Snapshot-Store im Speicher (optional `IndexedDB`) | Reine `Map<string, Record>` im RAM |
| **`UnitOfWorkPort`** | DB-Transaktionsklammer | Synchroner UI-Render-Batch | Sofort-Ausführung (`fn => fn()`) |
| **`EffectOutPort`** | Outbox-SQL-Writer + generischer OpenAPI/gRPC-Client | Generischer OpenAPI-`fetch`-Client + Router-History + Notification | Aufzeichnende Liste (`recordedEffects[]` für Assertions) |
| **`RuntimeContextPort`** | JWT-Principal + `SystemClock` + `UUIDv7` | User-Session + Browser-Clock | Fixierte Testuhr (`2026-01-01T12:00Z`) + Sequenz-IDs |
| **`ExtensionPort`** | DI-Container / Interface-Proxy-Lookup | Typisierte Map registrierter Custom-Widgets & Helper | Stubs oder echte Pure Functions |

---

## 6. Referenz-Code-Skelett der gesamten Maschine (~110 Zeilen)

```typescript
export interface StateStorePort {
  load(model: string, id: string): Promise<{ data: Obj; version: number } | null>;
  save(model: string, id: string, expectedVer: number | null, next: Obj, diff: Obj): Promise<number>;
}
export interface UnitOfWorkPort {
  executeAtomically<T>(work: () => Promise<T>): Promise<T>;
}
export interface EffectOutPort {
  emit(effectId: string, payload: Obj, meta: Obj): Promise<unknown>;
}
export interface RuntimeContextPort {
  now(): string;
  newId(strategy: "uuidv7" | "uuidv4" | "assigned"): string;
  principal(): { subject: string; roles: string[]; claims: Obj };
}
export interface ExtensionPort {
  has(name: string): boolean;
  callMapper(name: string, input: Obj): Obj;
  callHandler(name: string, ctx: Obj): Promise<Obj>;
}

export class SkeletonMachine {
  constructor(
    private readonly skeleton: ApplicationSkeleton,
    private readonly caps: {
      store: StateStorePort;
      uow: UnitOfWorkPort;
      effects: EffectOutPort;
      context: RuntimeContextPort;
      extensions: ExtensionPort;
    }
  ) {
    for (const ext of skeleton.requiredExtensions) {
      if (!caps.extensions.has(ext)) throw new Error(`Missing capability extension: ${ext}`);
    }
  }

  async dispatch(cmd: { bindingId: string; targetId?: string; expectedVersion?: number; payload: Obj }): Promise<Result> {
    const binding = this.skeleton.bindings[cmd.bindingId];
    if (!binding) return { ok: false, code: "NOT_FOUND", message: `Unknown binding ${cmd.bindingId}` };

    const principal = this.caps.context.principal();
    const now = this.caps.context.now();

    return this.caps.uow.executeAtomically(async () => {
      const isCreate = binding.kind === "create";
      const id = isCreate ? this.caps.context.newId(binding.idStrategy) : cmd.targetId!;
      const loaded = isCreate ? { data: { id }, version: 0 } : await this.caps.store.load(binding.model, id);
      if (!loaded) return { ok: false, code: "NOT_FOUND" };

      const currentState = isCreate ? null : String(loaded.data[binding.stateField]);
      const transition = isCreate ? binding.createTransition : binding.transitionsByState[currentState!];
      if (!transition) return { ok: false, code: "STATE_CONFLICT", state: currentState };

      const preScope = { entity: loaded.data, principal, now };
      if (transition.accessAst && !evalJsonLogic(transition.accessAst, preScope)) return { ok: false, code: "FORBIDDEN" };
      if (transition.guardAst && !evalJsonLogic(transition.guardAst, preScope)) return { ok: false, code: "STATE_CONFLICT" };

      const cleanCommand = projectDelta(cmd.payload, transition.commandWhitelist, transition.requestDelta, this.caps.extensions);
      const stepScope = { ...preScope, command: cleanCommand };

      const violations = transition.invariants
        .filter(inv => !evalJsonLogic(inv.assertAst, stepScope))
        .map(inv => ({ field: inv.field, errorKey: inv.errorKey }));
      if (violations.length > 0) return { ok: false, code: "INVARIANT_VIOLATION", violations };

      const patched = transition.customHandler
        ? await this.caps.extensions.callHandler(transition.customHandler, stepScope)
        : applyPatchAndComputed(loaded.data, cleanCommand, transition, stepScope);

      const nextData = { ...patched, [binding.stateField]: transition.targetState };
      const diff = computeFieldDiff(loaded.data, nextData);

      const newVersion = await this.caps.store.save(
        binding.model, id, isCreate ? null : (cmd.expectedVersion ?? loaded.version), nextData, diff
      );

      for (const eff of transition.effects) {
        const effPayload = projectDelta(
          eff.includeDiff ? { entity: nextData, diff } : nextData,
          eff.whitelist, eff.delta, this.caps.extensions
        );
        await this.caps.effects.emit(eff.portId, effPayload, { aggregateId: id, version: newVersion, principal: principal.subject });
      }

      const actions = computeAllowedActions(this.skeleton.aggregates[binding.model], nextData, { principal, now });
      const view = projectDelta(nextData, binding.responseWhitelist, binding.responseDelta, this.caps.extensions);
      return { ok: true, data: { ...view, _actions: actions, _version: newVersion } };
    });
  }
}
```
