## How does the MFA demo login work?

Use email `mfa@portloom.dev` with any password of at least 4 characters. The `loginWithPassword` operation responds with `step: MFA_REQUIRED`, which transitions the `/login` page state machine from `CREDENTIALS` to `MFA_CHALLENGE`. Enter `123456` to establish your session.

## Why are some order actions hidden or disabled?

Action buttons are rendered dynamically from each order's `_allowedFlows` array returned by the backend (or computed by `BrowserMockAdapter`). Terminal states like `APPROVED` or `CANCELLED` return no outgoing flows.

## How are customer names resolved inside the orders table?

The global `schemas.CustomerDto.labelTemplate` (`{{customerNumber}} – {{name}}`) and `schemas.OrderDto.fields.customerId.lookup` hint apply automatically in tables, detail cards, and create-order autocomplete fields.
