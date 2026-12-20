> Auto-generated from the four canonical contracts and resource-profile authoring schema in `schemas/v1/` before every build.

## Schema Catalog

| Specification | Schema File | `$defs` | Required Root Keys | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| Backend Extension (`x-portloom` v1.0) | [`x-portloom.schema.json`](/schemas/v1/x-portloom.schema.json) | 17 | `version`, `slices` | OpenAPI 3.1 extension defining Projections, AdapterBindings, Flows, and Triggers. |
| Consumer & UI Manifest (`ui.portloom.yaml` v1.0) | [`ui-portloom.schema.json`](/schemas/v1/ui-portloom.schema.json) | 16 | `version`, `contract` | Framework-neutral UI metamodel defining FieldHints, Pages, 4 Block kinds, Reactions, and Workspaces. |
| API E2E Witness Manifest (`e2e.portloom.yaml` v1.0) | [`e2e-portloom.schema.json`](/schemas/v1/e2e-portloom.schema.json) | 16 | `version`, `contract` | Black-box API verification manifest defining Actors, Fixtures, Witnesses, and Scenarios. |
| UI & Full-Stack E2E Manifest (`ui-e2e.portloom.yaml` v1.0) | [`ui-e2e-portloom.schema.json`](/schemas/v1/ui-e2e-portloom.schema.json) | 18 | `version`, `uiContract` | Browser verification manifest defining UI Actors, Fixtures, Operation/Hook Witnesses, and Journeys. |
| Resource Profile (authoring macro v1.0) | [`resource-profile.schema.json`](/schemas/v1/resource-profile.schema.json) | 7 | `version`, `title`, `resources` | Compact authoring profile compiled into the existing OpenAPI backend and UI contracts. |

---

## Backend Extension (`x-portloom` v1.0)

