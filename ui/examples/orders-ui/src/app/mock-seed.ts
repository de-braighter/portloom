import {
  BrowserMockAdapter,
  PortloomProblemError,
  createProblemDetail,
  type OpenApiDocument,
} from '@portloom/client-core';

export const DEMO_IDS = {
  custAcme: '11111111-1111-4111-8111-111111111101',
  custNordic: '11111111-1111-4111-8111-111111111102',
  custHelvetia: '11111111-1111-4111-8111-111111111103',
  orderDraft: '22222222-2222-4222-8222-222222222201',
  orderSubmitted: '22222222-2222-4222-8222-222222222202',
  orderReview: '22222222-2222-4222-8222-222222222203',
  orderApproved: '22222222-2222-4222-8222-222222222204',
  prodValve: '33333333-3333-4333-8333-333333333301',
  prodSensor: '33333333-3333-4333-8333-333333333302',
  prodPump: '33333333-3333-4333-8333-333333333303',
} as const;

export const DEMO_SEED = {
  CustomerDto: [
    {
      id: DEMO_IDS.custAcme,
      customerNumber: 'CUST-1001',
      name: 'Acme Industrial GmbH',
      blocked: false,
      autoApproveLimit: '5000.00',
    },
    {
      id: DEMO_IDS.custNordic,
      customerNumber: 'CUST-1002',
      name: 'Nordic Robotics AB',
      blocked: false,
      autoApproveLimit: '12500.00',
    },
    {
      id: DEMO_IDS.custHelvetia,
      customerNumber: 'CUST-1003',
      name: 'Helvetia Precision AG',
      blocked: true,
      autoApproveLimit: '0.00',
    },
  ],
  OrderDto: [
    {
      id: DEMO_IDS.orderDraft,
      customerId: DEMO_IDS.custAcme,
      status: 'DRAFT',
      amount: '1490.00',
      currency: 'EUR',
      lines: [
        { position: 1, productId: DEMO_IDS.prodValve, quantity: 4 },
        { position: 2, productId: DEMO_IDS.prodSensor, quantity: 2 },
      ],
    },
    {
      id: DEMO_IDS.orderSubmitted,
      customerId: DEMO_IDS.custNordic,
      status: 'SUBMITTED',
      amount: '6400.00',
      currency: 'EUR',
      lines: [{ position: 1, productId: DEMO_IDS.prodPump, quantity: 1 }],
    },
    {
      id: DEMO_IDS.orderReview,
      customerId: DEMO_IDS.custHelvetia,
      status: 'UNDER_REVIEW',
      amount: '18200.00',
      currency: 'CHF',
      lines: [{ position: 1, productId: DEMO_IDS.prodPump, quantity: 3 }],
    },
    {
      id: DEMO_IDS.orderApproved,
      customerId: DEMO_IDS.custAcme,
      status: 'APPROVED',
      amount: '820.50',
      currency: 'EUR',
      lines: [{ position: 1, productId: DEMO_IDS.prodSensor, quantity: 5 }],
    },
  ],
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
      writeSummary: '3 nodes, values of test 57',
      unchangedNodes: 'skin:jacquard, markup:node-fields, app:explore',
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
          nodeId: 'markup:node-fields',
          nodeKind: 'component',
          addedLine: 'class: tone-{item.tone} on chip',
          testSummary: '+1 row · 0 removed',
          productionStatus: 'equal to fork',
          conflicted: false,
        },
        {
          nodeId: 'app:explore',
          nodeKind: 'page',
          addedLine: 'uses markup:node-fields for #panel',
          testSummary: 'slot binding updated',
          productionStatus: 'changed at 133 by stibos',
          conflicted: true,
          resolution: 'UNRESOLVED',
          forkValue: '#panel → node-fields-v5',
          testValue: '#panel → node-fields',
          productionValue: '#panel → node-fields-v5\n#head → node-head',
        },
      ],
      gateChecks: [
        {
          id: 'scenarios',
          label: 'Scenarios 14 of 14 green',
          verdict: 'PASS',
          detail: 'vocabulary explore, context long-titles',
        },
        {
          id: 'rules',
          label: 'Rules 0 violations',
          verdict: 'PASS',
          detail: 'cascade, contrast 4.8:1, apps 0.10.0',
        },
        {
          id: 'dry-run',
          label: 'Dry run on production',
          verdict: 'REFUSED',
          detail: 'unchanged app:explore moved at 133',
        },
      ],
    },
    {
      id: 'lead-statement',
      status: 'OPEN',
      subtitle: 'Statement as lead · sdlc:I-88',
      metaLine: '1 node · fork 131',
      reason: 'Reason sdlc:I-88 "Promote lead summary typography"',
      testTarget: 'concept-map-test@58',
      productiveTarget: 'concept-map@134',
      forkRevision: 131,
      testRevision: 58,
      productiveRevision: 134,
      writeSummary: '1 node, values of test 58',
      unchangedNodes: 'markup:lead-statement',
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
        { id: 'scenarios', label: 'Scenarios 14 of 14 green', verdict: 'PASS', detail: 'all suites passing' },
        { id: 'rules', label: 'Rules 0 violations', verdict: 'PASS', detail: 'contrast 5.2:1' },
        { id: 'dry-run', label: 'Dry run on production', verdict: 'PENDING', detail: 'press Ctrl+J (Judge) to verify' },
      ],
    },
    {
      id: 'jacquard-base',
      status: 'PROMOTED',
      subtitle: 'One shared skin · sdlc:D-205',
      metaLine: '2 nodes · into 127',
      reason: 'Reason sdlc:D-205 "Unify jacquard base tokens"',
      testTarget: 'concept-map-test@51',
      productiveTarget: 'concept-map@127',
      forkRevision: 125,
      testRevision: 51,
      productiveRevision: 127,
      writeSummary: '2 nodes promoted into 127',
      unchangedNodes: 'skin:jacquard, skin:tokens',
      promotionKey: 'promote.jacquard-base.51',
      nodes: [
        {
          nodeId: 'skin:jacquard',
          nodeKind: 'token role',
          addedLine: '--j-surface: slate-950',
          testSummary: 'promoted at 127',
          productionStatus: 'promoted',
          conflicted: false,
        },
      ],
      gateChecks: [
        { id: 'scenarios', label: 'Scenarios 14 of 14 green', verdict: 'PASS', detail: 'verified at 127' },
        { id: 'rules', label: 'Rules 0 violations', verdict: 'PASS', detail: 'clean' },
        { id: 'dry-run', label: 'Dry run on production', verdict: 'PASS', detail: 'committed as 127' },
      ],
    },
    {
      id: 'chip-shadow',
      status: 'DROPPED',
      subtitle: 'Literal shadow refused',
      metaLine: '1 node',
      reason: 'Dropped experiment: literal box-shadow violated token rule',
      testTarget: 'concept-map-test@49',
      productiveTarget: 'concept-map@134',
      forkRevision: 124,
      testRevision: 49,
      productiveRevision: 134,
      writeSummary: 'dropped (0 writes)',
      unchangedNodes: 'skin:chip-shadow',
      promotionKey: 'promote.chip-shadow.49',
      nodes: [],
      gateChecks: [
        { id: 'rules', label: 'Rules 1 violation', verdict: 'REFUSED', detail: 'literal shadow token prohibited' },
      ],
    },
  ],
};

