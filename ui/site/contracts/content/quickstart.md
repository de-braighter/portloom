> From an empty directory to a schema-verified, polyglot contract, pure delta hooks, a live UI, and black-box E2E verification in five minutes.

## 1. Connect IDE JSON Schema Validation

Portloom ships canonical runtime and verification contracts and a resource-profile authoring schema at `https://portloom.de-braighter.cloud/schemas/v1/`.

- `x-portloom.schema.json` — Backend extension inside OpenAPI 3.1
- `ui-portloom.schema.json` — Consumer & UI manifest (`ui.portloom.yaml`)
- `e2e-portloom.schema.json` — API E2E witness manifest (`e2e.portloom.yaml`)
- `ui-e2e-portloom.schema.json` — Browser & Full-Stack UI E2E manifest (`ui-e2e.portloom.yaml`)
- `resource-profile.schema.json` — Compact authoring macro that compiles into existing backend and UI contracts.

Add the following to `.vscode/settings.json` (or configure the matching URLs in IntelliJ IDEA under **Languages & Frameworks → Schemas and DTDs → JSON Schema Mappings**):

```json
{
  "yaml.schemas": {
    "https://portloom.de-braighter.cloud/schemas/v1/ui-portloom.schema.json": "*.ui.portloom.yaml",
    "https://portloom.de-braighter.cloud/schemas/v1/e2e-portloom.schema.json": "*.e2e.portloom.yaml",
    "https://portloom.de-braighter.cloud/schemas/v1/ui-e2e-portloom.schema.json": "*.ui-e2e.portloom.yaml",
    "https://portloom.de-braighter.cloud/schemas/v1/resource-profile.schema.json": "*.resource-profile.yaml"
  }
}
```

> [!TIP]
> Give any AI coding assistant a single URL — `https://portloom.de-braighter.cloud/llms-full.txt` — and it immediately has the complete 4+4+Witness specification, working examples, and normative schemas.

---

## 2. Declare `orders.openapi.yaml` with `x-portloom`

Start with one OpenAPI 3.1 contract defining your portable types, storage binding, finite state machine flows, and non-HTTP triggers. Every business rule is referenced by a `kebab-case` `HookId`:

```yaml
openapi: 3.1.0
info:
  title: Order Management API
  version: 1.0.0

x-portloom:
  version: "1.0"
  types:
    Money:
      type: object
      required: [amount, currency]
      properties:
        amount: { type: string, format: decimal }
        currency: { type: string, minLength: 3, maxLength: 3 }
  channels:
    orderEvents: { kind: event-stream, guaranteed: outbox }
  slices:
    order:
      templates: [crud.read, crud.search]
      model:
        fromSchema: OrderDto
        exclude: [amount, currency]
        addFields:
          total: { $ref: "#/x-portloom/types/Money" }
        map:
          total: { fields: [amount, currency], converterHook: money-wire-converter }
      binding:
        relational:
          table: orders
          primaryKey: id
          optimisticLock: version
      state:
        field: status
        initial: DRAFT
        terminal: [APPROVED, REJECTED, CANCELLED]
      flows:
        submit:
          when: { stateIn: [DRAFT] }
          outcome:
            toState: SUBMITTED
            commit: update
            emit: [{ channel: orderEvents, eventType: order.submitted.v1 }]
        approve:
          when:
            stateIn: [SUBMITTED]
            guards: [order-within-limit]
            blockedReason: "Order must be submitted first"
          outcome:
            toState: APPROVED
            commit: update

paths:
  /api/orders/{id}:
    get:
      operationId: getOrder
      x-portloom: { flow: order.read, includeAllowedFlows: true }
      parameters:
        - { name: id, in: path, required: true, schema: { type: string, format: uuid } }
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema: { $ref: "#/components/schemas/OrderDto" }
```

---

## 3. Implement Only the Pure Delta Hooks

Portloom owns HTTP routing, validation, server-owned field protection, ETag optimistic locking, transactional outbox dispatch, timers, and `_allowedFlows` / `_blockedFlows` projection. Your domain delta stays completely framework-free (and in Spring Boot applications is wired separately via a `@Bean` configuration class):

