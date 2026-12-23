# The Declarative Hexagon

> **Configurable Abstraction for Enterprise Software:**  
> Keep the strict mathematical boundary isolation of **Hexagonal Architecture (Ports & Adapters)** — while eliminating **100 % of imperative application, adapter, UI, infrastructure-glue, and test-script boilerplate**.

---

## 1. Why Software Engineering Needed a New Pattern

For two decades, enterprise software architecture has been trapped in a false dilemma between **clean boundaries with crushing ceremony** and **rapid assembly with architectural collapse**:

| Architectural Approach | What It Gets Right | Where It Breaks at Scale |
| :--- | :--- | :--- |
| **Classic Imperative Hexagon** *(Ports & Adapters / Clean Architecture)* | Strict domain isolation, swappable infrastructure, high testability, zero vendor lock-in. | **~70 % structural glue code:** DTOs, domain models, ORM entities, 1:1 mappers, controllers, repositories, Kafka consumers, UI clients, state stores, form validators, boot scripts, and brittle CSS-selector E2E suites. AI codegen only inflates this maintenance mountain faster. |
| **Classic Low-Code & Code Generators** | Fast initial prototypes, compact surface area for simple CRUD. | **Boundary collapse:** hidden runtime magic, unversionable blobs or unmaintainable generated code, weak static guarantees, vendor lock-in, and hitting a hard wall on multi-tenant Row-Level Security (RLS), multi-stage financial cascades, WORM compliance, or macro-enabled Excel roundtrips. |
| **The Declarative Hexagon** *(Portloom USM)* | **Both:** strict Ports & Adapters isolation, Git-native YAML contracts, formal compile-time proofs, and production-grade standard adapters — with **`0` lines of imperative glue**. | Programming shifts from writing repetitive plumbing to **declaring contracts, domain rules, statecharts, and explicit boundary deltas (`Δ`)** executed by a tiny, formally verified microkernel. |

**The core insight of the Declarative Hexagon is simple:**  
In a well-designed Hexagonal system, *ports are contracts*, *mappers are predominantly 1:1 projections with small deltas*, *domain lifecycles are statecharts*, *business policies are pure functions and decision tables*, and *adapters (HTTP, SQL/JSONB, Kafka, S3 WORM, OIDC, Office documents, Web DOM, MCP agents) follow universal mechanical invariants*.

Once those invariants are implemented **once** inside swappable **Standard Capability Adapters** and driven by a zero-I/O **Executable Skeleton Microkernel**, programming an enterprise system becomes **statically compiled configuration**.

---

## 2. Anatomy of a Declarative Hexagon

In a Declarative Hexagon, **OpenAPI 3.1** acts as the shared structural contract spine across synchronous APIs, asynchronous Kafka events, document payloads, and client views — while **explicit `1:1 + Δ` projectors** preserve strict Hexagonal decoupling at every boundary.

