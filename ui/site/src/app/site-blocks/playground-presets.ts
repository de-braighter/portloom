import { Component, computed, signal, type Type } from '@angular/core';
import {
  BrowserMockAdapter,
  PortloomProblemError,
  createProblemDetail,
  humanizeIdentifier,
  type OpenApiDocument,
} from '@portloom/client-core';

export interface PlaygroundPreset {
  id: 'login-mfa' | 'orders-fsm' | 'composer-studio';
  label: string;
  tagline: string;
  initialRoute: string;
  authenticated: boolean;
  actor?: {
    userId: string;
    tenantId: string;
    displayName: string;
    email: string;
    roles: string[];
    scopes: string[];
  };
  hint?: string;
  uiYaml: string;
  openApiYaml: string;
  messages: Record<string, string>;
  contentAssets: Record<string, string>;
  customBlocks: Record<string, Type<unknown>>;
  createMockAdapter: (openApi: OpenApiDocument) => BrowserMockAdapter;
}

function extractBlockedReasonsFromOpenApi(openApi: OpenApiDocument): Record<string, string> {
  const result: Record<string, string> = {};
  const root = (openApi as unknown as {
    'x-portloom'?: {
      slices?: Record<string, { flows?: Record<string, { when?: { blockedReason?: string } }> }>;
    };
  })['x-portloom'];

  const flowReason = new Map<string, string>();
  for (const [sliceName, slice] of Object.entries(root?.slices ?? {})) {
    for (const [flowName, flow] of Object.entries(slice.flows ?? {})) {
      if (flow.when?.blockedReason) {
        flowReason.set(`${sliceName}.${flowName}`, flow.when.blockedReason);
      }
    }
  }

  for (const methods of Object.values(openApi.paths ?? {})) {
    for (const op of Object.values(methods ?? {})) {
      if (!op || typeof op !== 'object') continue;
      const opObj = op as { operationId?: string; 'x-portloom'?: { flow?: string } };
      const flowRef = opObj['x-portloom']?.flow;
      if (opObj.operationId && flowRef && flowReason.has(flowRef)) {
        result[opObj.operationId] = flowReason.get(flowRef)!;
      }
    }
  }
  return result;
}

export function createPresetTranslator(messages: Record<string, string>): (key: string) => string {
  return (key: string): string => {
    if (key in messages) {
      return messages[key]!;
    }
    // Allow live YAML edits with literal titles or labels to appear verbatim
    if (key.includes(' ') || !key.includes('.')) {
      return key;
    }
    const leaf = key.split('.').pop() ?? key;
    return humanizeIdentifier(leaf);
  };
}

// --- Preset 3 Self-Contained Pure Presentation Custom Blocks ---

interface PreviewNodeDiff {
  nodeId: string;
  nodeKind: string;
  removedLine?: string;
  addedLine?: string;
  testSummary: string;
  productionStatus: string;
  conflicted: boolean;
  resolution?: 'UNRESOLVED' | 'TAKE_TEST' | 'TAKE_PRODUCTION' | 'MERGE_IN_TEST';
  forkValue?: string;
  testValue?: string;
  productionValue?: string;
}

interface PreviewChangeSet {
  id?: string;
  status?: string;
  reason?: string;
  testTarget?: string;
  productiveTarget?: string;
  forkRevision?: number;
  testRevision?: number;
  productiveRevision?: number;
  nodes?: PreviewNodeDiff[];
}

type PreviewActionFn = (actionKey: string, payload?: Record<string, unknown>) => Promise<boolean>;

@Component({
  selector: 'pl-pg-semantic-node-diff',
  standalone: true,
  inputs: ['changeSet', 'onAction'],
  template: `
    @if (cs(); as cs) {
      <section class="card shadow-sm" data-pl-custom="semantic-node-diff">
        <div class="card-header py-3 px-3">
          <h3 class="h6 fw-bold mb-1">Promote {{ cs.id }} into concept-map</h3>
          <div class="small" style="color: #94a3b8">
            {{ cs.reason }} · test {{ cs.testRevision }} vs prod {{ cs.productiveRevision }} · fork {{ cs.forkRevision }}
          </div>
        </div>
        <div class="table-responsive">
          <table class="table align-middle mb-0 small">
            <thead>
              <tr>
                <th class="ps-3">Node</th>
                <th>Test Delta</th>
                <th class="text-end pe-3">Production</th>
              </tr>
            </thead>
            <tbody>
              @for (node of cs.nodes || []; track node.nodeId) {
                <tr>
                  <td class="ps-3">
                    <div class="fw-semibold pl-jq-node-id">{{ node.nodeId }}</div>
                    <div class="small" style="color: #94a3b8">{{ node.nodeKind }}</div>
                  </td>
                  <td class="font-monospace">
                    @if (node.removedLine) {
                      <div class="pl-jq-diff-removed">{{ node.removedLine }}</div>
                    }
                    @if (node.addedLine) {
                      <div class="pl-jq-diff-added fw-semibold">{{ node.addedLine }}</div>
                    }
                    <div style="color: #94a3b8">{{ node.testSummary }}</div>
                  </td>
                  <td class="text-end pe-3">
                    <span
                      [style.color]="
                        node.conflicted && (!node.resolution || node.resolution === 'UNRESOLVED')
                          ? '#fb923c'
                          : node.resolution && node.resolution !== 'UNRESOLVED'
                            ? '#4ade80'
                            : '#94a3b8'
                      "
                      class="fw-medium"
                    >
                      {{ node.productionStatus }}
                    </span>
                  </td>
                </tr>
                @if (node.conflicted) {
                  <tr>
                    <td colspan="3" class="px-3 pb-3 pt-1 border-top-0">
                      <div class="pl-jq-subcard p-2">
                        <div class="row g-2 mb-2 font-monospace small">
                          <div class="col-md-4">
                            <div class="pl-jq-code-box p-2 h-100">
                              <div class="text-uppercase small mb-1" style="color: #94a3b8">Fork {{ cs.forkRevision }}</div>
                              <div>{{ node.forkValue }}</div>
                            </div>
                          </div>
                          <div class="col-md-4">
                            <div class="pl-jq-code-box p-2 h-100">
                              <div class="text-uppercase small mb-1" style="color: #94a3b8">Test {{ cs.testRevision }}</div>
                              <div>{{ node.testValue }}</div>
                            </div>
                          </div>
                          <div class="col-md-4">
                            <div class="pl-jq-code-box p-2 h-100">
                              <div class="text-uppercase small mb-1" style="color: #94a3b8">Prod {{ cs.productiveRevision }}</div>
                              <div style="white-space: pre-line">{{ node.productionValue }}</div>
                            </div>
                          </div>
                        </div>
                        <div class="d-flex flex-wrap align-items-center gap-2">
                          <button
                            type="button"
                            class="btn btn-sm"
                            [class.btn-primary]="node.resolution === 'TAKE_TEST'"
                            [class.btn-outline-secondary]="node.resolution !== 'TAKE_TEST'"
                            (click)="resolve(node.nodeId, 'TAKE_TEST')"
                          >
                            Take test
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            [class.btn-primary]="node.resolution === 'TAKE_PRODUCTION'"
                            [class.btn-outline-secondary]="node.resolution !== 'TAKE_PRODUCTION'"
                            (click)="resolve(node.nodeId, 'TAKE_PRODUCTION')"
                          >
                            Take production
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            [class.btn-primary]="node.resolution === 'MERGE_IN_TEST'"
                            [class.btn-outline-primary]="node.resolution !== 'MERGE_IN_TEST'"
                            (click)="resolve(node.nodeId, 'MERGE_IN_TEST')"
                          >
                            Merge in test
                          </button>
                          @if (node.resolution && node.resolution !== 'UNRESOLVED') {
                            <span class="pl-jq-chip pl-jq-chip-green ms-auto">resolved</span>
                          }
                        </div>
                      </div>
                    </td>
                  </tr>
                }
              }
            </tbody>
          </table>
        </div>
      </section>
    }
  `,
})
class PreviewSemanticNodeDiffComponent {
  protected readonly cs = signal<PreviewChangeSet | undefined>(undefined);
  onAction: PreviewActionFn | undefined;
  set changeSet(value: PreviewChangeSet | undefined) {
    this.cs.set(value);
  }
  protected resolve(nodeId: string, resolution: 'TAKE_TEST' | 'TAKE_PRODUCTION' | 'MERGE_IN_TEST'): void {
    void this.onAction?.('resolveConflict', { nodeId, resolution });
  }
}