export interface OrdersMockOptions {
  maintenanceActive?: boolean;
  bannerMessage?: string;
}

export function createOrdersMockAdapter(
  openApi: OpenApiDocument,
  options: OrdersMockOptions = {},
): BrowserMockAdapter {
  const maintenanceActive = options.maintenanceActive ?? true;
  const bannerMessage =
    options.bannerMessage ??
    'Scheduled Browser-Twin demo window: changes stay in local browser storage.';

  const adapter = new BrowserMockAdapter({
    openApi,
    seed: DEMO_SEED,
    storage:
      typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined,
    storageKey: 'portloom.orders.mock.v1',
    collectionByOperation: {
      searchCustomers: 'CustomerDto',
      getCustomer: 'CustomerDto',
    },
    fsms: [
      {
        collection: 'OrderDto',
        stateField: 'status',
        initialState: 'DRAFT',
        readOperationId: 'getOrder',
        searchOperationId: 'searchOrders',
        createOperationId: 'createOrderDraft',
        createGuard: (input) => {
          const lines = input.lines;
          if (!Array.isArray(lines) || lines.length === 0) {
            return 'An order must contain at least one line item.';
          }
          return undefined;
        },
        transitions: [
          { operationId: 'submitOrder', stateIn: ['DRAFT'], toState: 'SUBMITTED' },
          { operationId: 'managerApprove', stateIn: ['SUBMITTED', 'UNDER_REVIEW'], toState: 'APPROVED' },
          { operationId: 'cancelOrder', stateIn: ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW'], toState: 'CANCELLED' },
        ],
      },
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
            guard: (record) => {
              const nodes = (record.nodes ?? []) as Array<Record<string, unknown>>;
              const unresolved = nodes.some(
                (n) => n.conflicted && (!n.resolution || n.resolution === 'UNRESOLVED'),
              );
              return unresolved ? 'Resolve all 3-way node conflicts before judging the gate.' : undefined;
            },
            mutate: (record) => {
              const checks = ((record.gateChecks ?? []) as Array<Record<string, unknown>>).map((c) =>
                c.id === 'dry-run'
                  ? { ...c, verdict: 'PASS', detail: 'clean merge against production verified' }
                  : c,
              );
              return { ...record, gateChecks: checks };
            },
          },
          {
            operationId: 'promoteChangeSet',
            stateIn: ['READY'],
            toState: 'PROMOTED',
            blockedReason: 'Promote waits for a green gate',
            mutate: (record) => {
              const nextProd = Number(record.productiveRevision ?? 134) + 1;
              return {
                ...record,
                productiveRevision: nextProd,
                productiveTarget: `concept-map@${nextProd}`,
                metaLine: `${(record.nodes as unknown[] | undefined)?.length ?? 0} nodes · into ${nextProd}`,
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

  adapter.registerHandler('getPublicSystemStatus', () => ({
    status: 200,
    data: {
      maintenanceActive,
      bannerMessage,
    },
  }));

  let pendingMfaEmail: string | undefined;

  adapter.registerHandler('loginWithPassword', ({ request }) => {
    const body = (request.body ?? {}) as { email?: string; password?: string };
    const email = (body.email ?? '').trim().toLowerCase();
    if (!email || (body.password ?? '').length < 4) {
      throw new PortloomProblemError(
        createProblemDetail(401, 'Invalid Credentials', 'Please check your email and password.', {
          errorCode: 'INVALID_CREDENTIALS',
        }),
      );
    }

    if (email === 'mfa@portloom.dev') {
      pendingMfaEmail = email;
      return {
        status: 200,
        data: {
          step: 'MFA_REQUIRED',
          mfaChallengeId: 'challenge-demo-001',
        },
      };
    }

    return {
      status: 200,
      data: {
        step: 'AUTHENTICATED',
        token: 'demo-jwt-direct',
        actor: {
          userId: '99999999-9999-4999-8999-999999999901',
          tenantId: '88888888-8888-4888-8888-888888888801',
          email,
          displayName: 'Alex Mercer',
          roles: ['MANAGER'],
          scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
        },
      },
    };
  });

  adapter.registerHandler('verifyMfaCode', ({ request }) => {
    const body = (request.body ?? {}) as { code?: string };
    if (body.code !== '123456') {
      throw new PortloomProblemError(
        createProblemDetail(400, 'Invalid MFA Code', 'Enter demo verification code 123456.', {
          errorCode: 'INVALID_MFA_CODE',
          fieldErrors: { code: ['Verification code must be 123456 in demo mode.'] },
        }),
      );
    }
    return {
      status: 200,
      data: {
        token: 'demo-jwt-mfa',
        actor: {
          userId: '99999999-9999-4999-8999-999999999902',
          tenantId: '88888888-8888-4888-8888-888888888801',
          email: pendingMfaEmail ?? 'mfa@portloom.dev',
          displayName: 'Jordan Vance (MFA)',
          roles: ['MANAGER'],
          scopes: ['orders:read', 'orders:write', 'orders:approve', 'customers:read'],
        },
      },
    };
  });

  adapter.registerHandler('submitSupportQuestion', () => ({
    status: 201,
    data: {
      ticketId: `SUP-${Math.floor(1000 + Math.random() * 9000)}`,
      receivedAt: new Date().toISOString(),
    },
  }));

  adapter.registerHandler('resolveChangeSetConflict', ({ request, adapter: mock }) => {
    const id = request.pathParams?.id;
    const body = (request.body ?? {}) as { nodeId?: string; resolution?: string };
    const row = mock.getCollection('ChangeSetDto').find((r) => String(r.data.id) === String(id));
    if (!row) {
      throw new PortloomProblemError(
        createProblemDetail(404, 'Not Found', `Change set '${String(id)}' not found.`),
      );
    }
    const nodes = ((row.data.nodes ?? []) as Array<Record<string, unknown>>).map((n) =>
      n.nodeId === body.nodeId
        ? {
            ...n,
            resolution: body.resolution,
            productionStatus: `resolved (${body.resolution?.toLowerCase().replace(/_/g, ' ')})`,
          }
        : n,
    );
    const anyUnresolved = nodes.some(
      (n) => n.conflicted && (!n.resolution || n.resolution === 'UNRESOLVED'),
    );
    row.data = {
      ...row.data,
      nodes,
      status: anyUnresolved ? 'CONFLICT' : 'OPEN',
    };
    row.version += 1;
    return {
      status: 200,
      data: {
        ...row.data,
        _allowedFlows: anyUnresolved ? [] : ['judgeChangeSet', 'revertChangeSet'],
        _blockedFlows: {
          ...(anyUnresolved ? { judgeChangeSet: 'Resolve all 3-way node conflicts before judging the gate.' } : {}),
          promoteChangeSet: 'Promote waits for a green gate',
        },
      },
      etag: `"${row.version}"`,
    };
  });

  adapter.registerHandler('pullFromProductive', ({ adapter: mock }) => {
    const rows = mock.getCollection('ChangeSetDto');
    let synced = 0;
    for (const r of rows) {
      if (r.data.status === 'OPEN' || r.data.status === 'CONFLICT') {
        synced += 1;
      }
    }
    return {
      status: 200,
      data: { productiveRevision: 134, syncedCount: synced },
    };
  });

  return adapter;
}
