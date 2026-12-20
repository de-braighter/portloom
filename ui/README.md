# Portloom UI & Consumer Workspace (`ui/`)

Framework- and design-system-neutral **4-primitive** consumer workspace for Portloom (`ui.portloom.yaml` v1.0 paired with OpenAPI 3.1 `x-portloom` v1.0).

## Packages

| Package | Role |
| :--- | :--- |
| `@portloom/client-core` | Zero-UI-dependency manifest parser, cross-contract validator (`ui.portloom.yaml` vs `openapi.yaml`), deterministic `WorkspaceMacro` desugarer, synchronous CSP-safe JSON Schema validator, RFC 9457 `ProblemDetail` field-error binder, driver-neutral `FilterExpression` engine, `PortloomClient`, `HttpTransportAdapter` (ETag/`If-Match` + `_allowedFlows` + SSE), and `BrowserMockAdapter` (in-memory/storage Browser-Twin). |
| `@portloom/ui-codegen` | Library & CLI (`portloom-ui-codegen`) generating strict TypeScript DTO models (`models.ts`), typed `OperationDescriptors` (`operations.ts`), and custom hook / I18n key unions (`hooks.ts`). |
| `@portloom/angular` | Headless Angular 19+ (Signals + Reactive Forms) kernel providing the 12-slot `WIDGET_KIT` DI port token, `<pl-page>`, `<pl-block>` (`content | view | act | custom`), declarative `Reaction` runner (`switchOn` branching), and `buildPortloomRoutes`. |
| `@portloom/angular-bootstrap` | Lean, zero-JS-dependency reference `WidgetKit` styled purely with **Bootstrap 5 CSS** (`bootstrap/dist/css/bootstrap.min.css` only — no `ng-bootstrap`, no `@angular/cdk`, no Bootstrap JS) + native HTML5 `<dialog>`. |
| `@portloom/example-orders-ui` | Reference app consuming `contracts/orders.openapi.yaml`, `contracts/orders.ui.portloom.yaml`, and localized Markdown assets (`/login`, `/help`, `/customers`, `/orders`). |

## Contracts & Schemas

- Shared Draft 2020-12 JSON Schemas live at `../schemas/v1/ui-portloom.schema.json` (14 `$defs`) and `../schemas/v1/x-portloom.schema.json` (17 `$defs`).
- Demo accounts in Browser-Twin mode:
  - Direct login: `admin@portloom.dev` / `demo`
  - Step-up MFA login: `mfa@portloom.dev` / `demo` (6-digit code: `123456`)
- Switch to live Java backend: append `?transport=http&apiBaseUrl=http://localhost:8080` (or set `VITE_PORTLOOM_TRANSPORT=http`).

## Commands

```bash
npm install
npm run build
npm test
npm run dev --workspace=@portloom/example-orders-ui
```