@Component({
  selector: 'pl-pg-concept-live-preview',
  standalone: true,
  inputs: ['changeSet'],
  template: `
    @if (cs(); as cs) {
      <section class="card shadow-sm" data-pl-custom="concept-live-preview">
        <div class="card-body p-3">
          <div class="row g-2">
            <div class="col-md-6">
              <div class="small mb-1" style="color: #94a3b8">Production {{ cs.productiveRevision }}</div>
              <div class="pl-jq-subcard p-3 h-100">
                <div class="small font-monospace mb-1" style="color: #94a3b8">concept · C08</div>
                <div class="fw-bold mb-2">Graph as the only truth</div>
                <div class="d-flex flex-wrap gap-1">
                  <span class="pl-jq-chip" [class.pl-jq-chip-green]="isPromoted()">accepted</span>
                  <span class="pl-jq-chip" [class.pl-jq-chip-cyan]="isPromoted()">core</span>
                </div>
              </div>
            </div>
            <div class="col-md-6">
              <div class="small mb-1" style="color: #94a3b8">Test {{ cs.testRevision }} · preview</div>
              <div class="pl-jq-glow-card p-3 h-100">
                <div class="small font-monospace mb-1" style="color: #94a3b8">concept · C08</div>
                <div class="fw-bold mb-2">Graph as the only truth</div>
                <div class="d-flex flex-wrap gap-1">
                  <span class="pl-jq-chip pl-jq-chip-green">accepted</span>
                  <span class="pl-jq-chip pl-jq-chip-cyan">core</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    }
  `,
})
class PreviewConceptLivePreviewComponent {
  protected readonly cs = signal<PreviewChangeSet | undefined>(undefined);
  protected readonly isPromoted = computed(() => this.cs()?.status === 'PROMOTED');
  set changeSet(value: PreviewChangeSet | undefined) {
    this.cs.set(value);
  }
}

@Component({
  selector: 'pl-pg-promotion-lineage-bar',
  standalone: true,
  inputs: ['changeSet'],
  template: `
    @if (cs(); as cs) {
      <div class="card p-2" role="region" aria-label="Promotion lineage" data-pl-custom="promotion-lineage-bar">
        <div class="d-flex flex-column flex-sm-row align-items-stretch align-items-sm-center justify-content-between gap-2 small">
          <div class="pl-jq-glow-card px-3 py-2 flex-grow-1">
            <div class="fw-bold">Test</div>
            <div class="font-monospace" style="color: #94a3b8">{{ cs.testTarget }}</div>
          </div>
          <div class="text-center px-2 flex-shrink-0" style="color: #67e8f9">Judge → Promote</div>
          <div class="pl-jq-subcard px-3 py-2 flex-grow-1">
            <div class="fw-bold">Productive</div>
            <div class="font-monospace" style="color: #94a3b8">{{ cs.productiveTarget }}</div>
          </div>
        </div>
      </div>
    }
  `,
})
class PreviewPromotionLineageBarComponent {
  protected readonly cs = signal<PreviewChangeSet | undefined>(undefined);
  set changeSet(value: PreviewChangeSet | undefined) {
    this.cs.set(value);
  }
}

// --- Preset 1: Login + 2FA ---

