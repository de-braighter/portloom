## Getting Started

Use this portal to browse customer master records, create order drafts with validated line items, and advance orders through their contract-governed lifecycle.

### Order Lifecycle

- **DRAFT:** Editable starting state. You may submit the order for evaluation or cancel it.
- **SUBMITTED:** Sent into review. Managers can approve directly or cancel if requirements change.
- **UNDER_REVIEW:** Flagged for manual verification. Approve once credit checks clear, or cancel.
- **APPROVED / REJECTED / CANCELLED / EXPIRED:** Terminal lifecycle states with no outgoing actions.

### Connecting to the Java Backend

By default the app launches in **Browser-Twin** mode using `BrowserMockAdapter`. Append `?transport=http&apiBaseUrl=http://localhost:8080` to switch seamlessly to `HttpTransportAdapter` with `ETag`/`If-Match` optimistic locking and SSE live refresh.