```java
// Java 21 — pure framework-free generated @FunctionalInterface from "guards: [order-within-limit]"
// (Register in Spring Boot via @Bean("order-within-limit") in your adapter @Configuration)
public final class OrderWithinLimitGuard implements OrderGuard {
    @Override
    public Optional<String> check(Order order, Actor actor) {
        return order.total().amount().compareTo(new BigDecimal("10000")) <= 0
            ? Optional.empty()
            : Optional.of("Orders above 10,000 require manager approval.");
    }
}
```

```go
// Go 1.26 — exact same HookId, zero framework dependencies
package domain

import "math/big"

func OrderWithinLimit(order Order, actor Actor) (string, bool) {
    limit, _, _ := big.ParseFloat("10000.00", 10, 128, big.ToNearestEven)
    amount, _, err := big.ParseFloat(order.Total.Amount, 10, 128, big.ToNearestEven)
    if err != nil || amount.Cmp(limit) > 0 {
        return "Orders above 10,000 require manager approval.", false
    }
    return "", true
}
```

---

## 4. Declare `orders.ui.portloom.yaml`

Bind global schema presentation hints once, compose free pages from the four block kinds (`content`, `view`, `act`, `custom`), and expand master-detail CRUD via `workspaces`:

```yaml
version: "1.0"
contract: ./orders.openapi.yaml
defaultRoute: /orders
unauthenticatedRoute: /login

navigation:
  - { labelKey: nav.orders, to: /orders, requiredScope: orders:read }

schemas:
  OrderDto:
    labelTemplate: "Order #{{id}}"
    fields:
      amount: { widget: currency, currencyField: currency }
      currency: { hidden: true }
      status:
        widget: badge
        tones:
          DRAFT: neutral
          SUBMITTED: info
          APPROVED: success
          REJECTED: danger
          CANCELLED: neutral

workspaces:
  orders:
    basePath: /orders
    schema: OrderDto
    requiredScope: orders:read
    searchOperationId: searchOrders
    readOperationId: getOrder
    quickFilters: [status]
    columns: [id, amount, status]
    flowUx:
      submitOrder: { tone: primary, shortcut: Mod+Enter }
      approveOrder: { tone: success }
```

Bootstrap in Angular 19, React 19, or Vue 3 using `@portloom/client-core` — start with `BrowserMockAdapter` (zero backend required!) and flip one query parameter (`?transport=http&apiBaseUrl=http://127.0.0.1:8080`) when connecting to Java 21, Go, Rust, Python, or Node.js.

---

## 5. Verify with `orders.e2e.portloom.yaml`

Supply only the opaque witness data for your `HookId`s and actors. The Portloom black-box runner synthesizes negative boundary tests, cross-tenant isolation, FSM transitions, outbox assertions, and timer expirations automatically:

```yaml
version: "1.0"
contract: ./orders.openapi.yaml

actors:
  buyer:
    tenantId: "88888888-8888-4888-8888-888888888801"
    scopes: [orders:read, orders:write]
  otherTenant:
    tenantId: "77777777-7777-4777-7777-777777777702"
    scopes: [orders:read, orders:write]

witnesses:
  defaultActor: buyer
  isolationActor: otherTenant
  guards:
    order-within-limit:
      pass: { input: { amount: "450.00", currency: "EUR" }, expect: { status: 200, state: APPROVED } }
      fail: { input: { amount: "25000.00", currency: "EUR" }, expect: { status: 400 } }
```

Build the workspace packages (including `@portloom/client-core` and `@portloom/ui-codegen`), run contract codegen, typecheck, and execute the Chromium UI-E2E suite:

```bash
npm run build
npm run typecheck
npm test
```

> [!NOTE]
> Use the interactive **Live YAML Playground** on the [Showroom](/) to edit `ui.portloom.yaml` and `openapi.yaml` in real time and watch validation diagnostics, the live rendered preview, state-machine topology, and synthesized E2E matrix update instantaneously.