const LOGIN_OPENAPI_YAML = `openapi: 3.1.0
info:
  title: Auth Flow Contract
  version: 1.0.0

x-portloom:
  version: "1.0"
  slices:
    authSession:
      model:
        fromSchema: LoginResponseDto
      state:
        field: step
        initial: CREDENTIALS
        terminal: [AUTHENTICATED]
      flows:
        login:
          when:
            guards: [credentials-valid]
          decide: evaluate-mfa-policy
          on:
            AUTHENTICATED:
              toState: AUTHENTICATED
              commit: none
            MFA_REQUIRED:
              toState: MFA_CHALLENGE
              commit: none
        verifyMfa:
          when:
            stateIn: [MFA_CHALLENGE]
            guards: [totp-code-valid]
          outcome:
            toState: AUTHENTICATED
            commit: none

paths:
  /api/public/system-status:
    get:
      operationId: getPublicSystemStatus
      responses:
        "200":
          description: Public status banner
          content:
            application/json:
              schema: { $ref: "#/components/schemas/SystemStatusDto" }
  /api/auth/login:
    post:
      operationId: loginWithPassword
      x-portloom: { flow: authSession.login }
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "#/components/schemas/LoginRequestDto" }
      responses:
        "200":
          description: Login step result
          content:
            application/json:
              schema: { $ref: "#/components/schemas/LoginResponseDto" }
  /api/auth/mfa/verify:
    post:
      operationId: verifyMfaCode
      x-portloom: { flow: authSession.verifyMfa }
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "#/components/schemas/VerifyMfaRequestDto" }
      responses:
        "200":
          description: Established session
          content:
            application/json:
              schema: { $ref: "#/components/schemas/AuthSessionDto" }

components:
  schemas:
    SystemStatusDto:
      type: object
      required: [maintenanceActive, bannerMessage]
      properties:
        maintenanceActive: { type: boolean }
        bannerMessage: { type: string }
    LoginRequestDto:
      type: object
      required: [email, password]
      properties:
        email: { type: string, format: email }
        password: { type: string, minLength: 4 }
    LoginResponseDto:
      type: object
      required: [step]
      properties:
        step: { type: string, enum: [AUTHENTICATED, MFA_REQUIRED] }
        token: { type: string }
    VerifyMfaRequestDto:
      type: object
      required: [code]
      properties:
        code: { type: string, pattern: "^[0-9]{6}$" }
    AuthSessionDto:
      type: object
      required: [token]
      properties:
        token: { type: string }
`;

const LOGIN_UI_YAML = `version: "1.0"
contract: ./auth.openapi.yaml
defaultRoute: /login
unauthenticatedRoute: /login

schemas:
  LoginRequestDto:
    fields:
      email: { autocomplete: username, labelKey: login.email, placeholderKey: login.emailHint }
      password: { widget: password, autocomplete: current-password, labelKey: login.password }
  VerifyMfaRequestDto:
    fields:
      code: { labelKey: login.mfaCode, placeholderKey: login.mfaHint, autocomplete: one-time-code }

pages:
  login:
    route: /login
    titleKey: login.pageTitle
    access: public
    shell: split-showcase
    states:
      initial: CREDENTIALS
      values: [CREDENTIALS, MFA_CHALLENGE, SIGNED_IN]
    load:
      systemStatus: { operationId: getPublicSystemStatus, required: false }
    blocks:
      - slot: showcase
        kind: content
        variant: hero
        titleKey: login.heroTitle
        subtitleKey: login.heroSubtitle
      - slot: showcase
        kind: content
        variant: callout
        tone: info
        textKey: login.demoNote
      - slot: main
        kind: content
        variant: callout
        tone: warning
        visibleWhen: { field: systemStatus.maintenanceActive, equals: true }
        textTemplate: "{{systemStatus.bannerMessage}}"
      - slot: main
        inStates: [CREDENTIALS]
        kind: act
        variant: inline
        operationId: loginWithPassword
        titleKey: login.heading
        submitLabelKey: login.submit
        onSuccess:
          switchOn: step
          cases:
            AUTHENTICATED:
              setState: SIGNED_IN
              toastKey: login.directOk
              toastTone: success
            MFA_REQUIRED:
              setState: MFA_CHALLENGE
      - slot: main
        inStates: [MFA_CHALLENGE]
        kind: content
        variant: callout
        tone: info
        textKey: login.mfaInstructions
      - slot: main
        inStates: [MFA_CHALLENGE]
        kind: act
        variant: inline
        operationId: verifyMfaCode
        submitLabelKey: login.verify
        onSuccess:
          setState: SIGNED_IN
          toastKey: login.mfaOk
          toastTone: success
      - slot: main
        inStates: [SIGNED_IN]
        kind: content
        variant: callout
        tone: success
        textKey: login.signedInBanner
`;

// --- Preset 2: Orders FSM + Customer Lookup + Line Items ---