**Canonical URL:** [`https://portloom.de-braighter.cloud/schemas/v1/x-portloom.schema.json`](https://portloom.de-braighter.cloud/schemas/v1/x-portloom.schema.json)  
**Draft:** `JSON Schema Draft 2020-12` · **Required root keys:** `version`, `slices` · **Definitions:** 17 `$defs`

> Language-neutral, driver-neutral 4-primitive hexagonal metamodel (Models/Projections, Bindings, Flows, Triggers) plus deterministic CRUD desugaring presets for OpenAPI 3.1.

### Root Properties

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `version` | const `"1.0"` | **yes** | — | — |
| `context` | map<string, object (`schema`, `source`, `providerHook`, `required`)> | no | — | — |
| `types` | map<string, `PortableJsonSchema`> | no | — | — |
| `templates` | map<string, `FlowDefinition`> | no | — | — |
| `upstreams` | map<string, object (`spec`, `authProfile`, `resilience`)> | no | — | — |
| `channels` | map<string, object (`kind`, `envelope`, `guaranteed`)> | no | — | — |
| `slices` | map<string, `SliceDefinition`> | **yes** | minProps: 1 | — |
| `triggers` | `TriggersDefinition` | no | — | — |

#### `context.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `schema` | `PortableJsonSchema` | **yes** | — | — |
| `source` | enum (`auth-principal`, `tenant-claim`, `request-metadata`, `custom-hook`) | **yes** | — | — |
| `providerHook` | `HookId` | no | — | — |
| `required` | boolean | no | default: `true` | — |

#### `types.<key>` (`PortableJsonSchema`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `$ref` | string | no | — | — |
| `type` | enum (`string`, `number`, `integer`, `boolean`, `array`, `object`) \| array<enum (`string`, `number`, `integer`, `boolean`, `array`, `object`, `null`)> | no | — | — |
| `format` | string | no | — | — |
| `description` | string | no | — | — |
| `enum` | array<string> | no | minItems: 1 | — |
| `default` | any | no | — | — |
| `minimum` | number | no | — | — |
| `maximum` | number | no | — | — |
| `minLength` | integer | no | min: 0 | — |
| `maxLength` | integer | no | min: 0 | — |
| `pattern` | string | no | — | — |
| `items` | `PortableJsonSchema` | no | — | — |
| `uniqueItems` | boolean | no | — | — |
| `required` | array<`Identifier`> | no | — | — |
| `additionalProperties` | boolean \| `PortableJsonSchema` | no | — | — |
| `properties` | map<string, `PortableJsonSchema`> | no | — | — |

#### `templates.<key>` (`FlowDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `Projection` | no | — | — |
| `when` | object | no | strict | — |
| `load` | map<string, object (`call`, `inputFrom`, `required`)> | no | — | Concurrent query/upstream calls populating typed context slots prior to 'decide'/'mutator'. |
| `decide` | `HookId` | no | — | Pure decision hook returning a discrete Outcome enum/union exhaustively matched by 'on'. |
| `on` | map<string, `FlowOutcome`> | no | minProps: 1 | — |
| `outcome` | `FlowOutcome` | no | — | Direct outcome when no multi-branch 'decide' hook is used. |
| `outOverrideHook` | `HookId` | no | — | — |

> **Mutually exclusive:** `on`, `outcome`

> **Conditional:** when `decide`, requires `on`

#### `upstreams.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `spec` | string | no | — | — |
| `authProfile` | string | no | pattern: `^[a-z][a-z0-9-]*$` | — |
| `resilience` | `ResiliencePolicy` | no | — | — |

#### `channels.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `kind` | enum (`event-stream`, `command-queue`) | **yes** | — | — |
| `envelope` | enum (`cloudevents-1.0`, `raw`) | no | default: `"cloudevents-1.0"` | — |
| `guaranteed` | enum (`outbox`, `direct`) | no | default: `"outbox"` | — |

#### `slices.<key>` (`SliceDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `key` | `Identifier` | no | default: `"id"` | — |
| `templates` | array<string> | no | — | Syntactic sugar presets ('crud.create', 'crud.read', 'crud.update', 'crud.delete', 'crud.search', 'crud.upsert', 'crud.all') desugaring into standard 'flows'. |
| `model` | `Projection` | **yes** | — | — |
| `binding` | `AdapterBinding` | no | — | — |
| `state` | object | no | strict · req: `field`, `initial` | Optional lifecycle state metadata turning 'flows' with 'when.stateIn' / 'toState' into a verified finite state machine. |
| `flows` | map<string, `FlowDefinition`> | no | — | — |

### Type Definitions (`$defs`)

| Definition | Base Type | Summary |
| :--- | :--- | :--- |
| `HookId` | string | Language-neutral kebab-case hook identifier (guard, decider, mutator, converter, upcaster, predicate, or error-mapper). |
| `Identifier` | string | pattern: `^[a-zA-Z][a-zA-Z0-9_]*$` |
| `FlowRef` | string | Canonical '<slice>.<flow>' identifier (e.g. 'order.createDraft', 'order.read', 'order.evaluate'). |
| `FieldPath` | string | pattern: `^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$` |
| `IsoDuration` | string | Portable ISO-8601 day-time duration ('PnDTnHnMn.nS'); calendar units (Y, M months, W) are excluded so durations parse deterministically across all runtimes. |
| `PortableJsonSchema` | object | Language-neutral JSON Schema (Draft 2020-12 subset) using standard 'type', semantic 'format' (uuid, decimal, date-time, duration, int64), 'enum', 'items', 'properties', and '$ref'. |
| `Projection` | object | Primitive 1: Universal expression-free structural projection & mapping between any two schemas (Wire <-> Domain, Upstream ACL -> Domain, Domain -> Document/Event). |
| `ResiliencePolicy` | object | strict |
| `AdapterBinding` | variant(relational) \| variant(document) \| variant(http) | Primitive 2: Unified Outbound/Storage Port Binding ('relational', 'document', or 'http' covering both entity resources and arbitrary RPC operations). |
| `EmitStep` | object | strict · req: `channel`, `eventType` |
| `FlowOutcome` | object | State/mutation/commit/emit consequence applied either directly or per discrete Decider outcome branch. |
| `FlowDefinition` | object | Primitive 3: Universal 5-step execution unit unifying stateless operations, CRUD overrides, and FSM transitions ('when' -> 'load' -> 'decide/outcome' -> 'commit' -> 'emit'). |
| `SliceDefinition` | object | strict · req: `model` |
| `TriggerTarget` | object | strict · req: `flow` |
| `TriggersDefinition` | object | Primitive 4 (Non-HTTP Inbound): Unified asynchronous message subscriptions and transactional state timers firing a 'flow'. |
| `OperationBindingExtension` | object | Primitive 4 (HTTP Inbound): Schema for 'paths.<path>.<method>.x-portloom' triggering a 'flow'. |
| `PropertyExtension` | object | Schema for 'components.schemas.<Schema>.properties.<prop>.x-portloom' configuring field projection or search filter operators. |

### `HookId`

Language-neutral kebab-case hook identifier (guard, decider, mutator, converter, upcaster, predicate, or error-mapper).

- **Type:** string
- **Constraints:** pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`

### `Identifier`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*$`

### `FlowRef`

Canonical '<slice>.<flow>' identifier (e.g. 'order.createDraft', 'order.read', 'order.evaluate').

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$`

### `FieldPath`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$`

### `IsoDuration`

Portable ISO-8601 day-time duration ('PnDTnHnMn.nS'); calendar units (Y, M months, W) are excluded so durations parse deterministically across all runtimes.

- **Type:** string
- **Constraints:** format: `duration` · pattern: `^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$`

### `PortableJsonSchema`

Language-neutral JSON Schema (Draft 2020-12 subset) using standard 'type', semantic 'format' (uuid, decimal, date-time, duration, int64), 'enum', 'items', 'properties', and '$ref'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `$ref` | string | no | — | — |
| `type` | enum (`string`, `number`, `integer`, `boolean`, `array`, `object`) \| array<enum (`string`, `number`, `integer`, `boolean`, `array`, `object`, `null`)> | no | — | — |
| `format` | string | no | — | — |
| `description` | string | no | — | — |
| `enum` | array<string> | no | minItems: 1 | — |
| `default` | any | no | — | — |
| `minimum` | number | no | — | — |
| `maximum` | number | no | — | — |
| `minLength` | integer | no | min: 0 | — |
| `maxLength` | integer | no | min: 0 | — |
| `pattern` | string | no | — | — |
| `items` | `PortableJsonSchema` | no | — | — |
| `uniqueItems` | boolean | no | — | — |
| `required` | array<`Identifier`> | no | — | — |
| `additionalProperties` | boolean \| `PortableJsonSchema` | no | — | — |
| `properties` | map<string, `PortableJsonSchema`> | no | — | — |

### `Projection`

Primitive 1: Universal expression-free structural projection & mapping between any two schemas (Wire <-> Domain, Upstream ACL -> Domain, Domain -> Document/Event).

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `fromSchema` | string | no | — | Source schema name under '#/components/schemas/<name>', '#/x-portloom/types/<name>', or '<upstream>:<schema>'. |
| `include` | array<`Identifier`> | no | — | — |
| `exclude` | array<`Identifier`> | no | — | — |
| `addFields` | map<string, `PortableJsonSchema`> | no | — | — |
| `traits` | array<`HookId`> | no | — | — |
| `map` | map<string, object (`from`, `fields`, `ignore`, `defaultValue`, …)> | no | — | — |

#### `Projection.addFields.<key>` (`PortableJsonSchema`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `$ref` | string | no | — | — |
| `type` | enum (`string`, `number`, `integer`, `boolean`, `array`, `object`) \| array<enum (`string`, `number`, `integer`, `boolean`, `array`, `object`, `null`)> | no | — | — |
| `format` | string | no | — | — |
| `description` | string | no | — | — |
| `enum` | array<string> | no | minItems: 1 | — |
| `default` | any | no | — | — |
| `minimum` | number | no | — | — |
| `maximum` | number | no | — | — |
| `minLength` | integer | no | min: 0 | — |
| `maxLength` | integer | no | min: 0 | — |
| `pattern` | string | no | — | — |
| `items` | `PortableJsonSchema` | no | — | — |
| `uniqueItems` | boolean | no | — | — |
| `required` | array<`Identifier`> | no | — | — |
| `additionalProperties` | boolean \| `PortableJsonSchema` | no | — | — |
| `properties` | map<string, `PortableJsonSchema`> | no | — | — |

#### `Projection.map.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `from` | `FieldPath` | no | — | — |
| `fields` | array<`FieldPath`> | no | minItems: 2 | — |
| `ignore` | boolean | no | — | — |
| `defaultValue` | any | no | — | — |
| `converterHook` | `HookId` | no | — | — |

### `ResiliencePolicy`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `timeout` | `IsoDuration` | no | default: `"PT2S"` | — |
| `retry` | object | no | strict | — |
| `circuitBreaker` | object | no | strict | — |

#### `ResiliencePolicy.retry`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `maxAttempts` | integer | no | default: `3` · min: 1 · max: 20 | — |
| `backoff` | enum (`fixed`, `exponential`, `exponential-jitter`) | no | default: `"exponential-jitter"` | — |
| `initialDelay` | `IsoDuration` | no | default: `"PT0.2S"` | — |

#### `ResiliencePolicy.circuitBreaker`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `failureRateThreshold` | number | no | default: `50` · min: 1 · max: 100 | — |
| `openDuration` | `IsoDuration` | no | default: `"PT15S"` | — |

### `AdapterBinding`

Primitive 2: Unified Outbound/Storage Port Binding ('relational', 'document', or 'http' covering both entity resources and arbitrary RPC operations).

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `relational` | object | no | strict · req: `table` | — |
| `document` | object | no | strict · req: `collection` | — |
| `http` | object | no | strict · req: `upstream`, `ops` | — |

#### `AdapterBinding.relational`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `table` | string | **yes** | pattern: `^[a-zA-Z_][a-zA-Z0-9_]*$` | — |
| `primaryKey` | `Identifier` | no | default: `"id"` | — |
| `optimisticLock` | boolean \| string | no | default: `"version"` | — |
| `columns` | map<string, object (`column`, `references`, `length`, `precision`, …)> | no | — | — |
| `children` | map<string, object (`table`, `foreignKey`, `orderBy`)> | no | — | — |
| `indexes` | array<object> | no | — | — |

#### `AdapterBinding.relational.columns.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `column` | string | no | — | — |
| `references` | string | no | pattern: `^[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*$` | — |
| `length` | integer | no | min: 1 | — |
| `precision` | integer | no | min: 1 | — |
| `scale` | integer | no | min: 0 | — |
| `nullable` | boolean | no | — | — |
| `unique` | boolean | no | — | — |
| `converterHook` | `HookId` | no | — | — |

#### `AdapterBinding.relational.children.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `table` | string | **yes** | — | — |
| `foreignKey` | string | **yes** | — | — |
| `orderBy` | `Identifier` | no | — | — |

#### `AdapterBinding.relational.indexes[]`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `fields` | array<`FieldPath`> | **yes** | minItems: 1 | — |
| `unique` | boolean | no | default: `false` | — |

#### `AdapterBinding.document`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `collection` | string | **yes** | — | — |
| `documentId` | `Identifier` | no | default: `"id"` | — |
| `partitionKey` | `FieldPath` | no | — | — |
| `optimisticLock` | boolean | no | default: `true` | — |
| `schemaVersion` | integer | no | default: `1` · min: 1 | — |
| `upcasters` | object (/^[1-9][0-9]*$/ → `HookId`) | no | strict | — |
| `ttlField` | `FieldPath` | no | — | — |
| `indexes` | array<object> | no | — | — |
| `projection` | `Projection` | no | — | — |

#### `AdapterBinding.document.indexes[]`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `fields` | array<`FieldPath`> | **yes** | minItems: 1 | — |
| `unique` | boolean | no | default: `false` | — |

#### `AdapterBinding.http`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `upstream` | `Identifier` | **yes** | — | — |
| `cacheTtl` | `IsoDuration` | no | — | — |
| `errorHook` | `HookId` | no | — | — |
| `ops` | map<string, object (`operationId`, `method`, `path`, `idempotencyKeyFrom`, …)> | **yes** | minProps: 1 | — |

#### `AdapterBinding.http.ops.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `operationId` | string | no | — | — |
| `method` | enum (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`) | no | — | — |
| `path` | string | no | — | — |
| `idempotencyKeyFrom` | `FieldPath` | no | — | — |
| `request` | `Projection` | no | — | — |
| `response` | `Projection` | no | — | — |

> **At least one of:** `operationId`, `method + path`

> **Exactly one of:** `relational`, `document`, `http`

### `EmitStep`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `channel` | `Identifier` | **yes** | — | — |
| `eventType` | string | **yes** | minLen: 1 | — |
| `orderingKeyFrom` | `FieldPath` | no | default: `"id"` | — |
| `projection` | `Projection` | no | — | — |
| `projectorHook` | `HookId` | no | — | — |

### `FlowOutcome`

State/mutation/commit/emit consequence applied either directly or per discrete Decider outcome branch.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `toState` | `Identifier` | no | — | — |
| `mutator` | `HookId` | no | — | — |
| `commit` | enum (`none`, `insert`, `update`, `upsert`, `delete`) | no | default: `"none"` | — |
| `emit` | array<`EmitStep`> | no | — | — |

### `FlowDefinition`

Primitive 3: Universal 5-step execution unit unifying stateless operations, CRUD overrides, and FSM transitions ('when' -> 'load' -> 'decide/outcome' -> 'commit' -> 'emit').

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `Projection` | no | — | — |
| `when` | object | no | strict | — |
| `load` | map<string, object (`call`, `inputFrom`, `required`)> | no | — | Concurrent query/upstream calls populating typed context slots prior to 'decide'/'mutator'. |
| `decide` | `HookId` | no | — | Pure decision hook returning a discrete Outcome enum/union exhaustively matched by 'on'. |
| `on` | map<string, `FlowOutcome`> | no | minProps: 1 | — |
| `outcome` | `FlowOutcome` | no | — | Direct outcome when no multi-branch 'decide' hook is used. |
| `outOverrideHook` | `HookId` | no | — | — |

#### `FlowDefinition.when`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `stateIn` | array<`Identifier`> | no | minItems: 1 | — |
| `guards` | array<`HookId`> | no | — | — |
| `blockedReason` | string | no | minLen: 1 | Optional reason exposed in '_blockedFlows' (keyed by HTTP operationId) when 'includeAllowedFlows: true' and 'stateIn' or synchronous entity 'guards' are not currently satisfied. |

#### `FlowDefinition.load.<key>`

Concurrent query/upstream calls populating typed context slots prior to 'decide'/'mutator'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `call` | `FlowRef` | **yes** | — | Target '<slice>.<op/flow>' (e.g. 'customer.read' or 'scoring.creditCheck'). |
| `inputFrom` | `FieldPath` | no | — | — |
| `required` | boolean | no | default: `true` | — |

#### `FlowDefinition.on.<key>` (`FlowOutcome`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `toState` | `Identifier` | no | — | — |
| `mutator` | `HookId` | no | — | — |
| `commit` | enum (`none`, `insert`, `update`, `upsert`, `delete`) | no | default: `"none"` | — |
| `emit` | array<`EmitStep`> | no | — | — |

> **Mutually exclusive:** `on`, `outcome`

> **Conditional:** when `decide`, requires `on`

### `SliceDefinition`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `key` | `Identifier` | no | default: `"id"` | — |
| `templates` | array<string> | no | — | Syntactic sugar presets ('crud.create', 'crud.read', 'crud.update', 'crud.delete', 'crud.search', 'crud.upsert', 'crud.all') desugaring into standard 'flows'. |
| `model` | `Projection` | **yes** | — | — |
| `binding` | `AdapterBinding` | no | — | — |
| `state` | object | no | strict · req: `field`, `initial` | Optional lifecycle state metadata turning 'flows' with 'when.stateIn' / 'toState' into a verified finite state machine. |
| `flows` | map<string, `FlowDefinition`> | no | — | — |

#### `SliceDefinition.state`

Optional lifecycle state metadata turning 'flows' with 'when.stateIn' / 'toState' into a verified finite state machine.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `field` | `Identifier` | **yes** | — | — |
| `initial` | `Identifier` | **yes** | — | — |
| `terminal` | array<`Identifier`> | no | — | — |

#### `SliceDefinition.flows.<key>` (`FlowDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `Projection` | no | — | — |
| `when` | object | no | strict | — |
| `load` | map<string, object (`call`, `inputFrom`, `required`)> | no | — | Concurrent query/upstream calls populating typed context slots prior to 'decide'/'mutator'. |
| `decide` | `HookId` | no | — | Pure decision hook returning a discrete Outcome enum/union exhaustively matched by 'on'. |
| `on` | map<string, `FlowOutcome`> | no | minProps: 1 | — |
| `outcome` | `FlowOutcome` | no | — | Direct outcome when no multi-branch 'decide' hook is used. |
| `outOverrideHook` | `HookId` | no | — | — |

> **Mutually exclusive:** `on`, `outcome`

> **Conditional:** when `decide`, requires `on`

### `TriggerTarget`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `flow` | `FlowRef` | **yes** | — | — |
| `keyFrom` | `FieldPath` | no | — | — |
| `projection` | `Projection` | no | — | — |

### `TriggersDefinition`

Primitive 4 (Non-HTTP Inbound): Unified asynchronous message subscriptions and transactional state timers firing a 'flow'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `messages` | array<object> | no | — | — |
| `timers` | array<variant(after) \| variant(atField)> | no | — | — |

#### `TriggersDefinition.messages[]`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `HookId` | **yes** | — | — |
| `channel` | `Identifier` | **yes** | — | — |
| `eventType` | string | **yes** | minLen: 1 | — |
| `idempotentBy` | `FieldPath` | no | default: `"eventId"` | — |
| `resilience` | `ResiliencePolicy` | no | — | — |
| `deadLetterChannel` | `Identifier` | no | — | — |
| `target` | `TriggerTarget` | **yes** | — | — |

#### `TriggersDefinition.timers[]`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `HookId` | **yes** | — | — |
| `inStates` | array<`Identifier`> | **yes** | minItems: 1 | — |
| `after` | `IsoDuration` | no | — | — |
| `atField` | `FieldPath` | no | — | — |
| `repeat` | object | no | strict · req: `every` | — |
| `target` | `TriggerTarget` | **yes** | — | — |

> **Exactly one of:** `after`, `atField`

#### `TriggersDefinition.timers[].repeat`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `every` | `IsoDuration` | **yes** | — | — |
| `maxOccurrences` | integer | no | min: 1 | — |

### `OperationBindingExtension`

Primitive 4 (HTTP Inbound): Schema for 'paths.<path>.<method>.x-portloom' triggering a 'flow'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `flow` | `FlowRef` | **yes** | — | — |
| `keyParam` | string | no | default: `"id"` | — |
| `maxPageSize` | integer | no | default: `100` · min: 1 · max: 1000 | — |
| `defaultSort` | object | no | strict · req: `field` | — |
| `includeAllowedFlows` | boolean | no | default: `false` | When true on a slice read/transition operation, augments the JSON response with '_allowedFlows' (array of currently executable HTTP operationIds), '_blockedFlows' (map of blocked HTTP operationId to its 'when.blockedReason'), and 'allowedTransitions' (array of currently executable slice flow names). |

#### `OperationBindingExtension.defaultSort`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `field` | `FieldPath` | **yes** | — | — |
| `direction` | enum (`ASC`, `DESC`) | no | default: `"ASC"` | — |

### `PropertyExtension`

Schema for 'components.schemas.<Schema>.properties.<prop>.x-portloom' configuring field projection or search filter operators.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `from` | `FieldPath` | no | — | — |
| `converterHook` | `HookId` | no | — | — |
| `filter` | variant(op) \| variant(predicateHook) | no | strict | — |

#### `PropertyExtension.filter`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `field` | `FieldPath` | no | — | — |
| `op` | enum (`eq`, `neq`, `in`, `gt`, `gte`, `lt`, `lte`, `contains`, `containsIgnoreCase`, `startsWith`, `isNull`) | no | — | — |
| `predicateHook` | `HookId` | no | — | — |

> **Exactly one of:** `op`, `predicateHook`

---

## Consumer & UI Manifest (`ui.portloom.yaml` v1.0)

**Canonical URL:** [`https://portloom.de-braighter.cloud/schemas/v1/ui-portloom.schema.json`](https://portloom.de-braighter.cloud/schemas/v1/ui-portloom.schema.json)  
**Draft:** `JSON Schema Draft 2020-12` · **Required root keys:** `version`, `contract` · **Definitions:** 16 `$defs`

> Framework-neutral, design-system-neutral 4-primitive UI metamodel (Schema FieldHints, Pages, 4 Block kinds: content/view/act/custom, Reactions) plus deterministic workspace desugaring macros.

### Root Properties

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `version` | const `"1.0"` | **yes** | — | — |
| `contract` | string | **yes** | — | — |
| `defaultRoute` | `RoutePath` | no | default: `"/"` | — |
| `unauthenticatedRoute` | `RoutePath` | no | default: `"/login"` | — |
| `navigation` | array<`NavigationItem`> | no | — | — |
| `schemas` | map<string, object (`labelTemplate`, `fields`)> | no | — | Primitive 1: Global schema presentation catalog (labelTemplate + field widgets). |
| `pages` | map<string, `PageDefinition`> | no | — | — |
| `workspaces` | map<string, `WorkspaceMacro`> | no | — | — |

> **At least one of:** `pages`, `workspaces`

#### `schemas.<key>`

Primitive 1: Global schema presentation catalog (labelTemplate + field widgets).

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelTemplate` | string | no | — | — |
| `fields` | map<string, `FieldHint`> | no | — | — |

#### `schemas.<key>.fields.<key>` (`FieldHint`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | no | — | — |
| `placeholderKey` | `I18nKey` | no | — | — |
| `helpKey` | `I18nKey` | no | — | — |
| `widget` | enum (`text`, `textarea`, `markdown`, `password`, `number`, `currency`, `date`, `datetime`, `select`, `radio`, `toggle`, `lookup`, `sub-table`, `badge`, `custom`) | no | — | — |
| `hidden` | boolean | no | default: `false` | — |
| `readOnly` | boolean | no | — | — |
| `autocomplete` | string | no | — | — |
| `currencyField` | `Identifier` | no | — | — |
| `lookup` | object | no | strict · req: `schema`, `searchOperationId` | — |
| `tones` | map<string, `SemanticTone`> | no | — | — |
| `columns` | array<`Identifier`> | no | — | — |
| `visibleWhen` | `ConditionRule` | no | — | — |
| `requiredWhen` | `ConditionRule` | no | — | — |
| `customHook` | `HookId` | no | — | — |

> **Conditional:** when `widget="custom"`, requires `customHook`

> **Conditional:** when `widget="lookup"`, requires `lookup`

#### `pages.<key>` (`PageDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `route` | `RoutePath` | **yes** | — | — |
| `titleKey` | `I18nKey` | no | — | — |
| `access` | enum (`public`, `anonymous-only`, `authenticated`) | no | default: `"authenticated"` | — |
| `requiredScopes` | array<string> | no | — | — |
| `shell` | string | no | pattern: `^(app-workspace\|split-showcase\|centered-card\|public-content\|fullscreen\|custom\.[a-z][a-z0-9-]*)$` · default: `"app-workspace"` | — |
| `states` | object | no | strict · req: `initial`, `values` | — |
| `load` | map<string, object (`operationId`, `params`, `required`, `liveRefresh`)> | no | — | — |
| `blocks` | array<`Block`> | **yes** | minItems: 1 | — |
| `dialogs` | map<string, object (`titleKey`, `presentation`, `blocks`)> | no | — | — |

#### `workspaces.<key>` (`WorkspaceMacro`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `basePath` | `RoutePath` | **yes** | — | — |
| `schema` | `Identifier` | **yes** | — | — |
| `access` | enum (`public`, `authenticated`) | no | default: `"authenticated"` | — |
| `requiredScope` | string | no | — | — |
| `liveRefresh` | boolean | no | default: `true` | — |
| `searchOperationId` | string | **yes** | — | — |
| `readOperationId` | string | **yes** | — | — |
| `createOperationId` | string | no | — | — |
| `createVariant` | enum (`modal`, `inline`) | no | default: `"modal"` | — |
| `createLabelKey` | `I18nKey` | no | — | — |
| `columns` | array<`Identifier`> | no | — | — |
| `quickFilters` | array<`Identifier`> | no | — | — |
| `sections` | array<`FieldGroup`> | no | — | — |
| `related` | array<object> | no | — | — |
| `flowUx` | map<string, `FlowUxHint`> | no | — | UX decoration (tone, shortcut, confirmation, dialog mode) for allowed/blocked FSM flow operations. |

> **Conditional:** when `access="public"`, requires ``

### Type Definitions (`$defs`)

| Definition | Base Type | Summary |
| :--- | :--- | :--- |
| `HookId` | string | pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` |
| `Identifier` | string | pattern: `^[a-zA-Z][a-zA-Z0-9_]*$` |
| `DataPath` | string | pattern: `^(\$self\|\$params\|\$context\|[a-zA-Z][a-zA-Z0-9_]*)(\.[a-zA-Z_][a-zA-Z0-9_]*)*$` |
| `I18nKey` | string | pattern: `^[a-zA-Z0-9_.-]+$` |
| `RoutePath` | string | pattern: `^/[a-zA-Z0-9_:/-]*$` |
| `SemanticTone` | enum (`neutral`, `info`, `primary`, `success`, `warning`, `danger`) | — |
| `ShortcutKey` | string | Platform-neutral keyboard shortcut chord ('Mod' maps to Cmd on macOS and Ctrl elsewhere, e.g. 'Mod+J'). |
| `FlowUxHint` | object | UX decoration (label, tone, shortcut, confirmation, dialog mode) for FSM flow operations. |
| `ConditionRule` | variant(equals) \| variant(notEquals) \| variant(in) \| variant(isPresent) | strict · req: `field` |
| `FieldHint` | object | Primitive 1: Schema-bound field widget override inherited automatically by every table, detail view, form, and action dialog across the app. |
| `FieldGroup` | object | strict · req: `fields` |
| `Reaction` | object | Primitive 4: Client-side reaction step or discrete response branch ('switchOn') after an 'act' operation succeeds. |
| `Block` | object | Primitive 3: The 4 orthogonal UI building blocks — 'content' (editorial/static), 'view' (read-only data), 'act' (button/form/allowed-flows on operationId), 'custom' (hook escape-hatch). |
| `PageDefinition` | object | Primitive 2: Universal page container combining route, shell, optional local UI state machine, reactive data loads, and blocks. |
| `WorkspaceMacro` | object | Syntactic sugar macro desugaring at load time into two standard 'pages' ('basePath' table view + 'basePath/:id' detail/flow-bar view) composed purely of 'view' and 'act' blocks. |
| `NavigationItem` | variant(to) \| variant(children) | strict · req: `labelKey` |

### `HookId`

- **Type:** string
- **Constraints:** pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`

### `Identifier`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*$`

### `DataPath`

- **Type:** string
- **Constraints:** pattern: `^(\$self|\$params|\$context|[a-zA-Z][a-zA-Z0-9_]*)(\.[a-zA-Z_][a-zA-Z0-9_]*)*$`

### `I18nKey`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z0-9_.-]+$`

### `RoutePath`

- **Type:** string
- **Constraints:** pattern: `^/[a-zA-Z0-9_:/-]*$`

### `SemanticTone`

- **Type:** enum (`neutral`, `info`, `primary`, `success`, `warning`, `danger`)
- **Constraints:** —

### `ShortcutKey`

Platform-neutral keyboard shortcut chord ('Mod' maps to Cmd on macOS and Ctrl elsewhere, e.g. 'Mod+J').

- **Type:** string
- **Constraints:** pattern: `^((Mod|Ctrl|Alt|Shift)\+)+([A-Za-z0-9]|Enter|Escape)$`

### `FlowUxHint`

UX decoration (label, tone, shortcut, confirmation, dialog mode) for FSM flow operations.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | no | — | — |
| `tone` | `SemanticTone` | no | default: `"neutral"` | — |
| `shortcut` | `ShortcutKey` | no | — | — |
| `confirmKey` | `I18nKey` | no | — | — |
| `variant` | enum (`button`, `modal`, `drawer`) | no | default: `"modal"` | — |

### `ConditionRule`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `field` | `DataPath` | **yes** | — | — |
| `equals` | string \| number \| boolean \| null | no | — | — |
| `notEquals` | string \| number \| boolean \| null | no | — | — |
| `in` | array<string \| number \| boolean> | no | minItems: 1 | — |
| `isPresent` | boolean | no | — | — |

> **Exactly one of:** `equals`, `notEquals`, `in`, `isPresent`

### `FieldHint`

Primitive 1: Schema-bound field widget override inherited automatically by every table, detail view, form, and action dialog across the app.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | no | — | — |
| `placeholderKey` | `I18nKey` | no | — | — |
| `helpKey` | `I18nKey` | no | — | — |
| `widget` | enum (`text`, `textarea`, `markdown`, `password`, `number`, `currency`, `date`, `datetime`, `select`, `radio`, `toggle`, `lookup`, `sub-table`, `badge`, `custom`) | no | — | — |
| `hidden` | boolean | no | default: `false` | — |
| `readOnly` | boolean | no | — | — |
| `autocomplete` | string | no | — | — |
| `currencyField` | `Identifier` | no | — | — |
| `lookup` | object | no | strict · req: `schema`, `searchOperationId` | — |
| `tones` | map<string, `SemanticTone`> | no | — | — |
| `columns` | array<`Identifier`> | no | — | — |
| `visibleWhen` | `ConditionRule` | no | — | — |
| `requiredWhen` | `ConditionRule` | no | — | — |
| `customHook` | `HookId` | no | — | — |

#### `FieldHint.lookup`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `schema` | `Identifier` | **yes** | — | — |
| `searchOperationId` | string | **yes** | — | — |
| `valueField` | `Identifier` | no | default: `"id"` | — |

> **Conditional:** when `widget="custom"`, requires `customHook`

> **Conditional:** when `widget="lookup"`, requires `lookup`

### `FieldGroup`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `titleKey` | `I18nKey` | no | — | — |
| `columns` | integer | no | default: `1` · min: 1 · max: 4 | — |
| `visibleWhen` | `ConditionRule` | no | — | — |
| `fields` | array<`Identifier`> | **yes** | minItems: 1 | — |

### `Reaction`

Primitive 4: Client-side reaction step or discrete response branch ('switchOn') after an 'act' operation succeeds.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `effect` | enum (`establish-session`, `clear-session`, `refresh-data`, `close-dialog`, `custom-hook`) | no | — | — |
| `effectHook` | `HookId` | no | — | — |
| `setState` | `Identifier` | no | — | — |
| `openDialog` | `Identifier` | no | — | — |
| `toastKey` | `I18nKey` | no | — | — |
| `toastTone` | `SemanticTone` | no | default: `"success"` | — |
| `navigate` | variant(to) \| variant(toReturnUrlOr) | no | strict | — |
| `switchOn` | `DataPath` | no | — | — |
| `cases` | map<string, `Reaction`> | no | minProps: 1 | — |

#### `Reaction.navigate`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `to` | `RoutePath` | no | — | — |
| `toReturnUrlOr` | `RoutePath` | no | — | — |
| `params` | map<string, `DataPath`> | no | — | — |

> **Exactly one of:** `to`, `toReturnUrlOr`

### `Block`

Primitive 3: The 4 orthogonal UI building blocks — 'content' (editorial/static), 'view' (read-only data), 'act' (button/form/allowed-flows on operationId), 'custom' (hook escape-hatch).

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `slot` | `Identifier` | no | default: `"main"` | — |
| `inStates` | array<`Identifier`> | no | minItems: 1 | — |
| `visibleWhen` | `ConditionRule` | no | — | — |
| `kind` | enum (`content`, `view`, `act`, `custom`) | **yes** | — | — |
| `variant` | string | no | — | For 'content': hero\|prose\|callout\|faq\|links. For 'view': table\|list\|detail\|kpi. For 'act': inline\|button\|modal\|drawer\|flow-bar. |
| `titleKey` | `I18nKey` | no | — | — |
| `subtitleKey` | `I18nKey` | no | — | — |
| `tone` | `SemanticTone` | no | — | — |
| `media` | string | no | — | — |
| `markdownRef` | string | no | — | — |
| `textKey` | `I18nKey` | no | — | — |
| `textTemplate` | string | no | — | — |
| `links` | array<object> | no | — | — |
| `operationId` | string | no | — | OpenAPI operationId queried by 'view' or executed by 'act' (0 input fields = button; 1+ fields = form). |
| `allowedFlowsFrom` | `DataPath` | no | — | For 'act' ('flow-bar' or guarded 'button'): renders active flows from '_allowedFlows' and disabled reason-annotated buttons from sibling '_blockedFlows'. |
| `flowUx` | map<string, `FlowUxHint`> | no | — | Optional per-operationId UX decoration (tone, shortcut, confirmation) for 'flow-bar' blocks on free pages. |
| `shortcut` | `ShortcutKey` | no | — | Keyboard shortcut chord bound while this 'act' block is mounted and enabled. |
| `dataFrom` | `DataPath` | no | — | — |
| `selectedIdFrom` | `DataPath` | no | — | For 'view' ('list' \| 'table'): highlights the item whose primary key matches this DataPath (e.g. '$params.id'). |
| `onSelect` | `Reaction` | no | — | For 'view' ('list' \| 'table'): Reaction executed with the selected item as payload. |
| `schema` | `Identifier` | no | — | — |
| `layout` | enum (`stack`, `cards`, `tabs`, `stepper`) | no | default: `"stack"` | — |
| `columns` | array<`Identifier`> | no | — | — |
| `quickFilters` | array<`Identifier`> | no | — | — |
| `fixedFilter` | map<string, `DataPath`> | no | — | — |
| `sections` | array<`FieldGroup`> | no | — | — |
| `fields` | map<string, `FieldHint`> | no | — | Optional block-local overrides on top of global 'schemas.<Schema>.fields'. |
| `submitLabelKey` | `I18nKey` | no | — | — |
| `confirmKey` | `I18nKey` | no | — | — |
| `onSuccess` | `Reaction` | no | — | — |
| `customHook` | `HookId` | no | — | — |
| `inputs` | map<string, `DataPath`> | no | — | — |
| `actions` | map<string, object (`operationId`, `labelKey`, `tone`, `shortcut`, …)> | no | — | Declarative action bindings triggered by a 'custom' block callback ('onAction(key, payload)') or rendered per item in 'view' ('list' \| 'table'). |

#### `Block.links[]`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | **yes** | — | — |
| `to` | `RoutePath` | no | — | — |
| `externalHref` | string | no | format: `uri` | — |
| `openDialog` | `Identifier` | no | — | — |

#### `Block.flowUx.<key>` (`FlowUxHint`)

Optional per-operationId UX decoration (tone, shortcut, confirmation) for 'flow-bar' blocks on free pages.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | no | — | — |
| `tone` | `SemanticTone` | no | default: `"neutral"` | — |
| `shortcut` | `ShortcutKey` | no | — | — |
| `confirmKey` | `I18nKey` | no | — | — |
| `variant` | enum (`button`, `modal`, `drawer`) | no | default: `"modal"` | — |

#### `Block.fields.<key>` (`FieldHint`)

Optional block-local overrides on top of global 'schemas.<Schema>.fields'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | no | — | — |
| `placeholderKey` | `I18nKey` | no | — | — |
| `helpKey` | `I18nKey` | no | — | — |
| `widget` | enum (`text`, `textarea`, `markdown`, `password`, `number`, `currency`, `date`, `datetime`, `select`, `radio`, `toggle`, `lookup`, `sub-table`, `badge`, `custom`) | no | — | — |
| `hidden` | boolean | no | default: `false` | — |
| `readOnly` | boolean | no | — | — |
| `autocomplete` | string | no | — | — |
| `currencyField` | `Identifier` | no | — | — |
| `lookup` | object | no | strict · req: `schema`, `searchOperationId` | — |
| `tones` | map<string, `SemanticTone`> | no | — | — |
| `columns` | array<`Identifier`> | no | — | — |
| `visibleWhen` | `ConditionRule` | no | — | — |
| `requiredWhen` | `ConditionRule` | no | — | — |
| `customHook` | `HookId` | no | — | — |

> **Conditional:** when `widget="custom"`, requires `customHook`

> **Conditional:** when `widget="lookup"`, requires `lookup`

#### `Block.actions.<key>`

Declarative action bindings triggered by a 'custom' block callback ('onAction(key, payload)') or rendered per item in 'view' ('list' | 'table').

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `operationId` | string | **yes** | — | — |
| `labelKey` | `I18nKey` | no | — | — |
| `tone` | `SemanticTone` | no | — | — |
| `shortcut` | `ShortcutKey` | no | — | — |
| `confirmKey` | `I18nKey` | no | — | — |
| `visibleWhen` | `ConditionRule` | no | — | — |
| `onSuccess` | `Reaction` | no | — | — |

> **Conditional:** when `kind="act"`, requires `operationId or allowedFlowsFrom`

> **Conditional:** when `kind="custom"`, requires `customHook`

### `PageDefinition`

Primitive 2: Universal page container combining route, shell, optional local UI state machine, reactive data loads, and blocks.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `route` | `RoutePath` | **yes** | — | — |
| `titleKey` | `I18nKey` | no | — | — |
| `access` | enum (`public`, `anonymous-only`, `authenticated`) | no | default: `"authenticated"` | — |
| `requiredScopes` | array<string> | no | — | — |
| `shell` | string | no | pattern: `^(app-workspace\|split-showcase\|centered-card\|public-content\|fullscreen\|custom\.[a-z][a-z0-9-]*)$` · default: `"app-workspace"` | — |
| `states` | object | no | strict · req: `initial`, `values` | — |
| `load` | map<string, object (`operationId`, `params`, `required`, `liveRefresh`)> | no | — | — |
| `blocks` | array<`Block`> | **yes** | minItems: 1 | — |
| `dialogs` | map<string, object (`titleKey`, `presentation`, `blocks`)> | no | — | — |

#### `PageDefinition.states`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `initial` | `Identifier` | **yes** | — | — |
| `values` | array<`Identifier`> | **yes** | minItems: 2 | — |

#### `PageDefinition.load.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `operationId` | string | **yes** | — | — |
| `params` | map<string, `DataPath`> | no | — | — |
| `required` | boolean | no | default: `true` | — |
| `liveRefresh` | boolean | no | default: `false` | — |

#### `PageDefinition.dialogs.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `titleKey` | `I18nKey` | no | — | — |
| `presentation` | enum (`modal`, `drawer`) | no | default: `"modal"` | — |
| `blocks` | array<`Block`> | **yes** | minItems: 1 | — |

### `WorkspaceMacro`

Syntactic sugar macro desugaring at load time into two standard 'pages' ('basePath' table view + 'basePath/:id' detail/flow-bar view) composed purely of 'view' and 'act' blocks.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `basePath` | `RoutePath` | **yes** | — | — |
| `schema` | `Identifier` | **yes** | — | — |
| `access` | enum (`public`, `authenticated`) | no | default: `"authenticated"` | — |
| `requiredScope` | string | no | — | — |
| `liveRefresh` | boolean | no | default: `true` | — |
| `searchOperationId` | string | **yes** | — | — |
| `readOperationId` | string | **yes** | — | — |
| `createOperationId` | string | no | — | — |
| `createVariant` | enum (`modal`, `inline`) | no | default: `"modal"` | — |
| `createLabelKey` | `I18nKey` | no | — | — |
| `columns` | array<`Identifier`> | no | — | — |
| `quickFilters` | array<`Identifier`> | no | — | — |
| `sections` | array<`FieldGroup`> | no | — | — |
| `related` | array<object> | no | — | — |
| `flowUx` | map<string, `FlowUxHint`> | no | — | UX decoration (tone, shortcut, confirmation, dialog mode) for allowed/blocked FSM flow operations. |

#### `WorkspaceMacro.related[]`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `titleKey` | `I18nKey` | no | — | — |
| `schema` | `Identifier` | no | — | — |
| `searchOperationId` | string | **yes** | — | — |
| `columns` | array<`Identifier`> | no | — | — |
| `fixedFilter` | map<string, `DataPath`> | **yes** | minProps: 1 | — |

#### `WorkspaceMacro.flowUx.<key>` (`FlowUxHint`)

UX decoration (tone, shortcut, confirmation, dialog mode) for allowed/blocked FSM flow operations.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | no | — | — |
| `tone` | `SemanticTone` | no | default: `"neutral"` | — |
| `shortcut` | `ShortcutKey` | no | — | — |
| `confirmKey` | `I18nKey` | no | — | — |
| `variant` | enum (`button`, `modal`, `drawer`) | no | default: `"modal"` | — |

> **Conditional:** when `access="public"`, requires ``

### `NavigationItem`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `labelKey` | `I18nKey` | **yes** | — | — |
| `icon` | string | no | — | — |
| `to` | `RoutePath` | no | — | — |
| `requiredScope` | string | no | — | — |
| `children` | array<`NavigationItem`> | no | — | — |

> **Exactly one of:** `to`, `children`

---

## API E2E Witness Manifest (`e2e.portloom.yaml` v1.0)

**Canonical URL:** [`https://portloom.de-braighter.cloud/schemas/v1/e2e-portloom.schema.json`](https://portloom.de-braighter.cloud/schemas/v1/e2e-portloom.schema.json)  
**Draft:** `JSON Schema Draft 2020-12` · **Required root keys:** `version`, `contract` · **Definitions:** 16 `$defs`

> Language-neutral, driver-neutral 4-primitive E2E delta manifest (Actors, Fixtures, Witnesses, Scenarios) pairing with OpenAPI 3.1 + x-portloom v1.0 for automated FSM path synthesis, contract/boundary verification, clock & outbox control, and direct storage invariant checks.

### Root Properties

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `version` | const `"1.0"` | **yes** | — | — |
| `contract` | string | **yes** | minLen: 1 | Path to the OpenAPI 3.1 + x-portloom v1.0 contract file. |
| `actors` | map<string, `ActorDefinition`> | no | minProps: 1 | — |
| `fixtures` | map<string, `FixtureDefinition`> | no | — | — |
| `witnesses` | `WitnessesDefinition` | no | — | — |
| `scenarios` | map<string, `ScenarioDefinition`> | no | — | — |

#### `actors.<key>` (`ActorDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `userId` | string | no | — | Optional principal ID; defaults to a deterministic UUID per actor name. |
| `tenantId` | string | no | — | — |
| `roles` | array<string> | no | uniqueItems | — |
| `scopes` | array<string> | no | uniqueItems | — |
| `claims` | object | no | — | — |
| `headers` | map<string, string> | no | — | — |

#### `scenarios.<key>` (`ScenarioDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `description` | string | no | — | — |
| `actor` | `Identifier` | no | — | — |
| `stubs` | `StubMap` | no | — | — |
| `reach` | object | no | strict · req: `slice`, `state` | Synthesizes the shortest witness path bringing an aggregate instance into 'state' before running 'steps'. |
| `steps` | array<`ScenarioStep`> | **yes** | minItems: 1 | — |

### Type Definitions (`$defs`)

| Definition | Base Type | Summary |
| :--- | :--- | :--- |
| `HookId` | string | Language-neutral kebab-case hook identifier matching x-portloom HookId (guard, decider, upcaster, errorHook, converterHook). |
| `Identifier` | string | pattern: `^[a-zA-Z][a-zA-Z0-9_]*$` |
| `FlowRef` | string | Canonical '<slice>.<flow>' or '<slice>.<op>' identifier from x-portloom (e.g. 'order.createDraft', 'customer.read', 'scoring.creditCheck'). |
| `FieldPath` | string | pattern: `^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$` |
| `IsoDuration` | string | Portable ISO-8601 day-time duration ('PnDTnHnMn.nS'); calendar units (Y, M months, W) are excluded. |
| `PayloadOrRef` | `Identifier` \| object \| array<any> | Reference to a named entry in 'fixtures' or an inline object/array payload (objects may inherit from a fixture via 'from'). |
| `ActorDefinition` | object | Primitive 1: Named test principal signed by the runner's built-in OIDC/JWKS issuer and mapped to x-portloom.context. |
| `FixtureDefinition` | object \| array<any> | Primitive 2: Named reusable input payload, upstream response body, or raw legacy storage record. Object fixtures support single-inheritance via 'from: <fixtureName>'. |
| `UpstreamStubResponse` | object | Simulated outbound HTTP response or network fault served by the runner's built-in upstream stub server. |
| `StubMap` | object (/^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/ → `UpstreamStubResponse` \| array<`UpstreamStubResponse`>) | Map from outbound '<slice>.<op>' (e.g. 'customer.read', 'scoring.creditCheck') to a single response or an ordered sequence for retry testing. |
| `DbAssertion` | variant(table) \| variant(collection) | Optional domain-level storage assertion evaluated by external read-only DB probes (--db-url) on top of automatic slice.binding checks. |
| `Expectation` | object | Declarative contract, lifecycle, channel, upstream, and storage assertions. |
| `FlowWitness` | object | Minimal data/stub witness steering a flow, guard outcome, decider branch, or upstream error hook. |
| `WitnessesDefinition` | object | Primitive 3: Complete witness table for opaque HookIds and parameterized flows enabling automatic FSM, timer, retry, and negative-path synthesis. |
| `ScenarioStep` | variant(call) \| variant(inject) \| variant(advanceClock) \| variant(seedDb) \| variant(expect) | strict |
| `ScenarioDefinition` | object | Primitive 4: Opt-in multi-step scenario for cross-actor, timer-cancellation, concurrency, or custom domain stories. |

### `HookId`

Language-neutral kebab-case hook identifier matching x-portloom HookId (guard, decider, upcaster, errorHook, converterHook).

- **Type:** string
- **Constraints:** pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`

### `Identifier`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*$`

### `FlowRef`

Canonical '<slice>.<flow>' or '<slice>.<op>' identifier from x-portloom (e.g. 'order.createDraft', 'customer.read', 'scoring.creditCheck').

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$`

### `FieldPath`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$`

### `IsoDuration`

Portable ISO-8601 day-time duration ('PnDTnHnMn.nS'); calendar units (Y, M months, W) are excluded.

- **Type:** string
- **Constraints:** format: `duration` · pattern: `^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$`

### `PayloadOrRef`

Reference to a named entry in 'fixtures' or an inline object/array payload (objects may inherit from a fixture via 'from').

- **Type:** `Identifier` | object | array<any>
- **Constraints:** —

### `ActorDefinition`

Primitive 1: Named test principal signed by the runner's built-in OIDC/JWKS issuer and mapped to x-portloom.context.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `userId` | string | no | — | Optional principal ID; defaults to a deterministic UUID per actor name. |
| `tenantId` | string | no | — | — |
| `roles` | array<string> | no | uniqueItems | — |
| `scopes` | array<string> | no | uniqueItems | — |
| `claims` | object | no | — | — |
| `headers` | map<string, string> | no | — | — |

### `FixtureDefinition`

Primitive 2: Named reusable input payload, upstream response body, or raw legacy storage record. Object fixtures support single-inheritance via 'from: <fixtureName>'.

- **Type:** object | array<any>
- **Constraints:** —

### `UpstreamStubResponse`

Simulated outbound HTTP response or network fault served by the runner's built-in upstream stub server.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `status` | integer | no | default: `200` · min: 100 · max: 599 | — |
| `body` | `PayloadOrRef` | no | — | — |
| `headers` | map<string, string> | no | — | — |
| `delay` | `IsoDuration` | no | — | — |
| `fault` | enum (`timeout`, `connection-reset`) | no | — | — |

### `StubMap`

Map from outbound '<slice>.<op>' (e.g. 'customer.read', 'scoring.creditCheck') to a single response or an ordered sequence for retry testing.

- **Type:** object (/^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/ → `UpstreamStubResponse` | array<`UpstreamStubResponse`>)
- **Constraints:** strict

### `DbAssertion`

Optional domain-level storage assertion evaluated by external read-only DB probes (--db-url) on top of automatic slice.binding checks.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `table` | string | no | pattern: `^[a-zA-Z_][a-zA-Z0-9_]*$` | — |
| `collection` | string | no | minLen: 1 | — |
| `where` | object | **yes** | minProps: 1 | — |
| `count` | integer | no | min: 0 | — |
| `expect` | object | no | — | — |

> **Exactly one of:** `table`, `collection`

### `Expectation`

Declarative contract, lifecycle, channel, upstream, and storage assertions.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `status` | integer \| array<integer> | no | — | — |
| `problem` | object | no | strict | Expected RFC 9457 ProblemDetail attributes on error responses. |
| `state` | `Identifier` | no | — | — |
| `allowedFlows` | array<`FlowRef` \| `Identifier`> | no | uniqueItems | Expected executable flows for the current entity state, specified either as canonical '<slice>.<flow>' FlowRefs or as the HTTP operationIds emitted in response '_allowedFlows'. |
| `body` | `PayloadOrRef` | no | — | — |
| `emitted` | array<object> | no | — | Expected messages drained from channels (pass [] to assert no message was emitted). |
| `dlq` | array<object> | no | — | — |
| `upstreamCalls` | object (/^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/ → object) | no | strict | — |
| `db` | `DbAssertion` \| array<`DbAssertion`> | no | — | — |

#### `Expectation.problem`

Expected RFC 9457 ProblemDetail attributes on error responses.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `type` | string | no | — | — |
| `code` | string | no | — | — |
| `status` | integer | no | min: 400 · max: 599 | — |
| `detailContains` | string | no | — | — |

#### `Expectation.emitted[]`

Expected messages drained from channels (pass [] to assert no message was emitted).

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `channel` | `Identifier` | **yes** | — | — |
| `eventType` | string | **yes** | minLen: 1 | — |
| `count` | integer | no | default: `1` · min: 0 | — |
| `payload` | `PayloadOrRef` | no | — | — |

#### `Expectation.dlq[]`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `channel` | `Identifier` | **yes** | — | — |
| `eventType` | string | no | — | — |
| `count` | integer | no | default: `1` · min: 0 | — |

#### `Expectation.upstreamCalls.<key>` (`/^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `count` | integer | no | min: 0 | — |
| `sameIdempotencyKey` | boolean | no | — | — |
| `lastRequest` | `PayloadOrRef` | no | — | — |

### `FlowWitness`

Minimal data/stub witness steering a flow, guard outcome, decider branch, or upstream error hook.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `actor` | `Identifier` | no | — | — |
| `input` | `PayloadOrRef` | no | — | — |
| `stubs` | `StubMap` | no | — | — |
| `expect` | `Expectation` | no | — | — |

### `WitnessesDefinition`

Primitive 3: Complete witness table for opaque HookIds and parameterized flows enabling automatic FSM, timer, retry, and negative-path synthesis.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `defaultActor` | `Identifier` | no | — | — |
| `isolationActor` | `Identifier` | no | — | Secondary actor in a distinct tenant used automatically for cross-tenant isolation tests. |
| `flows` | object (/^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/ → `FlowWitness`) | no | strict | — |
| `guards` | map<string, object (`pass`, `fail`)> | no | — | — |
| `decisions` | map<string, map<string, `FlowWitness`>> | no | — | — |
| `upcasters` | map<string, object (`slice`, `fromVersion`, `raw`, `expect`)> | no | — | — |
| `errors` | map<string, array<`FlowWitness`>> | no | — | — |

#### `WitnessesDefinition.flows.<key>` (`FlowWitness`, `/^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `actor` | `Identifier` | no | — | — |
| `input` | `PayloadOrRef` | no | — | — |
| `stubs` | `StubMap` | no | — | — |
| `expect` | `Expectation` | no | — | — |

#### `WitnessesDefinition.guards.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `pass` | `FlowWitness` | **yes** | — | — |
| `fail` | `FlowWitness` | **yes** | — | — |

#### `WitnessesDefinition.decisions.<key>.<subKey>` (`FlowWitness`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `actor` | `Identifier` | no | — | — |
| `input` | `PayloadOrRef` | no | — | — |
| `stubs` | `StubMap` | no | — | — |
| `expect` | `Expectation` | no | — | — |

#### `WitnessesDefinition.upcasters.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `slice` | `Identifier` | **yes** | — | — |
| `fromVersion` | integer | **yes** | min: 1 | — |
| `raw` | `PayloadOrRef` | **yes** | — | — |
| `expect` | `Expectation` | no | — | — |

### `ScenarioStep`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `actor` | `Identifier` | no | — | — |
| `stubs` | `StubMap` | no | — | — |
| `call` | `FlowRef` | no | — | — |
| `key` | string | no | — | — |
| `input` | `PayloadOrRef` | no | — | — |
| `ifMatch` | string | no | — | — |
| `saveAs` | `Identifier` | no | — | — |
| `inject` | object | no | strict · req: `channel`, `eventType`, `payload` | — |
| `advanceClock` | `IsoDuration` | no | — | — |
| `seedDb` | variant(table) \| variant(collection) | no | strict · req: `records` | — |
| `expect` | `Expectation` | no | — | — |

#### `ScenarioStep.inject`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `channel` | `Identifier` | **yes** | — | — |
| `eventType` | string | **yes** | minLen: 1 | — |
| `eventId` | string | no | — | — |
| `payload` | `PayloadOrRef` | **yes** | — | — |

#### `ScenarioStep.seedDb`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `table` | string | no | pattern: `^[a-zA-Z_][a-zA-Z0-9_]*$` | — |
| `collection` | string | no | minLen: 1 | — |
| `records` | array<`PayloadOrRef`> | **yes** | minItems: 1 | — |

> **Exactly one of:** `table`, `collection`

> **Exactly one of:** `call`, `inject`, `advanceClock`, `seedDb`, `expect`

### `ScenarioDefinition`

Primitive 4: Opt-in multi-step scenario for cross-actor, timer-cancellation, concurrency, or custom domain stories.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `description` | string | no | — | — |
| `actor` | `Identifier` | no | — | — |
| `stubs` | `StubMap` | no | — | — |
| `reach` | object | no | strict · req: `slice`, `state` | Synthesizes the shortest witness path bringing an aggregate instance into 'state' before running 'steps'. |
| `steps` | array<`ScenarioStep`> | **yes** | minItems: 1 | — |

#### `ScenarioDefinition.reach`

Synthesizes the shortest witness path bringing an aggregate instance into 'state' before running 'steps'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `slice` | `Identifier` | **yes** | — | — |
| `state` | `Identifier` | **yes** | — | — |
| `saveAs` | `Identifier` | no | default: `"current"` | — |

---

## UI & Full-Stack E2E Manifest (`ui-e2e.portloom.yaml` v1.0)

**Canonical URL:** [`https://portloom.de-braighter.cloud/schemas/v1/ui-e2e-portloom.schema.json`](https://portloom.de-braighter.cloud/schemas/v1/ui-e2e-portloom.schema.json)  
**Draft:** `JSON Schema Draft 2020-12` · **Required root keys:** `version`, `uiContract` · **Definitions:** 18 `$defs`

> Framework-neutral, code-free 4-primitive UI E2E delta manifest (Actors, Fixtures, Witnesses, Journeys) pairing with ui.portloom.yaml v1.0 and OpenAPI 3.1 for hermetic contract-simulated browser verification and optional full-stack Glass-to-DB runs.

### Root Properties

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `version` | const `"1.0"` | **yes** | — | — |
| `uiContract` | string | **yes** | minLen: 1 | Path to the governing ui.portloom.yaml v1.0 manifest (which links to its OpenAPI 3.1 contract). |
| `locales` | array<string> | no | default: `["en"]` · minItems: 1 · uniqueItems | — |
| `viewports` | map<string, `ViewportSpec`> | no | default: `{"desktop":{"width":1280,"height":800},"mobile":{"width":390,"height":844}}` | — |
| `actors` | map<string, `UiActorDefinition`> | no | minProps: 1 | — |
| `fixtures` | map<string, `FixtureDefinition`> | no | — | — |
| `witnesses` | `UiWitnessesDefinition` | no | — | — |
| `journeys` | map<string, `JourneyDefinition`> | no | — | — |

#### `viewports.<key>` (`ViewportSpec`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `width` | integer | **yes** | min: 240 · max: 7680 | — |
| `height` | integer | **yes** | min: 240 · max: 4320 | — |

#### `actors.<key>` (`UiActorDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `displayName` | string | no | — | — |
| `userId` | string | no | — | — |
| `tenantId` | string | no | — | — |
| `scopes` | array<string> | no | uniqueItems | — |
| `roles` | array<string> | no | uniqueItems | — |
| `claims` | object | no | — | — |

#### `journeys.<key>` (`JourneyDefinition`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `description` | string | no | — | — |
| `startActor` | string | no | — | Initial session state: 'anonymous' or a named entry in 'actors'. |
| `variantOverrides` | map<string, `Identifier`> | no | — | — |
| `visualSnapshot` | boolean | no | default: `false` | — |
| `steps` | array<`JourneyStep`> | **yes** | minItems: 1 | — |

### Type Definitions (`$defs`)

| Definition | Base Type | Summary |
| :--- | :--- | :--- |
| `HookId` | string | Kebab-case hook identifier matching ui.portloom.yaml customHook or effectHook. |
| `Identifier` | string | pattern: `^[a-zA-Z][a-zA-Z0-9_]*$` |
| `RoutePath` | string | pattern: `^/[a-zA-Z0-9_:/-]*$` |
| `I18nKey` | string | pattern: `^[a-zA-Z0-9_.-]+$` |
| `SemanticTone` | enum (`neutral`, `info`, `primary`, `success`, `warning`, `danger`) | — |
| `IsoDuration` | string | Portable ISO-8601 day-time duration ('PnDTnHnMn.nS'); calendar units (Y, M months, W) are excluded. |
| `PayloadOrRef` | `Identifier` \| object \| array<any> | Reference to a named entry in 'fixtures' or an inline object/array payload (objects support 'from: <fixtureName>' inheritance). |
| `ViewportSpec` | object | strict · req: `width`, `height` |
| `UiActorDefinition` | object | Primitive 1: Named UI session persona for route access, requiredScopes, and navigation gating checks. |
| `FixtureDefinition` | object \| array<any> | Primitive 2: OpenAPI-validated form input or simulated API payload supporting single-inheritance via 'from'. |
| `AriaTarget` | object | Selector-free W3C ARIA locator scoped inside '[data-pl-hook="<hookId>"]'. |
| `AriaMicroStep` | variant(fill) \| variant(click) \| variant(select) \| variant(press) \| variant(expectAria) \| variant(expectEffect) | Declarative, code-free ARIA micro-interaction or browser side-effect check for custom UI hooks. |
| `UiExpectation` | object | Framework-neutral, i18n-resilient UI state and semantic DOM assertions. |
| `OperationExchange` | object | strict |
| `OperationWitness` | object | Witness for an OpenAPI operationId queried by 'load'/'view'/'lookup' or invoked by 'act', supporting ConditionRule 'variants' and Reaction.switchOn 'cases'. |
| `UiWitnessesDefinition` | object | Primitive 3: Complete UI witness catalog covering personas, operation inputs/responses, ConditionRule variants, switchOn reaction cases, and opaque UI custom hooks. |
| `JourneyStep` | variant(goto) \| variant(act) \| variant(filter) \| variant(hook) \| variant(advanceClock) \| variant(expect) | strict |
| `JourneyDefinition` | object | Primitive 4: Opt-in multi-page user journey (e.g. deep-link returnUrl over MFA, confirm dialog dismiss/accept, or full-stack timer liveRefresh). |

### `HookId`

Kebab-case hook identifier matching ui.portloom.yaml customHook or effectHook.

- **Type:** string
- **Constraints:** pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`

### `Identifier`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*$`

### `RoutePath`

- **Type:** string
- **Constraints:** pattern: `^/[a-zA-Z0-9_:/-]*$`

### `I18nKey`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z0-9_.-]+$`

### `SemanticTone`

- **Type:** enum (`neutral`, `info`, `primary`, `success`, `warning`, `danger`)
- **Constraints:** —

### `IsoDuration`

Portable ISO-8601 day-time duration ('PnDTnHnMn.nS'); calendar units (Y, M months, W) are excluded.

- **Type:** string
- **Constraints:** format: `duration` · pattern: `^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$`

### `PayloadOrRef`

Reference to a named entry in 'fixtures' or an inline object/array payload (objects support 'from: <fixtureName>' inheritance).

- **Type:** `Identifier` | object | array<any>
- **Constraints:** —

### `ViewportSpec`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `width` | integer | **yes** | min: 240 · max: 7680 | — |
| `height` | integer | **yes** | min: 240 · max: 4320 | — |

### `UiActorDefinition`

Primitive 1: Named UI session persona for route access, requiredScopes, and navigation gating checks.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `displayName` | string | no | — | — |
| `userId` | string | no | — | — |
| `tenantId` | string | no | — | — |
| `scopes` | array<string> | no | uniqueItems | — |
| `roles` | array<string> | no | uniqueItems | — |
| `claims` | object | no | — | — |

### `FixtureDefinition`

Primitive 2: OpenAPI-validated form input or simulated API payload supporting single-inheritance via 'from'.

- **Type:** object | array<any>
- **Constraints:** —

### `AriaTarget`

Selector-free W3C ARIA locator scoped inside '[data-pl-hook="<hookId>"]'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `role` | enum (`button`, `link`, `textbox`, `spinbutton`, `combobox`, `listbox`, `option`, `checkbox`, `switch`, `radio`, `slider`, `tab`, `dialog`, `alertdialog`, `alert`, `status`, `region`, `table`, `row`, `cell`, `heading`, `img`) | **yes** | — | — |
| `name` | string | no | — | — |
| `nameKey` | `I18nKey` | no | — | — |

### `AriaMicroStep`

Declarative, code-free ARIA micro-interaction or browser side-effect check for custom UI hooks.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `fill` | object | no | strict · req: `target`, `value` | — |
| `click` | object | no | strict · req: `target` | — |
| `select` | object | no | strict · req: `target`, `option` | — |
| `press` | object | no | strict · req: `key` | — |
| `expectAria` | object | no | strict · req: `target` | — |
| `expectEffect` | object | no | strict · req: `kind` | — |

#### `AriaMicroStep.fill`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | `AriaTarget` | **yes** | — | — |
| `value` | string \| number \| boolean | **yes** | — | — |

#### `AriaMicroStep.click`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | `AriaTarget` | **yes** | — | — |

#### `AriaMicroStep.select`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | `AriaTarget` | **yes** | — | — |
| `option` | string | **yes** | — | — |

#### `AriaMicroStep.press`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `key` | string | **yes** | minLen: 1 | — |

#### `AriaMicroStep.expectAria`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | `AriaTarget` | **yes** | — | — |
| `visible` | boolean | no | — | — |
| `value` | string | no | — | — |
| `textContains` | string | no | — | — |
| `checked` | boolean | no | — | — |
| `expanded` | boolean | no | — | — |
| `invalid` | boolean | no | — | — |

#### `AriaMicroStep.expectEffect`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `kind` | enum (`clipboard`, `download`) | **yes** | — | — |
| `contains` | string | no | — | — |
| `filenamePattern` | string | no | — | — |

> **Exactly one of:** `fill`, `click`, `select`, `press`, `expectAria`, `expectEffect`

### `UiExpectation`

Framework-neutral, i18n-resilient UI state and semantic DOM assertions.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `route` | `RoutePath` | no | — | — |
| `pageKey` | `Identifier` | no | — | — |
| `pageState` | `Identifier` | no | — | — |
| `toastKey` | `I18nKey` | no | — | — |
| `toastTone` | `SemanticTone` | no | — | — |
| `dialogOpen` | boolean \| `Identifier` | no | — | — |
| `allowedFlows` | array<string> | no | uniqueItems | Expected enabled OpenAPI operationIds rendered in the UI flow-bar from response '_allowedFlows' (pass [] to assert no flows are currently allowed). |
| `hiddenNav` | array<`RoutePath`> | no | uniqueItems | — |
| `badge` | object | no | strict · req: `field`, `value` | — |
| `fieldInvalid` | array<string> | no | minItems: 1 · uniqueItems | — |
| `visualSnapshot` | boolean \| string | no | — | — |

#### `UiExpectation.badge`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `field` | `Identifier` | **yes** | — | — |
| `value` | string | **yes** | — | — |
| `tone` | `SemanticTone` | no | — | — |

### `OperationExchange`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `PayloadOrRef` | no | — | — |
| `status` | integer | no | default: `200` · min: 100 · max: 599 | — |
| `delay` | `IsoDuration` | no | — | — |
| `response` | `PayloadOrRef` | no | — | — |
| `expect` | `UiExpectation` | no | — | — |

### `OperationWitness`

Witness for an OpenAPI operationId queried by 'load'/'view'/'lookup' or invoked by 'act', supporting ConditionRule 'variants' and Reaction.switchOn 'cases'.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `PayloadOrRef` | no | — | — |
| `status` | integer | no | default: `200` · min: 100 · max: 599 | — |
| `delay` | `IsoDuration` | no | — | — |
| `response` | `PayloadOrRef` | no | — | — |
| `expect` | `UiExpectation` | no | — | — |
| `variants` | map<string, `OperationExchange`> | no | minProps: 1 | — |
| `cases` | map<string, `OperationExchange`> | no | minProps: 1 | — |

#### `OperationWitness.variants.<key>` (`OperationExchange`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `PayloadOrRef` | no | — | — |
| `status` | integer | no | default: `200` · min: 100 · max: 599 | — |
| `delay` | `IsoDuration` | no | — | — |
| `response` | `PayloadOrRef` | no | — | — |
| `expect` | `UiExpectation` | no | — | — |

#### `OperationWitness.cases.<key>` (`OperationExchange`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `PayloadOrRef` | no | — | — |
| `status` | integer | no | default: `200` · min: 100 · max: 599 | — |
| `delay` | `IsoDuration` | no | — | — |
| `response` | `PayloadOrRef` | no | — | — |
| `expect` | `UiExpectation` | no | — | — |

> **Mutually exclusive:** `variants`, `cases`

### `UiWitnessesDefinition`

Primitive 3: Complete UI witness catalog covering personas, operation inputs/responses, ConditionRule variants, switchOn reaction cases, and opaque UI custom hooks.

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `defaultActor` | `Identifier` | no | — | — |
| `restrictedActor` | `Identifier` | no | — | Secondary actor with reduced scopes used automatically to verify navigation hiding and route access denial. |
| `operations` | map<string, `OperationWitness`> | no | — | — |
| `hooks` | map<string, object (`value`, `steps`)> | no | — | — |

#### `UiWitnessesDefinition.operations.<key>` (`OperationWitness`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `input` | `PayloadOrRef` | no | — | — |
| `status` | integer | no | default: `200` · min: 100 · max: 599 | — |
| `delay` | `IsoDuration` | no | — | — |
| `response` | `PayloadOrRef` | no | — | — |
| `expect` | `UiExpectation` | no | — | — |
| `variants` | map<string, `OperationExchange`> | no | minProps: 1 | — |
| `cases` | map<string, `OperationExchange`> | no | minProps: 1 | — |

> **Mutually exclusive:** `variants`, `cases`

#### `UiWitnessesDefinition.hooks.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `value` | any | no | — | — |
| `steps` | array<`AriaMicroStep`> | **yes** | minItems: 1 | — |

### `JourneyStep`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `goto` | `RoutePath` | no | — | — |
| `act` | object | no | strict · req: `operationId` | — |
| `filter` | object | no | minProps: 1 | — |
| `hook` | object | no | strict · req: `id` | — |
| `advanceClock` | `IsoDuration` | no | — | Advances backend clock via --control-url in Full-Stack mode to verify liveRefresh UI updates. |
| `expect` | `UiExpectation` | no | — | — |

#### `JourneyStep.act`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `operationId` | string | **yes** | minLen: 1 | — |
| `case` | `Identifier` | no | — | — |
| `input` | `PayloadOrRef` | no | — | — |
| `confirm` | enum (`accept`, `dismiss`) | no | — | — |

#### `JourneyStep.hook`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `HookId` | **yes** | — | — |
| `steps` | array<`AriaMicroStep`> | no | minItems: 1 | — |

> **Exactly one of:** `goto`, `act`, `filter`, `hook`, `advanceClock`, `expect`

### `JourneyDefinition`

Primitive 4: Opt-in multi-page user journey (e.g. deep-link returnUrl over MFA, confirm dialog dismiss/accept, or full-stack timer liveRefresh).

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `description` | string | no | — | — |
| `startActor` | string | no | — | Initial session state: 'anonymous' or a named entry in 'actors'. |
| `variantOverrides` | map<string, `Identifier`> | no | — | — |
| `visualSnapshot` | boolean | no | default: `false` | — |
| `steps` | array<`JourneyStep`> | **yes** | minItems: 1 | — |

---

## Resource Profile (authoring macro v1.0)

**Canonical URL:** [`https://portloom.de-braighter.cloud/schemas/v1/resource-profile.schema.json`](https://portloom.de-braighter.cloud/schemas/v1/resource-profile.schema.json)  
**Draft:** `JSON Schema Draft 2020-12` · **Required root keys:** `version`, `title`, `resources` · **Definitions:** 7 `$defs`

> Authoring macro for relational resources with optional state transitions and UI workspaces. The compiler emits canonical Portloom backend and UI manifests.

### Root Properties

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `version` | const `"1.0"` | **yes** | — | — |
| `title` | string | **yes** | minLen: 1 | — |
| `resources` | map<string, `Resource`> | **yes** | minProps: 1 | — |

#### `resources.<key>` (`Resource`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `path` | `Path` | **yes** | — | — |
| `access` | const `"public"` | **yes** | — | Explicit public API exposure for the local resource profile. |
| `table` | `Identifier` | no | — | — |
| `fields` | map<string, `Field`> | **yes** | — | — |
| `required` | `Identifiers` | no | — | — |
| `state` | object | no | strict · req: `initial` | — |
| `create` | object | no | strict | — |
| `read` | object | no | strict | — |
| `search` | object | no | strict | — |
| `flows` | map<string, object (`from`, `to`, `guards`, `publish`)> | no | — | — |
| `timers` | map<string, object (`flow`, `after`)> | no | — | — |
| `workspace` | object | no | strict · req: `path` | — |

### Type Definitions (`$defs`)

| Definition | Base Type | Summary |
| :--- | :--- | :--- |
| `Identifier` | string | pattern: `^[a-zA-Z][a-zA-Z0-9_]*$` |
| `Identifiers` | array<`Identifier`> | uniqueItems |
| `HookId` | string | pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` |
| `Guards` | array<`HookId`> | uniqueItems |
| `Path` | string | pattern: `^/[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*$` |
| `Field` | object | strict · req: `type` |
| `Resource` | object | strict · req: `path`, `access`, `fields` |

### `Identifier`

- **Type:** string
- **Constraints:** pattern: `^[a-zA-Z][a-zA-Z0-9_]*$`

### `Identifiers`

- **Type:** array<`Identifier`>
- **Constraints:** uniqueItems

### `HookId`

- **Type:** string
- **Constraints:** pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`

### `Guards`

- **Type:** array<`HookId`>
- **Constraints:** uniqueItems

### `Path`

- **Type:** string
- **Constraints:** pattern: `^/[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*$`

### `Field`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `type` | enum (`string`, `number`, `integer`, `boolean`) | **yes** | — | — |
| `description` | string | no | — | — |
| `enum` | array<string> | no | minItems: 1 · uniqueItems | — |
| `minimum` | number | no | — | — |
| `maximum` | number | no | — | — |
| `minLength` | integer | no | min: 0 | — |
| `maxLength` | integer | no | min: 0 | — |

### `Resource`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `path` | `Path` | **yes** | — | — |
| `access` | const `"public"` | **yes** | — | Explicit public API exposure for the local resource profile. |
| `table` | `Identifier` | no | — | — |
| `fields` | map<string, `Field`> | **yes** | — | — |
| `required` | `Identifiers` | no | — | — |
| `state` | object | no | strict · req: `initial` | — |
| `create` | object | no | strict | — |
| `read` | object | no | strict | — |
| `search` | object | no | strict | — |
| `flows` | map<string, object (`from`, `to`, `guards`, `publish`)> | no | — | — |
| `timers` | map<string, object (`flow`, `after`)> | no | — | — |
| `workspace` | object | no | strict · req: `path` | — |

#### `Resource.fields.<key>` (`Field`)

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `type` | enum (`string`, `number`, `integer`, `boolean`) | **yes** | — | — |
| `description` | string | no | — | — |
| `enum` | array<string> | no | minItems: 1 · uniqueItems | — |
| `minimum` | number | no | — | — |
| `maximum` | number | no | — | — |
| `minLength` | integer | no | min: 0 | — |
| `maxLength` | integer | no | min: 0 | — |

#### `Resource.state`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `field` | `Identifier` | no | — | — |
| `initial` | `Identifier` | **yes** | — | — |
| `terminal` | `Identifiers` | no | — | — |

#### `Resource.create`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `operationId` | `Identifier` | no | — | — |
| `guards` | `Guards` | no | — | — |

#### `Resource.read`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `operationId` | `Identifier` | no | — | — |

#### `Resource.search`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `operationId` | `Identifier` | no | — | — |
| `filters` | `Identifiers` | no | — | — |

#### `Resource.flows.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `from` | any | **yes** | — | — |
| `to` | `Identifier` | **yes** | — | — |
| `guards` | `Guards` | no | — | — |
| `publish` | object | no | strict · req: `path` | — |

#### `Resource.flows.<key>.publish`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `path` | string | **yes** | pattern: `^[a-zA-Z0-9_-]+$` | — |
| `operationId` | `Identifier` | no | — | — |

#### `Resource.timers.<key>`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `flow` | `Identifier` | **yes** | — | — |
| `after` | string | **yes** | pattern: `^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$` | — |

#### `Resource.workspace`

| Property | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `path` | `Path` | **yes** | — | — |
| `access` | const `"public"` | no | — | Optional repetition of public resource access. By default the workspace inherits the resource access. |
| `columns` | `Identifiers` | no | — | — |
| `filters` | `Identifiers` | no | — | — |
| `actionLabels` | map<string, string> | no | — | Optional translation keys for public detail actions. By default an operation's trailing resource name is omitted from the label. |

---