```mermaid
flowchart TB
  subgraph Spine["1. Unified Contract & Policy Spine (Statically Linked in 5 Passes)"]
    OA["OpenAPI 3.1 Contracts<br/>(REST · Kafka Webhooks · Document Schemas)"]
    RL["RuleLibrary (*.rules.yaml)<br/>('= ...' Formula DSL · DMN Tables · Mandatory Self-Tests)"]
    I18N["I18nCatalog (*.i18n.yaml)<br/>(Compile-Time Verified Multi-Locale Keys)"]
  end

  subgraph Kernel["2. Zero-I/O Executable Skeleton Microkernel (SkeletonMachine)"]
    direction LR
    DM["Model + DeltaProjector<br/>($fromSchema · 1:1 + Δ)"]
    SC["Harel / FSM Statechart<br/>(frozenFields · stateInvariants · always)"]
    RE["Pure Rule & Decision Engine<br/>(Derivations · Guards · Regulatory Trace)"]
    AC["Affordance Calculator<br/>(HATEOAS-light _actions · Field Policies)"]
    DM <--> SC <--> RE <--> AC
  end

  subgraph Driving["3. Standard Driving Adapters (Inbound Ports)"]
    HTTP["OpenAPI HTTP + SSE<br/>(ETag · RFC 9457 · Idempotency-Key · OIDC RS256)"]
    KAF_IN["OpenAPI Kafka Consumer<br/>(Compacted Master-Data Replicas · Dedup · DLT)"]
    XLS_IN["OpenXML Workbook Import<br/>(.xlsx / .xlsm Cell & Table Extraction)"]
    UI["Stone Design-System UI · React/Angular · /studio · MCP Agent<br/>(12 Semantic Slots · Zero Custom HTML/CSS)"]
  end

  subgraph Driven["4. Standard Driven Adapters (Outbound Capability Ports)"]
    DB["SQLite / PostgreSQL 17 JSONB<br/>(1:N Child Tables · Recursive CTEs · Temporal asOf · SQL RLS)"]
    OUTBOX["Transactional Outbox & Sagas<br/>(FOR UPDATE SKIP LOCKED · SLA Timers · Kafka Producer)"]
    VAULT["Claim-Check Document Vault<br/>(S3 Object Lock WORM · SHA-256 · AV Scan Lifecycle)"]
    DOC["@portloom/doc & OpenXML Export<br/>(PDF · DOCX · HTML · MD · Template-Preserving .xlsm)"]
  end

  HOST["HostManifest (*.host.yaml)  ->  'usm host'<br/>(Zero-Code Profile Wiring: Dev Workbench vs. Multi-Pod Production)"]
  VERIFY["VerificationSuite (*.e2e.usm.yaml)  ->  'usm verify'<br/>(Selector-Free Full-Stack HTTP, JWT, Document & MCP Proofs)"]

  Spine ==>|"SkeletonCompiler (5 Proofs)"| Kernel
  Driving ==>|"DeltaProjector (Δ_in)"| Kernel
  Kernel ==>|"DeltaProjector (Δ_out)"| Driven
  HOST -.->|"Assembles & Boots"| Driving
  HOST -.->|"Assembles & Boots"| Driven
  VERIFY -.->|"Proves End-to-End"| Driving
```

---

## 3. The Seven Laws of the Declarative Hexagon

### Law I — Execute, Never Generate
Code generators hide architectural debt inside thousands of generated files. A Declarative Hexagon uses an **invariant runtime microkernel** (`SkeletonMachine`, ~0 external I/O dependencies) that directly executes an immutable, pre-linked `ApplicationSkeleton`. No controllers, repositories, DTO classes, SQL mappers, or UI component files are ever generated.

### Law II — True Boundary Isolation via Zero-Delta Projection (`1:1 + Δ`)
Sharing a raw database entity directly with a REST endpoint violates Hexagonal isolation; writing three layers of manual 1:1 boilerplate mappers wastes human life.  
In a Declarative Hexagon, **every port boundary still owns a dedicated mapper** (`DeltaProjector`), but **1:1 structural identity is the default (`Δ = 0`)**. Manifests declare *only* the architectural delta:
- `include` / `exclude` (strip internal audit or secret fields at external boundaries)
- `extend` (enrich internal domain state beyond public contracts)
- `rename` / `flatten` (bridge legacy column or payload shapes)
- `semantics` (attach PII masking, currency precision, lookup bindings, or semantic UI widgets)

### Law III — Tri-Unity of Model, Statechart, and Rule Engine
Data fields, lifecycle states, and business rules are never scattered across disconnected services and frontend `if` statements:
- **State governs mutability:** `frozenFields` and WORM legal holds automatically lock fields and attachments upon entering `submitted` or `approved` states.
- **Rules govern state & derivations:** Topological `derivations`, `stateInvariants`, DMN `decide` branches, and eventless `always` completion transitions run deterministically inside one atomic 7-tick machine cycle.
- **Backend state projects client affordances:** The kernel computes HATEOAS-light `_actions` (and blocked reasons) from the exact same guards that protect transitions, making frontend/backend permission drift structurally impossible.

### Law IV — Human-Readable Formulas at Authoring Time, Pure AST at Runtime
Complex financial or regulatory logic should neither escape into opaque TypeScript hooks nor drown authors in verbose JSON syntax trees.  
Portloom USM compiles concise, side-effect-free **`= ...` functional formulas** directly into canonical JsonLogic ASTs at link time (and round-trips existing ASTs losslessly via `usm compact`):

```yaml
rules:
  cappedSubsidyAmount:
    params: [eligibleCost, baseRate, statutoryCeiling]
    expr: "= let raw = round2(max(0, eligibleCost) * baseRate) in min(raw, statutoryCeiling)"
    tests:
      - name: applies statutory ceiling when raw subsidy exceeds cap
        given: { eligibleCost: 500000, baseRate: 0.45, statutoryCeiling: 180000 }
        expect: 180000
      - name: clamps negative cost inputs safely to zero
        given: { eligibleCost: -250, baseRate: 0.45, statutoryCeiling: 180000 }
        expect: 0
```