const ORDERS_OPENAPI_YAML = `openapi: 3.1.0
info:
  title: Order Management API
  version: 1.0.0

x-portloom:
  version: "1.0"
  upstreams:
    customerService:
      authProfile: internal-oauth2
      resilience: { timeout: PT1.2S, retry: { maxAttempts: 3 } }
  channels:
    orderEvents: { kind: event-stream, guaranteed: outbox }
    reviewTasks: { kind: command-queue, guaranteed: outbox }
  slices:
    customer:
      model: { fromSchema: CustomerDto }
      binding:
        http:
          upstream: customerService
          ops:
            read: { operationId: getCustomer }
            search: { operationId: searchCustomers }
    order:
      templates: [crud.read, crud.search]
      model:
        fromSchema: OrderDto
      binding:
        relational:
          table: orders
          primaryKey: id
          optimisticLock: version
          children:
            lines: { table: order_lines, foreignKey: order_id, orderBy: position }
      state:
        field: status
        initial: DRAFT
        terminal: [APPROVED, REJECTED, CANCELLED, EXPIRED]
      flows:
        createDraft:
          when: { guards: [order-not-empty] }
          outcome: { toState: DRAFT, commit: insert }
        submit:
          when:
            stateIn: [DRAFT]
            blockedReason: "Only drafts can be submitted"
          outcome:
            toState: SUBMITTED
            commit: update
            emit: [{ channel: orderEvents, eventType: order.submitted.v1 }]
        managerApprove:
          when:
            stateIn: [SUBMITTED, UNDER_REVIEW]
            blockedReason: "Submit order before approval"
          outcome:
            toState: APPROVED
            commit: update
            emit: [{ channel: orderEvents, eventType: order.approved.v1 }]
        cancel:
          when: { stateIn: [DRAFT, SUBMITTED, UNDER_REVIEW] }
          outcome: { toState: CANCELLED, commit: update }
  triggers:
    messages:
      - id: auto-evaluate-order
        channel: orderEvents
        eventType: order.submitted.v1
        target: { flow: order.managerApprove, keyFrom: orderId }
    timers:
      - id: review-sla-deadline
        inStates: [UNDER_REVIEW]
        after: PT48H
        target: { flow: order.cancel }

paths:
  /api/customers/search:
    post:
      operationId: searchCustomers
      x-portloom: { flow: customer.search }
      requestBody:
        required: false
        content:
          application/json:
            schema: { $ref: "#/components/schemas/CustomerSearchFilters" }
      responses:
        "200":
          description: Customers page
          content:
            application/json:
              schema: { $ref: "#/components/schemas/CustomerSearchPageDto" }
  /api/customers/{id}:
    get:
      operationId: getCustomer
      x-portloom: { flow: customer.read }
      parameters: [{ name: id, in: path, required: true, schema: { type: string, format: uuid } }]
      responses:
        "200":
          description: Customer
          content:
            application/json:
              schema: { $ref: "#/components/schemas/CustomerDto" }
  /api/orders/search:
    post:
      operationId: searchOrders
      x-portloom: { flow: order.search }
      requestBody:
        required: false
        content:
          application/json:
            schema: { $ref: "#/components/schemas/OrderSearchFilters" }
      responses:
        "200":
          description: Orders page
          content:
            application/json:
              schema: { $ref: "#/components/schemas/OrderSearchPageDto" }
  /api/orders:
    post:
      operationId: createOrderDraft
      x-portloom: { flow: order.createDraft, includeAllowedFlows: true }
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "#/components/schemas/CreateOrderDto" }
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema: { $ref: "#/components/schemas/OrderDto" }
  /api/orders/{id}:
    get:
      operationId: getOrder
      x-portloom: { flow: order.read, includeAllowedFlows: true }
      parameters: [{ name: id, in: path, required: true, schema: { type: string, format: uuid } }]
      responses:
        "200":
          description: Order
          content:
            application/json:
              schema: { $ref: "#/components/schemas/OrderDto" }
  /api/orders/{id}/submit:
    post:
      operationId: submitOrder
      x-portloom: { flow: order.submit, includeAllowedFlows: true }
      parameters: [{ name: id, in: path, required: true, schema: { type: string, format: uuid } }]
      responses:
        "200":
          description: Submitted
          content:
            application/json:
              schema: { $ref: "#/components/schemas/OrderDto" }
  /api/orders/{id}/approve:
    post:
      operationId: managerApprove
      x-portloom: { flow: order.managerApprove, includeAllowedFlows: true }
      parameters: [{ name: id, in: path, required: true, schema: { type: string, format: uuid } }]
      responses:
        "200":
          description: Approved
          content:
            application/json:
              schema: { $ref: "#/components/schemas/OrderDto" }
  /api/orders/{id}/cancel:
    post:
      operationId: cancelOrder
      x-portloom: { flow: order.cancel, includeAllowedFlows: true }
      parameters: [{ name: id, in: path, required: true, schema: { type: string, format: uuid } }]
      responses:
        "200":
          description: Cancelled
          content:
            application/json:
              schema: { $ref: "#/components/schemas/OrderDto" }

components:
  schemas:
    CustomerDto:
      type: object
      required: [id, customerNumber, name, blocked]
      properties:
        id: { type: string, format: uuid }
        customerNumber: { type: string }
        name: { type: string }
        blocked: { type: boolean }
    CustomerSearchFilters:
      type: object
      properties:
        name: { type: string, x-portloom: { filter: { field: name, op: containsIgnoreCase } } }
    CustomerSearchPageDto:
      type: object
      required: [items, page, size, totalElements, totalPages, hasNext]
      properties:
        items: { type: array, items: { $ref: "#/components/schemas/CustomerDto" } }
        page: { type: integer }
        size: { type: integer }
        totalElements: { type: integer }
        totalPages: { type: integer }
        hasNext: { type: boolean }
    OrderLineDto:
      type: object
      required: [position, productId, quantity]
      properties:
        position: { type: integer, minimum: 1 }
        productId: { type: string }
        quantity: { type: integer, minimum: 1 }
    OrderDto:
      type: object
      required: [id, customerId, status, amount, currency, lines]
      properties:
        id: { type: string, format: uuid }
        customerId: { type: string, format: uuid }
        status: { type: string, enum: [DRAFT, SUBMITTED, UNDER_REVIEW, APPROVED, REJECTED, CANCELLED, EXPIRED] }
        amount: { type: string, format: decimal }
        currency: { type: string, minLength: 3, maxLength: 3 }
        lines: { type: array, items: { $ref: "#/components/schemas/OrderLineDto" } }
    CreateOrderDto:
      type: object
      required: [customerId, amount, currency, lines]
      properties:
        customerId: { type: string, format: uuid }
        amount: { type: string, format: decimal }
        currency: { type: string, minLength: 3, maxLength: 3 }
        lines: { type: array, minItems: 1, items: { $ref: "#/components/schemas/OrderLineDto" } }
    OrderSearchFilters:
      type: object
      properties:
        status: { type: string, enum: [DRAFT, SUBMITTED, UNDER_REVIEW, APPROVED, REJECTED, CANCELLED, EXPIRED] }
        customerId: { type: string, format: uuid, x-portloom: { filter: { field: customerId, op: eq } } }
    OrderSearchPageDto:
      type: object
      required: [items, page, size, totalElements, totalPages, hasNext]
      properties:
        items: { type: array, items: { $ref: "#/components/schemas/OrderDto" } }
        page: { type: integer }
        size: { type: integer }
        totalElements: { type: integer }
        totalPages: { type: integer }
        hasNext: { type: boolean }
`;

