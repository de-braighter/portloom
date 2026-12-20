# Resource profile compiler

A resource profile is a compact authoring macro for public relational resources. The deterministic compiler emits ordinary OpenAPI 3.1 plus `x-portloom` 1.0 and UI 1.0 manifests. The existing runtimes consume these generated contracts.

```yaml
version: '1.0'
title: Consultations
resources:
  appointment:
    path: /api/appointments
    fields:
      subject: {type: string, minLength: 1}
      priority: {type: string, enum: [LOW, HIGH]}
    state: {initial: BOOKED, terminal: [FINISHED, CANCELLED]}
    create: {guards: [eligible-customer]}
    read: {}
    search: {filters: [status, priority]}
    flows:
      finishAppointment: {from: [BOOKED], to: FINISHED, publish: {path: finish}}
      expire: {from: [BOOKED], to: CANCELLED}
    timers:
      booking-expiry: {flow: expire, after: PT24H}
    workspace:
      path: /appointments
      access: public
      columns: [subject, priority, status]
      filters: [status, priority]
```

`id`, `version`, and the state field are generated or reserved. All authored fields are required unless the resource supplies a `required` array. The table defaults to the API path's final segment, with hyphens converted to underscores. Set `table` explicitly when necessary.

Create, read, and search endpoints are emitted only when the corresponding profile member exists. Operation IDs default to `create<resource>`, `get<resource>`, and `search<path-segment>`. An explicit `operationId` overrides the default. A transition is externally callable only when it declares `publish.path`.

The lifecycle compiler derives the state enumeration and timer states from the authored transitions. It rejects unreachable or non-terminal dead-end states. Guard implementations remain separate and register by `HookId`.

Workspace profiles require both read and search operations. Their quick filters must refer to declared enum search filters. Resource fields and public transitions supply the labels, record screens, and action configuration.

Detail action labels omit the trailing resource name when present. For example, `finishAppointment` becomes `appointment.action.finish`. Set `workspace.actionLabels` to map specific published operation IDs to translation keys when a different label is needed.

## Compile

From `resource-profile`:

```sh
npm ci
npm test
node cli.mjs example.profile.yaml generated
```

The output directory contains `openapi.json` and `ui.json`. The compiler checks the profile, generated backend extensions, and UI contract against the canonical schemas. Runtime validators check execution semantics when the generated contracts are loaded.

```js
import { compileResourceProfile, compileProfileFile } from '@portloom/resource-profile';

const { openapi, ui } = compileResourceProfile(profile);
await compileProfileFile('example.profile.yaml', 'generated');
```

The profile supports scalar relational fields, optional state machines, relative timers, and public workspaces. Use the canonical contracts when a resource requires custom bindings, authenticated operations, nested storage, custom UI blocks, or full control over HTTP operation schemas.