### Law V — Compile-Time Proof Over Runtime Hope (The 5-Pass Linker)
In a Declarative Hexagon, YAML is **not** untyped configuration discovered at runtime crash sites. Before any server port opens, the 5-pass `SkeletonCompiler` (`usm check`) proves:
1. **Pass 1 — Structural & Typo Hygiene:** Rejects unknown properties across all manifest kinds with Levenshtein suggestions (`did you mean 'frozenFields'?`).
2. **Pass 2 — Contract & Delta Folding:** Resolves OpenAPI 3.1 `$fromSchema` / `$fromOperation` references and proves every delta field exists or is validly typed.
3. **Pass 3 — Static Type, Formula & Self-Test Proof:** Parses `= ...` formulas, type-checks property paths against folded schemas, verifies DMN decision-table completeness & disjointness, and **executes every embedded rule unit test at compile time**.
4. **Pass 4 — Lifecycle & Graph Proof:** Proves state reachability, dialog exit paths, branch exhaustiveness, and topological acyclicity of derived fields.
5. **Pass 5 — Boundary Tightness, i18n & Host Proof:** Proves outbound port completeness, verifies multi-locale `I18nCatalog` coverage (`0` missing translation keys across every language), validates `SeedManifest` SHA-256 checksums, and checks `HostManifest` adapter/env bindings.

### Law VI — First-Class Enterprise Reality (Master Data, RLS, WORM & Office Documents)
The pattern is engineered for regulated production workloads, not toy tutorials:
- **Distributed Master Data Without Microservice Join Pain:** Kafka-compacted `referenceModels` project external master data locally with monotonic version guards, cold-start high-watermark `/readyz` gates, recursive organizational hierarchies (`WITH RECURSIVE` `subtreeOf`), point-in-time `asOf` validity joins,snapshot freezing (`captureSnapshot`), and SQL-pushed Row-Level Security (`rules.rowPolicies`).
- **Claim-Check Vault & WORM Compliance:** Binary files bypass JSON state via typed `DocumentRef` tokens backed by local or AWS SigV4 **S3 Object Lock (`COMPLIANCE` / `GOVERNANCE`)**, SHA-256 integrity checks, and asynchronous `PENDING_SCAN -> CLEAN | QUARANTINED` malware lifecycles.
- **Declarative Publishing & Bidirectional Excel Roundtrips:** `@portloom/doc` renders single-source `*.doc.portloom.yaml` definitions to **PDF, DOCX, XLSX, HTML, and Markdown**, while OpenXML workbook bindings import and export **macro-enabled `.xlsm` / `.xlsx` templates** while preserving native Excel formulas, number formats, styles, and `vbaProject.bin` macros byte-for-byte.

### Law VII — Zero-Code Infrastructure Glue & Selector-Free Verification
Even the final two refuges of imperative glue — *server bootstrap scripts* and *Playwright/Cypress selector scripts* — become declarative:
- **`kind: HostManifest` (`usm host`):** Wires multi-profile runtimes (`dev` SQLite single-port workbench vs. `production` PostgreSQL 17 JSONB + S3 WORM + Redpanda/Kafka + fail-closed OIDC RS256 JWKS + 5-phase `SIGTERM` drain), including auto-DDL, bucket/topic provisioning, and idempotent seed bootstrapping.
- **`kind: VerificationSuite` (`usm verify`):** Executes black-box multi-persona journeys across HTTP, OIDC JWTs, binary/Excel roundtrips, and headless MCP AI-Agent tools without a single brittle CSS selector.

---

## 4. The Six Declarative Artifacts at a Glance

An entire enterprise system — backend, frontend, rules, translations, container host, seed data, and E2E test suite — consists exclusively of six statically linked artifact kinds:

| # | Artifact Kind | File Convention | Responsibility |
| :-: | :--- | :--- | :--- |
| **1** | **OpenAPI 3.1 Contract** | `*.openapi.yaml` | Single structural truth for REST operations, Kafka message schemas/webhooks, and document contracts. |
| **2** | **`RuleLibrary`** | `*.rules.yaml` | Reusable `= ...` functional formulas, DMN decision tables (`FIRST`/`UNIQUE`/`COLLECT`/`SUM`), and mandatory compile-time unit tests. |
| **3** | **`BackendModule`** | `*.backend.yaml` | Domain model (`$fromSchema` + `Δ`), `referenceModels`, derivations, Harel/FSM statechart, `frozenFields`, RLS `rowPolicies`, and inbound/outbound port bindings. |
| **4** | **`FrontendModule`** *(+ `I18nCatalog`)* | `*.frontend.yaml` `*.i18n.yaml` | Stone Design-System shell, KPI strips, tabbed workspaces, semantic form/table/document archetypes, UI statecharts, and verified multi-locale translations. |
| **5** | **`HostManifest`** *(+ `SeedManifest`)* | `*.host.yaml` `*.seed.usm.yaml` | Zero-code adapter & profile wiring (`workbench` vs. `production`), `${ENV:-default}` interpolation, auto-DDL/S3/Kafka provisioning, and idempotent seed records. |
| **6** | **`VerificationSuite`** | `*.e2e.usm.yaml` | Deterministic black-box E2E scenarios proving REST contracts, concurrency (`ETag`), RLS tenant isolation, document roundtrips, and MCP agent actions. |

### Minimal Zero-Code Execution Lifecycle

```bash
# 1. Statically prove all 5 compiler passes + embedded rule tests + i18n & host wiring
usm check manifests/*.rules.yaml manifests/*.backend.yaml manifests/*.frontend.yaml manifests/*.i18n.yaml manifests/*.host.yaml

# 2. Losslessly compact any verbose JsonLogic ASTs into readable '= ...' formulas
usm compact manifests/*.yaml test/*.e2e.usm.yaml --write

# 3. Run full-stack black-box E2E verification suites (0 lines of test code)
usm verify test/*.e2e.usm.yaml --host manifests/app.host.yaml

# 4. Boot the live application (local workbench or multi-pod production container)
usm host manifests/app.host.yaml --profile dev
usm host manifests/app.host.yaml --profile production
```

---

## 5. Measured Enterprise Benchmark (Real-World Case Study)

To validate whether the Declarative Hexagon holds up far beyond CRUD tutorials, we re-implemented a complex **National Regulatory & Multi-Organization Cost-Accounting Platform** end to end on `@portloom/usm-runtime` and `@portloom/doc`:

- **Domain Complexity:** 17 federated regional organizations + 1 national umbrella organization, strict multi-tenant Row-Level Security, 4-eyes submission/review/reopen workflows, **43 regulatory audit, reconciliation & 4-stage financial cap-cascade rules**, point-in-time Kafka master-data replication, **S3 Object Lock WORM** archival, **bidirectional macro-enabled OpenXML (`.xlsm`) workbook import/export**, automated **PDF & DOCX** official receipts, trilingual **German / French / Italian (`DE / FR / IT`)** Stone executive UI (`699` verified translation keys per locale), and **9 E2E verification suites** (`28` scenarios, `334` black-box steps).

| Metric | Classic Full-Stack Enterprise Baseline *(Java/TS + SPA + SQL/Kafka/S3 Glue + Playwright)* | Single-Language In-Memory Prototype *(Measured Reference Repo)* | **The Declarative Hexagon** *(Portloom USM + `@portloom/doc`, Measured)* |
| :--- | :---: | :---: | :---: |
| **Imperative Application, Adapter, UI, Host & Test Code (`.ts`/`.js`/`.java`/`.html`/`.css`)** | ~50,000 – 56,000 lines | 27,637 lines | **`0` lines (-100 %)** |
| **Declarative Contracts, Rules, UI, i18n (`DE/FR/IT`), Host & 334-Step E2E Suites (`.yaml`)** | ~5,000 – 6,000 lines *(OpenAPI / SQL / CI config)* | 4,059 lines *(partial config/assets)* | **`19,070` lines** *(100 % of system & tests)* |
| **Total Repository Footprint** | **~55,000 – 62,000 lines** | **31,696 lines** *(1 language, in-memory only)* | **`19,070` lines (~1/3 total lines / -67 %)** |
| **Source File Count** | ~650+ files | 400 files | **`23` YAML files (-95 %)** |
| **Production Capabilities Included** | Manual per-project engineering | Missing Postgres, Kafka, S3 WORM, OIDC, FR/IT i18n | **PostgreSQL 17 JSONB, Kafka, S3 WORM, OIDC RS256, `.xlsm` + PDF/DOCX, DE/FR/IT, Prometheus/Tracing** |
| **Frontend / Backend Guard & Schema Drift Bugs** | Constant maintenance hazard | Frequent manual sync fixes | **`0` (mathematically impossible via single spine)** |