const ORDERS_UI_YAML = `version: "1.0"
contract: ./orders.openapi.yaml
defaultRoute: /orders
unauthenticatedRoute: /orders

navigation:
  - { labelKey: nav.orders, to: /orders }
  - { labelKey: nav.customers, to: /customers }

schemas:
  CustomerDto:
    labelTemplate: "{{customerNumber}} — {{name}}"
  OrderDto:
    labelTemplate: "Order #{{id}}"
    fields:
      customerId:
        labelKey: order.customer
        widget: lookup
        lookup: { schema: CustomerDto, searchOperationId: searchCustomers }
      amount:
        labelKey: order.amount
        widget: currency
        currencyField: currency
      currency:
        hidden: true
      status:
        labelKey: order.status
        widget: badge
        tones:
          DRAFT: neutral
          SUBMITTED: info
          UNDER_REVIEW: warning
          APPROVED: success
          REJECTED: danger
          CANCELLED: neutral
          EXPIRED: warning
      lines:
        labelKey: order.lines
        widget: sub-table
        columns: [position, productId, quantity]
  CreateOrderDto:
    fields:
      customerId:
        labelKey: order.customer
        widget: lookup
        lookup: { schema: CustomerDto, searchOperationId: searchCustomers }
      amount: { labelKey: order.amount, widget: currency, currencyField: currency }
      currency: { hidden: true }
      lines: { labelKey: order.lines, widget: sub-table, columns: [position, productId, quantity] }

workspaces:
  customers:
    basePath: /customers
    schema: CustomerDto
    searchOperationId: searchCustomers
    readOperationId: getCustomer
    columns: [customerNumber, name, blocked]
  orders:
    basePath: /orders
    schema: OrderDto
    searchOperationId: searchOrders
    readOperationId: getOrder
    createOperationId: createOrderDraft
    quickFilters: [status]
    columns: [id, customerId, amount, status]
    sections:
      - { titleKey: order.summary, columns: 2, fields: [customerId, amount, status] }
      - { titleKey: order.lines, fields: [lines] }
    flowUx:
      submitOrder: { tone: primary, labelKey: order.submit }
      managerApprove: { tone: success, labelKey: order.approve }
      cancelOrder: { tone: danger, labelKey: order.cancel, confirmKey: order.cancelConfirm, variant: button }
`;

// --- Preset 3: Composer 4-Zone Studio Workbench ---

const COMPOSER_OPENAPI_YAML = `openapi: 3.1.0
info:
  title: Composer Promotion Studio API
  version: 1.0.0

x-portloom:
  version: "1.0"
  channels:
    promotionEvents: { kind: event-stream, guaranteed: outbox }
  slices:
    changeSet:
      model: { fromSchema: ChangeSetDto }
      binding:
        document:
          collection: change_sets
          partitionKey: id
      state:
        field: status
        initial: OPEN
        terminal: [PROMOTED, DROPPED]
      flows:
        judge:
          when:
            stateIn: [CONFLICT, OPEN, READY]
            guards: [all-conflicts-resolved]
            blockedReason: "Resolve all 3-way node conflicts first"
          outcome:
            toState: READY
            commit: update
        promote:
          when:
            stateIn: [READY]
            blockedReason: "Promote waits for a green gate"
          outcome:
            toState: PROMOTED
            commit: update
            emit: [{ channel: promotionEvents, eventType: changeSet.promoted.v1 }]
        revert:
          when:
            stateIn: [CONFLICT, OPEN, READY]
          outcome:
            toState: DROPPED
            commit: update

paths:
  /api/composer/change-sets/search:
    post:
      operationId: searchChangeSets
      responses:
        "200":
          description: Change sets
          content:
            application/json:
              schema: { $ref: "#/components/schemas/ChangeSetSearchPageDto" }
  /api/composer/change-sets/{id}:
    get:
      operationId: getChangeSet
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
      responses:
        "200":
          description: Change set detail
          content:
            application/json:
              schema: { $ref: "#/components/schemas/ChangeSetDto" }
  /api/composer/change-sets/{id}/resolve:
    post:
      operationId: resolveChangeSetConflict
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "#/components/schemas/ResolveConflictRequestDto" }
      responses:
        "200":
          description: Resolved
          content:
            application/json:
              schema: { $ref: "#/components/schemas/ChangeSetDto" }
  /api/composer/change-sets/{id}/judge:
    post:
      operationId: judgeChangeSet
      x-portloom: { flow: changeSet.judge, includeAllowedFlows: true }
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
      responses:
        "200":
          description: Judged
          content:
            application/json:
              schema: { $ref: "#/components/schemas/ChangeSetDto" }
  /api/composer/change-sets/{id}/promote:
    post:
      operationId: promoteChangeSet
      x-portloom: { flow: changeSet.promote, includeAllowedFlows: true }
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
      responses:
        "200":
          description: Promoted
          content:
            application/json:
              schema: { $ref: "#/components/schemas/ChangeSetDto" }
  /api/composer/change-sets/{id}/revert:
    post:
      operationId: revertChangeSet
      x-portloom: { flow: changeSet.revert, includeAllowedFlows: true }
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
      responses:
        "200":
          description: Dropped
          content:
            application/json:
              schema: { $ref: "#/components/schemas/ChangeSetDto" }

components:
  schemas:
    GateCheckDto:
      type: object
      required: [id, label, verdict, detail]
      properties:
        id: { type: string }
        label: { type: string }
        verdict: { type: string, enum: [PASS, REFUSED, PENDING] }
        detail: { type: string }
    ChangeSetDto:
      type: object
      required: [id, status, subtitle, metaLine, testTarget, productiveTarget, forkRevision, testRevision, productiveRevision]
      properties:
        id: { type: string }
        status: { type: string, enum: [CONFLICT, OPEN, READY, PROMOTED, DROPPED] }
        subtitle: { type: string }
        metaLine: { type: string }
        reason: { type: string }
        testTarget: { type: string }
        productiveTarget: { type: string }
        forkRevision: { type: integer }
        testRevision: { type: integer }
        productiveRevision: { type: integer }
        promotionKey: { type: string }
        gateChecks: { type: array, items: { $ref: "#/components/schemas/GateCheckDto" } }
    ChangeSetSearchPageDto:
      type: object
      required: [items, page, size, totalElements, totalPages, hasNext]
      properties:
        items: { type: array, items: { $ref: "#/components/schemas/ChangeSetDto" } }
        page: { type: integer }
        size: { type: integer }
        totalElements: { type: integer }
        totalPages: { type: integer }
        hasNext: { type: boolean }
    ResolveConflictRequestDto:
      type: object
      required: [nodeId, resolution]
      properties:
        nodeId: { type: string }
        resolution: { type: string, enum: [TAKE_TEST, TAKE_PRODUCTION, MERGE_IN_TEST] }
`;

const COMPOSER_UI_YAML = `version: "1.0"
contract: ./composer.openapi.yaml
defaultRoute: /composer/panel-chips
unauthenticatedRoute: /composer/panel-chips

schemas:
  ChangeSetDto:
    labelTemplate: "{{id}}"
    fields:
      status:
        widget: badge
        tones:
          CONFLICT: danger
          OPEN: primary
          READY: success
          PROMOTED: success
          DROPPED: neutral
      forkRevision: { labelKey: composer.basis }
      promotionKey: { labelKey: composer.promotionKey }
  GateCheckDto:
    fields:
      verdict:
        widget: badge
        tones:
          PASS: success
          REFUSED: danger
          PENDING: neutral

pages:
  composer:
    route: /composer/:id
    titleKey: composer.pageTitle
    access: public
    shell: custom.studio-workbench
    load:
      activeChange:
        operationId: getChangeSet
        params: { id: "$params.id" }
    blocks:
      - slot: topbar
        kind: content
        variant: callout
        tone: info
        textTemplate: "{{activeChange.testTarget}} → {{activeChange.productiveTarget}} · {{activeChange.status}}"
      - slot: topbar
        kind: act
        variant: flow-bar
        allowedFlowsFrom: activeChange._allowedFlows
        flowUx:
          judgeChangeSet: { labelKey: composer.judge, tone: info, shortcut: Mod+J }
          promoteChangeSet: { labelKey: composer.promote, tone: primary, shortcut: Mod+Enter }
          revertChangeSet: { labelKey: composer.revert, tone: danger }
      - slot: leftRail
        kind: view
        variant: list
        titleKey: composer.changeSets
        schema: ChangeSetDto
        operationId: searchChangeSets
        columns: [id, status, subtitle, metaLine]
        selectedIdFrom: "$params.id"
        onSelect:
          navigate:
            to: /composer/:id
            params: { id: id }
      - slot: main
        kind: custom
        customHook: semantic-node-diff
        inputs: { changeSet: activeChange }
        actions:
          resolveConflict:
            operationId: resolveChangeSetConflict
            onSuccess: { effect: refresh-data, toastKey: composer.conflictResolved }
      - slot: main
        kind: custom
        customHook: concept-live-preview
        inputs: { changeSet: activeChange }
      - slot: rightGate
        kind: view
        variant: list
        titleKey: composer.gateTitle
        schema: GateCheckDto
        dataFrom: activeChange.gateChecks
        columns: [label, verdict, detail]
      - slot: rightGate
        kind: view
        variant: detail
        schema: ChangeSetDto
        dataFrom: activeChange
        sections:
          - { titleKey: composer.receiptTitle, columns: 1, fields: [forkRevision, promotionKey] }
      - slot: footer
        kind: custom
        customHook: promotion-lineage-bar
        inputs: { changeSet: activeChange }
`;