### Where the `19,070` Declarative Lines Live

| Layer | Files | Lines | What Those Lines Express |
| :--- | :-: | --: | :--- |
| **Regulatory Business Rules & Compile-Time Unit Tests** (`*.rules.yaml`) | 1 | `5,009` | `3,517` lines for 43 `= ...` financial/audit rules + `1,492` lines of self-executing test vectors |
| **OpenAPI 3.1 Contracts & `BackendModule`** (`*.openapi.yaml`, `*.backend.yaml`) | 3 | `3,893` | REST, Kafka events, RLS policies, statechart, derivations, `.xlsm` & PDF/DOCX templates |
| **Stone Design-System `FrontendModule`** (`*.frontend.yaml`) | 1 | `2,521` | Full executive cockpit, 17-org progress bar, nested cost-accounting tabs, HATEOAS actions |
| **Trilingual `I18nCatalog` + Official Document Templates** (`*.i18n.yaml`, `*.doc.portloom.yaml`) | 3 | `3,620` | `2,800` lines (`699 × 3` verified `DE/FR/IT` keys) + `820` lines of PDF/DOCX layout definitions |
| **Zero-Code `HostManifest` & `SeedManifest` Fixtures** (`*.host.yaml`, `*.seed.usm.yaml`) | 6 | `395` | Complete `dev` workbench + `production` Postgres/S3-WORM/Kafka/OIDC container wiring & seeds |
| **9 Full-Stack Black-Box `VerificationSuite` Files** (`test/*.e2e.usm.yaml`) | 9 | `3,632` | 28 end-to-end multi-actor regulatory & Excel/PDF roundtrip journeys (334 verified steps) |
| **Imperative Glue Code** | **0** | **`0`** | **None.** |

---

## 6. Architectural Positioning: When to Use It

| Workload Profile | Fit | Recommended Pattern |
| :--- | :-: | :--- |
| **Workflow-rich enterprise platforms, case management, regulatory/financial reporting, ERP/B2B portals, multi-tenant SaaS, approval & audit systems** | **Ideal** | **100 % Declarative Hexagon** (`RuleLibrary` + `BackendModule` + `FrontendModule` + `HostManifest` + `VerificationSuite`). |
| **Domain platforms needing one specialized external protocol or bespoke algorithm** *(e.g., hardware telemetry decoder, custom solver, legacy SOAP bridge)* | **Strong** | **95 % Declarative Hexagon + 1 Custom Capability Adapter** plugged cleanly into `ExtensionPort` or `ExternalServicePort` without touching the kernel. |
| **Low-level infrastructure engines** *(compilers, 3D game engines, video codecs, database storage kernels)* | **Not Intended** | Build in systems languages (Rust/C++/Go); optionally expose their control plane as a Declarative Hexagon. |

---

## 7. Deep-Dive Architecture Specifications

For the complete formal metamodel, microkernel state-transition equations, 5-pass compiler algorithms, and adapter contracts, explore:

- [`usm/README.md`](../usm/README.md) — `@portloom/usm-runtime` CLI (`usm check`, `compact`, `verify`, `host`, `serve`, `diff`, `diagram`), kernel packages, and standard adapters
- [`doc/README.md`](../doc/README.md) — `@portloom/doc` single-source PDF, Word (`DOCX`), and Excel (`XLSX`) document engine
- [`docs/usm-architecture/01-unified-metamodel-and-approach.md`](./usm-architecture/01-unified-metamodel-and-approach.md) — Unified System Metamodel (USM v1.0) & Zero-Delta philosophy
- [`docs/usm-architecture/02-ui-metamodel-deep-dive.md`](./usm-architecture/02-ui-metamodel-deep-dive.md) — Pixel- & framework-free UI metamodel and statecharts
- [`docs/usm-architecture/03-skeleton-execution-machine.md`](./usm-architecture/03-skeleton-execution-machine.md) — Zero-I/O `SkeletonMachine` microkernel & 7-tick execution cycle
- [`docs/usm-architecture/04-skeleton-linker-and-standard-adapters.md`](./usm-architecture/04-skeleton-linker-and-standard-adapters.md) — 5-pass `SkeletonCompiler` proofs & standard capability adapters
- [`docs/usm-architecture/06-enterprise-launch-capabilities.md`](./usm-architecture/06-enterprise-launch-capabilities.md) — Kafka `referenceModels`, recursive hierarchies, temporal `asOf`, SQL RLS, and S3 Object Lock WORM documents