export const PLAYGROUND_PRESETS: PlaygroundPreset[] = [
  {
    id: 'login-mfa',
    label: '1. Login + 2FA',
    tagline: 'switchOn branching & local UI state machine',
    initialRoute: '/login',
    authenticated: false,
    hint: 'Try mfa@portloom.dev (code 123456) to trigger MFA_REQUIRED → MFA_CHALLENGE, or any other email for direct login.',
    uiYaml: LOGIN_UI_YAML,
    openApiYaml: LOGIN_OPENAPI_YAML,
    messages: {
      'login.pageTitle': 'Sign in',
      'login.heroTitle': 'Portloom Identity Gate',
      'login.heroSubtitle': 'Local UI state machine driven straight by Reaction.switchOn.',
      'login.demoNote': 'Try mfa@portloom.dev (password 4+ chars) to branch into MFA_CHALLENGE. Code: 123456.',
      'login.heading': 'Sign in',
      'login.submit': 'Continue',
      'login.email': 'Work email',
      'login.emailHint': 'mfa@portloom.dev or user@portloom.dev',
      'login.password': 'Password',
      'login.mfaInstructions': 'Enter the 6-digit authenticator code (demo: 123456).',
      'login.mfaCode': 'Verification code',
      'login.mfaHint': '123456',
      'login.verify': 'Verify & sign in',
      'login.directOk': 'Authenticated directly via AUTHENTICATED case!',
      'login.mfaOk': 'MFA verified — session established!',
      'login.signedInBanner': 'Session established via declarative Reaction.switchOn — edit YAML to customize titles or tones live!',
    },
    contentAssets: {},
    customBlocks: {},
    createMockAdapter: (openApi) => {
      const adapter = new BrowserMockAdapter({ openApi });
      adapter.registerHandler('getPublicSystemStatus', () => ({
        status: 200,
        data: {
          maintenanceActive: true,
          bannerMessage: 'Browser-Twin active: visibleWhen condition matched systemStatus.maintenanceActive = true.',
        },
      }));
      adapter.registerHandler('loginWithPassword', ({ request }) => {
        const body = (request.body ?? {}) as { email?: string; password?: string };
        const email = (body.email ?? '').trim().toLowerCase();
        if (!email || (body.password ?? '').length < 4) {
          throw new PortloomProblemError(
            createProblemDetail(401, 'Invalid Credentials', 'Enter an email and 4+ character password.'),
          );
        }
        if (email === 'mfa@portloom.dev') {
          return { status: 200, data: { step: 'MFA_REQUIRED' } };
        }
        return { status: 200, data: { step: 'AUTHENTICATED', token: 'demo-direct' } };
      });
      adapter.registerHandler('verifyMfaCode', ({ request }) => {
        const body = (request.body ?? {}) as { code?: string };
        if (body.code !== '123456') {
          throw new PortloomProblemError(
            createProblemDetail(400, 'Invalid MFA Code', 'Enter demo verification code 123456.', {
              fieldErrors: { code: ['Use 123456 in playground mode.'] },
            }),
          );
        }
        return { status: 200, data: { token: 'demo-mfa' } };
      });
      return adapter;
    },
  },
  {
    id: 'orders-fsm',
    label: '2. Orders FSM',
    tagline: 'Workspaces, lookup, currency, sub-table & transitions',
    initialRoute: '/orders',
    authenticated: true,
    actor: {
      userId: '99999999-9999-4999-8999-999999999901',
      tenantId: '88888888-8888-4888-8888-888888888801',
      displayName: 'Alex Mercer',
      email: 'alex@portloom.dev',
      roles: ['MANAGER'],
      scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
    },
    hint: 'Click any order row to inspect its FSM flow-bar, or edit badge tones (e.g. DRAFT: warning) in ui.portloom.yaml!',
    uiYaml: ORDERS_UI_YAML,
    openApiYaml: ORDERS_OPENAPI_YAML,
    messages: {
      'nav.orders': 'Orders',
      'nav.customers': 'Customers',
      'order.customer': 'Customer',
      'order.amount': 'Order total',
      'order.status': 'Status',
      'order.lines': 'Line items',
      'order.summary': 'Order summary',
      'order.submit': 'Submit order',
      'order.approve': 'Approve order',
      'order.cancel': 'Cancel order',
      'order.cancelConfirm': 'Cancel this order?',
      'orders.list.pageTitle': 'Orders',
      'orders.list.title': 'Orders',
      'orders.detail.pageTitle': 'Order details',
      'orders.create.title': 'New order draft',
      'orders.create.submit': 'Create draft',
      'customers.list.pageTitle': 'Customers',
      'customers.list.title': 'Customer directory',
    },
    contentAssets: {},
    customBlocks: {},
    createMockAdapter: (openApi) => {
      const reasons = extractBlockedReasonsFromOpenApi(openApi);
      return new BrowserMockAdapter({
        openApi,
        collectionByOperation: {
          searchCustomers: 'CustomerDto',
          getCustomer: 'CustomerDto',
        },
        seed: {
          CustomerDto: [
            { id: '11111111-1111-4111-8111-111111111101', customerNumber: 'CUST-1001', name: 'Acme Industrial GmbH', blocked: false },
            { id: '11111111-1111-4111-8111-111111111102', customerNumber: 'CUST-1002', name: 'Nordic Robotics AB', blocked: false },
          ],
          OrderDto: [
            {
              id: '22222222-2222-4222-8222-222222222201',
              customerId: '11111111-1111-4111-8111-111111111101',
              status: 'DRAFT',
              amount: '1490.00',
              currency: 'EUR',
              lines: [{ position: 1, productId: 'VALVE-400', quantity: 4 }],
            },
            {
              id: '22222222-2222-4222-8222-222222222202',
              customerId: '11111111-1111-4111-8111-111111111102',
              status: 'SUBMITTED',
              amount: '6400.00',
              currency: 'EUR',
              lines: [{ position: 1, productId: 'PUMP-900', quantity: 1 }],
            },
          ],
        },
        fsms: [
          {
            collection: 'OrderDto',
            stateField: 'status',
            initialState: 'DRAFT',
            terminalStates: ['APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED'],
            readOperationId: 'getOrder',
            searchOperationId: 'searchOrders',
            createOperationId: 'createOrderDraft',
            transitions: [
              {
                operationId: 'submitOrder',
                stateIn: ['DRAFT'],
                toState: 'SUBMITTED',
                blockedReason: reasons.submitOrder,
              },
              {
                operationId: 'managerApprove',
                stateIn: ['SUBMITTED', 'UNDER_REVIEW'],
                toState: 'APPROVED',
                blockedReason: reasons.managerApprove,
              },
              {
                operationId: 'cancelOrder',
                stateIn: ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW'],
                toState: 'CANCELLED',
              },
            ],
          },
        ],
      });
    },
  },
  {
    id: 'composer-studio',
    label: '3. Composer Studio',
    tagline: '4-Zone Workbench, _blockedFlows, Mod+J & 3-Way Diff',
    initialRoute: '/composer/panel-chips',
    authenticated: true,
    actor: {
      userId: '99999999-9999-4999-8999-999999999901',
      tenantId: '88888888-8888-4888-8888-888888888801',
      displayName: 'Studio Architect',
      email: 'studio@portloom.dev',
      roles: ['ADMIN'],
      scopes: ['orders:read', 'orders:write', 'orders:approve'],
    },
    hint: 'Resolve the conflict on app:explore, then press Ctrl/Cmd+J (or click Judge) to unlock Promote! Edit blockedReason in openapi.yaml to see live updates.',
    uiYaml: COMPOSER_UI_YAML,
    openApiYaml: COMPOSER_OPENAPI_YAML,
    messages: {
      'composer.pageTitle': 'Composer · Pages',
      'composer.changeSets': 'Change sets · test',
      'composer.gateTitle': 'Gate Checks',
      'composer.receiptTitle': 'Guarded Commit Plan',
      'composer.basis': 'Basis revision',
      'composer.promotionKey': 'Promotion key',
      'composer.judge': 'Judge',
      'composer.promote': 'Promote',
      'composer.revert': 'Revert…',
      'composer.conflictResolved': 'Conflict resolved — click Judge (Mod+J) to verify the gate!',
    },
    contentAssets: {},
    customBlocks: {
      'semantic-node-diff': PreviewSemanticNodeDiffComponent,
      'concept-live-preview': PreviewConceptLivePreviewComponent,
      'promotion-lineage-bar': PreviewPromotionLineageBarComponent,
    },
    createMockAdapter: (openApi) => {
      const reasons = extractBlockedReasonsFromOpenApi(openApi);
      const judgeBlocked = reasons.judgeChangeSet ?? 'Resolve all 3-way node conflicts first';
      const promoteBlocked = reasons.promoteChangeSet ?? 'Promote waits for a green gate';

      const adapter = new BrowserMockAdapter({
        openApi,
        seed: {
          ChangeSetDto: [
            {
              id: 'panel-chips',
              status: 'CONFLICT',
              subtitle: 'Chips in tone · sdlc:D-212',
              metaLine: '3 nodes · fork 128',
              reason: 'Reason sdlc:D-212 "Chips show their tone"',
              testTarget: 'concept-map-test@57',
              productiveTarget: 'concept-map@134',
              forkRevision: 128,
              testRevision: 57,
              productiveRevision: 134,
              promotionKey: 'promote.panel-chips.57',
              nodes: [
                {
                  nodeId: 'skin:jacquard',
                  nodeKind: 'token role',
                  removedLine: '--j-ok: step(green,6)',
                  addedLine: '--j-ok: step(green,5)',
                  testSummary: '1 token updated',
                  productionStatus: 'equal to fork',
                  conflicted: false,
                },
                {
                  nodeId: 'app:explore',
                  nodeKind: 'page',
                  addedLine: 'uses markup:node-fields for #panel',
                  testSummary: 'slot binding updated',
                  productionStatus: 'changed at 133',
                  conflicted: true,
                  resolution: 'UNRESOLVED',
                  forkValue: '#panel → node-fields-v5',
                  testValue: '#panel → node-fields',
                  productionValue: '#panel → node-fields-v5\n#head → node-head',
                },
              ],
              gateChecks: [
                { id: 'scenarios', label: 'Scenarios 14/14', verdict: 'PASS', detail: 'explore + long-titles' },
                { id: 'dry-run', label: 'Dry run on prod', verdict: 'REFUSED', detail: 'app:explore moved at 133' },
              ],
            },
            {
              id: 'lead-statement',
              status: 'OPEN',
              subtitle: 'Statement as lead · sdlc:I-88',
              metaLine: '1 node · fork 131',
              reason: 'Reason sdlc:I-88 "Lead typography"',
              testTarget: 'concept-map-test@58',
              productiveTarget: 'concept-map@134',
              forkRevision: 131,
              testRevision: 58,
              productiveRevision: 134,
              promotionKey: 'promote.lead-statement.58',
              nodes: [
                {
                  nodeId: 'markup:lead-statement',
                  nodeKind: 'component',
                  addedLine: 'font-size: var(--j-lead-lg)',
                  testSummary: '+1 row · 0 removed',
                  productionStatus: 'equal to fork',
                  conflicted: false,
                },
              ],
              gateChecks: [
                { id: 'scenarios', label: 'Scenarios 14/14', verdict: 'PASS', detail: 'all passing' },
                { id: 'dry-run', label: 'Dry run on prod', verdict: 'PENDING', detail: 'press Mod+J to verify' },
              ],
            },
          ],
        },
        fsms: [
          {
            collection: 'ChangeSetDto',
            stateField: 'status',
            initialState: 'OPEN',
            terminalStates: ['PROMOTED', 'DROPPED'],
            readOperationId: 'getChangeSet',
            searchOperationId: 'searchChangeSets',
            transitions: [
              {
                operationId: 'judgeChangeSet',
                stateIn: ['CONFLICT', 'OPEN', 'READY'],
                toState: 'READY',
                blockedReason: judgeBlocked,
                guard: (record) => {
                  const nodes = (record.nodes ?? []) as Array<Record<string, unknown>>;
                  const unresolved = nodes.some(
                    (n) => n.conflicted && (!n.resolution || n.resolution === 'UNRESOLVED'),
                  );
                  return unresolved ? judgeBlocked : undefined;
                },
                mutate: (record) => ({
                  ...record,
                  gateChecks: ((record.gateChecks ?? []) as Array<Record<string, unknown>>).map((c) =>
                    c.id === 'dry-run' ? { ...c, verdict: 'PASS', detail: 'clean merge verified' } : c,
                  ),
                }),
              },
              {
                operationId: 'promoteChangeSet',
                stateIn: ['READY'],
                toState: 'PROMOTED',
                blockedReason: promoteBlocked,
                mutate: (record) => {
                  const nextProd = Number(record.productiveRevision ?? 134) + 1;
                  return {
                    ...record,
                    productiveRevision: nextProd,
                    productiveTarget: `concept-map@${nextProd}`,
                  };
                },
              },
              {
                operationId: 'revertChangeSet',
                stateIn: ['CONFLICT', 'OPEN', 'READY'],
                toState: 'DROPPED',
              },
            ],
          },
        ],
      });

      adapter.registerHandler('resolveChangeSetConflict', ({ request, adapter: mock }) => {
        const id = request.pathParams?.id;
        const body = (request.body ?? {}) as { nodeId?: string; resolution?: string };
        const row = mock.getCollection('ChangeSetDto').find((r) => String(r.data.id) === String(id));
        if (!row) {
          throw new PortloomProblemError(createProblemDetail(404, 'Not Found', `Change set '${String(id)}' not found.`));
        }
        const nodes = ((row.data.nodes ?? []) as Array<Record<string, unknown>>).map((n) =>
          n.nodeId === body.nodeId
            ? { ...n, resolution: body.resolution, productionStatus: `resolved (${body.resolution?.toLowerCase().replace(/_/g, ' ')})` }
            : n,
        );
        const anyUnresolved = nodes.some((n) => n.conflicted && (!n.resolution || n.resolution === 'UNRESOLVED'));
        row.data = { ...row.data, nodes, status: anyUnresolved ? 'CONFLICT' : 'OPEN' };
        row.version += 1;
        return {
          status: 200,
          data: {
            ...row.data,
            _allowedFlows: anyUnresolved ? [] : ['judgeChangeSet', 'revertChangeSet'],
            _blockedFlows: {
              ...(anyUnresolved ? { judgeChangeSet: judgeBlocked } : {}),
              promoteChangeSet: promoteBlocked,
            },
          },
        };
      });

      return adapter;
    },
  },
];
