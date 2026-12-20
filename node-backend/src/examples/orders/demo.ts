import { randomUUID } from "node:crypto";
import type { JsonRecord, SearchRequest, SearchResponse, Versioned } from "../../core/types.js";
import {
  createFieldValidationError,
  createNotFoundError,
  createProblemResponse,
  ProblemError,
} from "../../errors/problem.js";
import { jsonResponse, type PortloomHttpServer } from "../../httpserver/server.js";
import type { Engine } from "../../runtime/executor.js";
import { isRecord } from "../../runtime/mapper.js";
import type { HttpBindingInvoker, HttpBindingResult } from "../../runtime/ports.js";

export const CUST_ACME = "11111111-1111-4111-8111-111111111101";
export const CUST_NORDIC = "11111111-1111-4111-8111-111111111102";
export const CUST_HELVETIA = "11111111-1111-4111-8111-111111111103";

export const ORDER_DRAFT = "22222222-2222-4222-8222-222222222201";
export const ORDER_SUBMITTED = "22222222-2222-4222-8222-222222222202";
export const ORDER_REVIEW = "22222222-2222-4222-8222-222222222203";
export const ORDER_APPROVED = "22222222-2222-4222-8222-222222222204";

export const PROD_VALVE = "33333333-3333-4333-8333-333333333301";
export const PROD_SENSOR = "33333333-3333-4333-8333-333333333302";
export const PROD_PUMP = "33333333-3333-4333-8333-333333333303";

export const DEMO_TENANT = "88888888-8888-4888-8888-888888888801";

/**
 * In-memory customer and scoring responses for standalone demo mode.
 */
export class DemoHttpBindingInvoker implements HttpBindingInvoker {
  private readonly customers = new Map<string, JsonRecord>([
    [
      CUST_ACME,
      {
        id: CUST_ACME,
        customerNumber: "CUST-1001",
        name: "Acme Industrial GmbH",
        blocked: false,
        autoApproveLimit: "5000.00",
      },
    ],
    [
      CUST_NORDIC,
      {
        id: CUST_NORDIC,
        customerNumber: "CUST-1002",
        name: "Nordic Robotics AB",
        blocked: false,
        autoApproveLimit: "12500.00",
      },
    ],
    [
      CUST_HELVETIA,
      {
        id: CUST_HELVETIA,
        customerNumber: "CUST-1003",
        name: "Helvetia Precision AG",
        blocked: true,
        autoApproveLimit: "0.00",
      },
    ],
  ]);

  public async invoke(params: {
    sliceName: string;
    flowName: string;
    key: string;
    requestPayload: unknown;
  }): Promise<HttpBindingResult> {
    if (params.sliceName === "customer" && params.flowName === "read") {
      const customer = this.customers.get(params.key);
      return customer ? { found: true, value: customer } : { found: false, value: null };
    }
    if (params.sliceName === "customer" && params.flowName === "search") {
      const req = (params.requestPayload ?? { filters: [], page: 0, size: 20, sort: [] }) as SearchRequest;
      const matched: Versioned[] = [];
      for (const customer of this.customers.values()) {
        if (matchesDemoCustomer(customer, req.filters)) {
          matched.push({ value: customer, version: 0 });
        }
      }
      matched.sort((a, b) =>
        String(a.value.customerNumber).localeCompare(String(b.value.customerNumber)),
      );
      const size = req.size > 0 ? req.size : 20;
      const start = Math.min(req.page * size, matched.length);
      const end = Math.min(start + size, matched.length);
      const response: SearchResponse = {
        items: matched.slice(start, end),
        page: req.page,
        size,
        totalElements: matched.length,
      };
      return { found: true, value: response };
    }
    if (params.sliceName === "scoring" && params.flowName === "creditCheck") {
      return { found: true, value: { solvent: true } };
    }
    return { found: false, value: null };
  }
}

function matchesDemoCustomer(customer: JsonRecord, filters: SearchRequest["filters"]): boolean {
  for (const filter of filters) {
    if (filter.field === "name") {
      if (!String(customer.name).toLowerCase().includes(String(filter.value).toLowerCase())) {
        return false;
      }
    } else if (filter.field === "blocked") {
      const want = String(filter.value).toLowerCase() === "true";
      if (Boolean(customer.blocked) !== want) {
        return false;
      }
    } else if (filter.field === "customerNumber") {
      if (String(customer.customerNumber) !== String(filter.value)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Inserts the 4 demo orders matching OrdersApplication.java / go/examples/orders/demo.go
 * when running outside test-control mode.
 */
export async function seedDemoOrders(engine: Engine): Promise<void> {
  const port = engine.persistence.get("order");
  if (!port) return;
  if (await port.readVersioned(ORDER_DRAFT)) return;
  const seeds: JsonRecord[] = [
    {
      id: ORDER_DRAFT,
      customerId: CUST_ACME,
      status: "DRAFT",
      tenantId: DEMO_TENANT,
      total: { amount: "1490.00", currency: "EUR" },
      lines: [
        { position: 1, productId: PROD_VALVE, quantity: 4 },
        { position: 2, productId: PROD_SENSOR, quantity: 2 },
      ],
    },
    {
      id: ORDER_SUBMITTED,
      customerId: CUST_NORDIC,
      status: "SUBMITTED",
      tenantId: DEMO_TENANT,
      total: { amount: "6400.00", currency: "EUR" },
      lines: [{ position: 1, productId: PROD_PUMP, quantity: 1 }],
    },
    {
      id: ORDER_REVIEW,
      customerId: CUST_HELVETIA,
      status: "UNDER_REVIEW",
      tenantId: DEMO_TENANT,
      total: { amount: "18200.00", currency: "CHF" },
      lines: [{ position: 1, productId: PROD_PUMP, quantity: 3 }],
    },
    {
      id: ORDER_APPROVED,
      customerId: CUST_ACME,
      status: "APPROVED",
      tenantId: DEMO_TENANT,
      total: { amount: "820.50", currency: "EUR" },
      lines: [{ position: 1, productId: PROD_SENSOR, quantity: 5 }],
    },
  ];
  for (const seed of seeds) {
    await port.insert(seed);
  }
}

export interface DemoRoutesOptions {
  demoAuth?: boolean;
}

/**
 * Mounts demo auth (when allowed), system-status, support-questions, and secured composer routes
 * mirroring go/examples/orders/demo.go so all UIs (?transport=http) work live against Node.js.
 */
export function registerDemoRoutes(server: PortloomHttpServer, opts: DemoRoutesOptions = {}): void {
  let pendingMfaEmail = "";
  const allowDemoAuth = !server.securityEnabled || Boolean(opts.demoAuth);

  server.registerRoute("GET", "/api/public/system-status", () =>
    jsonResponse(200, {
      maintenanceActive: false,
      bannerMessage: "Connected to Portloom Node.js 24 backend.",
    }),
  );

  if (allowDemoAuth) {
    const handleLogin = async (request: Request): Promise<Response> => {
      const body = await readJsonObject(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || password.length < 4) {
        return createProblemResponse(
          new ProblemError({
            status: 401,
            title: "Invalid Credentials",
            errorCode: "INVALID_CREDENTIALS",
            detail: "Please check your email and password.",
          }),
        );
      }
      if (email === "mfa@portloom.dev") {
        pendingMfaEmail = email;
        return jsonResponse(200, {
          step: "MFA_REQUIRED",
          mfaChallengeId: "challenge-demo-001",
        });
      }
      return jsonResponse(200, {
        step: "AUTHENTICATED",
        token: "demo-jwt-direct",
        actor: {
          userId: "99999999-9999-4999-8999-999999999901",
          tenantId: DEMO_TENANT,
          email,
          displayName: "Alex Mercer",
          roles: ["MANAGER"],
          scopes: ["orders:read", "orders:write", "orders:approve", "customers:read"],
        },
      });
    };

    const handleMfaVerify = async (request: Request): Promise<Response> => {
      const body = await readJsonObject(request);
      if (body.code !== "123456") {
        throw createFieldValidationError(
          "auth",
          "code",
          "Verification code must be 123456 in demo mode.",
        );
      }
      return jsonResponse(200, {
        token: "demo-jwt-mfa",
        actor: {
          userId: "99999999-9999-4999-8999-999999999902",
          tenantId: DEMO_TENANT,
          email: pendingMfaEmail || "mfa@portloom.dev",
          displayName: "Jordan Vance (MFA)",
          roles: ["MANAGER"],
          scopes: ["orders:read", "orders:write", "orders:approve", "customers:read"],
        },
      });
    };

    server.registerRoute("POST", "/api/auth/login", handleLogin);
    server.registerRoute("POST", "/api/demo/auth/login", handleLogin);
    server.registerRoute("POST", "/api/auth/mfa/verify", handleMfaVerify);
    server.registerRoute("POST", "/api/demo/auth/mfa/verify", handleMfaVerify);
  }

  server.registerRoute("POST", "/api/public/support-questions", () => {
    const suffix = randomUUID().slice(0, 4).toUpperCase();
    return jsonResponse(201, {
      ticketId: `SUP-${suffix}`,
      receivedAt: new Date().toISOString(),
    });
  });

  registerComposerRoutes(server);
}

interface ChangeSetNode {
  nodeId: string;
  nodeKind: string;
  removedLine?: string;
  addedLine?: string;
  testSummary: string;
  productionStatus: string;
  conflicted: boolean;
  resolution?: string;
  forkValue?: string;
  testValue?: string;
  productionValue?: string;
}

interface GateCheck {
  id: string;
  label: string;
  verdict: string;
  detail: string;
}

interface ChangeSetRecord {
  id: string;
  status: string;
  subtitle: string;
  metaLine: string;
  reason: string;
  testTarget: string;
  productiveTarget: string;
  forkRevision: number;
  testRevision: number;
  productiveRevision: number;
  writeSummary: string;
  unchangedNodes: string;
  promotionKey: string;
  nodes: ChangeSetNode[];
  gateChecks: GateCheck[];
}

function registerComposerRoutes(server: PortloomHttpServer): void {
  const changeSets = seedChangeSets();
  const order = ["panel-chips", "lead-statement", "jacquard-base", "chip-shadow"];
  const versions = new Map<string, number>(order.map((id) => [id, 1]));

  const okWithEtag = (id: string, cs: ChangeSetRecord): Response =>
    jsonResponse(200, decorateChangeSet(cs), { etag: `"${versions.get(id) ?? 1}"` });

  const requireChangeSet = (id: string): ChangeSetRecord => {
    const cs = changeSets.get(id);
    if (!cs) throw createNotFoundError("ChangeSet", id);
    return cs;
  };

  server.registerRoute("POST", "/api/composer/change-sets/search", async (req) => {
    await server.authenticateScopes("searchChangeSets", ["orders:read"], req);
    const items = order
      .map((id) => changeSets.get(id))
      .filter((cs): cs is ChangeSetRecord => cs !== undefined)
      .map(decorateChangeSet);
    return jsonResponse(200, {
      items,
      page: 0,
      size: 20,
      totalElements: items.length,
      totalPages: 1,
      hasNext: false,
    });
  });

  server.registerRoute("GET", "/api/composer/change-sets/{id}", async (req, params) => {
    await server.authenticateScopes("getChangeSet", ["orders:read"], req);
    const id = params.id ?? "";
    return okWithEtag(id, requireChangeSet(id));
  });

  server.registerRoute("POST", "/api/composer/change-sets/{id}/resolve-conflict", async (req, params) => {
    await server.authenticateScopes("resolveChangeSetConflict", ["orders:write"], req);
    const id = params.id ?? "";
    const cs = requireChangeSet(id);
    const body = await readJsonObject(req);
    const nodeId = typeof body.nodeId === "string" ? body.nodeId : "";
    const resolution =
      typeof body.resolution === "string" && body.resolution ? body.resolution : "MERGE_IN_TEST";

    let anyUnresolved = false;
    for (const node of cs.nodes) {
      if (node.nodeId === nodeId) {
        node.resolution = resolution;
        node.productionStatus = `resolved (${resolution.toLowerCase().replaceAll("_", " ")})`;
      }
      const res = node.resolution || "UNRESOLVED";
      if (node.conflicted && res === "UNRESOLVED") {
        anyUnresolved = true;
      }
    }
    cs.status = anyUnresolved ? "CONFLICT" : "OPEN";
    versions.set(id, (versions.get(id) ?? 1) + 1);
    return okWithEtag(id, cs);
  });

  server.registerRoute("POST", "/api/composer/change-sets/{id}/judge", async (req, params) => {
    await server.authenticateScopes("judgeChangeSet", ["orders:write"], req);
    const id = params.id ?? "";
    const cs = requireChangeSet(id);
    if (hasUnresolvedConflict(cs)) {
      return createProblemResponse(
        new ProblemError({
          status: 400,
          title: "Domain Validation Failed",
          errorCode: "DOMAIN_VALIDATION_FAILED",
          detail: "Resolve all 3-way node conflicts before judging the gate.",
        }),
      );
    }
    for (const check of cs.gateChecks) {
      if (check.id === "dry-run") {
        check.verdict = "PASS";
        check.detail = "clean merge against production verified";
      }
    }
    cs.status = "READY";
    versions.set(id, (versions.get(id) ?? 1) + 1);
    return okWithEtag(id, cs);
  });

  server.registerRoute("POST", "/api/composer/change-sets/{id}/promote", async (req, params) => {
    await server.authenticateScopes("promoteChangeSet", ["orders:approve"], req);
    const id = params.id ?? "";
    const cs = requireChangeSet(id);
    if (cs.status !== "READY") {
      return createProblemResponse(
        new ProblemError({
          status: 409,
          title: "Invalid State Transition",
          errorCode: "INVALID_STATE_TRANSITION",
          detail: "Promote waits for a green gate",
        }),
      );
    }
    const nextProd = cs.productiveRevision + 1;
    cs.productiveRevision = nextProd;
    cs.productiveTarget = `concept-map@${nextProd}`;
    cs.metaLine = `${cs.nodes.length} nodes · into ${nextProd}`;
    cs.status = "PROMOTED";
    versions.set(id, (versions.get(id) ?? 1) + 1);
    return okWithEtag(id, cs);
  });

  server.registerRoute("POST", "/api/composer/change-sets/{id}/revert", async (req, params) => {
    await server.authenticateScopes("revertChangeSet", ["orders:write"], req);
    const id = params.id ?? "";
    const cs = requireChangeSet(id);
    cs.status = "DROPPED";
    versions.set(id, (versions.get(id) ?? 1) + 1);
    return okWithEtag(id, cs);
  });

  server.registerRoute("POST", "/api/composer/pull-productive", async (req) => {
    await server.authenticateScopes("pullFromProductive", ["orders:write"], req);
    let syncedCount = 0;
    for (const cs of changeSets.values()) {
      if (cs.status === "OPEN" || cs.status === "CONFLICT") {
        syncedCount++;
      }
    }
    return jsonResponse(200, { productiveRevision: 134, syncedCount });
  });
}

function decorateChangeSet(raw: ChangeSetRecord): Record<string, unknown> {
  const allowed: string[] = [];
  const blocked: Record<string, string> = {};
  if (raw.status !== "PROMOTED" && raw.status !== "DROPPED") {
    if (hasUnresolvedConflict(raw)) {
      blocked.judgeChangeSet = "Resolve all 3-way node conflicts before judging the gate.";
    } else {
      allowed.push("judgeChangeSet");
    }
    if (raw.status === "READY") {
      allowed.push("promoteChangeSet");
    } else {
      blocked.promoteChangeSet = "Promote waits for a green gate";
    }
    allowed.push("revertChangeSet");
  }
  return {
    ...raw,
    _allowedFlows: allowed,
    _blockedFlows: blocked,
  };
}

function hasUnresolvedConflict(cs: ChangeSetRecord): boolean {
  return cs.nodes.some(
    (node) => node.conflicted && (node.resolution || "UNRESOLVED") === "UNRESOLVED",
  );
}

function seedChangeSets(): Map<string, ChangeSetRecord> {
  return new Map<string, ChangeSetRecord>([
    [
      "panel-chips",
      {
        id: "panel-chips",
        status: "CONFLICT",
        subtitle: "Chips in tone · sdlc:D-212",
        metaLine: "3 nodes · fork 128",
        reason: 'Reason sdlc:D-212 "Chips show their tone"',
        testTarget: "concept-map-test@57",
        productiveTarget: "concept-map@134",
        forkRevision: 128,
        testRevision: 57,
        productiveRevision: 134,
        writeSummary: "3 nodes, values of test 57",
        unchangedNodes: "skin:jacquard, markup:node-fields, app:explore",
        promotionKey: "promote.panel-chips.57",
        nodes: [
          {
            nodeId: "skin:jacquard",
            nodeKind: "token role",
            removedLine: "--j-ok: step(green,6)",
            addedLine: "--j-ok: step(green,5)",
            testSummary: "1 token updated",
            productionStatus: "equal to fork",
            conflicted: false,
          },
          {
            nodeId: "markup:node-fields",
            nodeKind: "component",
            addedLine: "class: tone-{item.tone} on chip",
            testSummary: "+1 row · 0 removed",
            productionStatus: "equal to fork",
            conflicted: false,
          },
          {
            nodeId: "app:explore",
            nodeKind: "page",
            addedLine: "uses markup:node-fields for #panel",
            testSummary: "slot binding updated",
            productionStatus: "changed at 133 by stibos",
            conflicted: true,
            resolution: "UNRESOLVED",
            forkValue: "#panel → node-fields-v5",
            testValue: "#panel → node-fields",
            productionValue: "#panel → node-fields-v5\n#head → node-head",
          },
        ],
        gateChecks: [
          { id: "scenarios", label: "Scenarios 14 of 14 green", verdict: "PASS", detail: "vocabulary explore, context long-titles" },
          { id: "rules", label: "Rules 0 violations", verdict: "PASS", detail: "cascade, contrast 4.8:1, apps 0.10.0" },
          { id: "dry-run", label: "Dry run on production", verdict: "REFUSED", detail: "unchanged app:explore moved at 133" },
        ],
      },
    ],
    [
      "lead-statement",
      {
        id: "lead-statement",
        status: "OPEN",
        subtitle: "Statement as lead · sdlc:I-88",
        metaLine: "1 node · fork 131",
        reason: 'Reason sdlc:I-88 "Promote lead summary typography"',
        testTarget: "concept-map-test@58",
        productiveTarget: "concept-map@134",
        forkRevision: 131,
        testRevision: 58,
        productiveRevision: 134,
        writeSummary: "1 node, values of test 58",
        unchangedNodes: "markup:lead-statement",
        promotionKey: "promote.lead-statement.58",
        nodes: [
          {
            nodeId: "markup:lead-statement",
            nodeKind: "component",
            addedLine: "font-size: var(--j-lead-lg)",
            testSummary: "+1 row · 0 removed",
            productionStatus: "equal to fork",
            conflicted: false,
          },
        ],
        gateChecks: [
          { id: "scenarios", label: "Scenarios 14 of 14 green", verdict: "PASS", detail: "all suites passing" },
          { id: "rules", label: "Rules 0 violations", verdict: "PASS", detail: "contrast 5.2:1" },
          { id: "dry-run", label: "Dry run on production", verdict: "PENDING", detail: "press Ctrl+J (Judge) to verify" },
        ],
      },
    ],
    [
      "jacquard-base",
      {
        id: "jacquard-base",
        status: "PROMOTED",
        subtitle: "One shared skin · sdlc:D-205",
        metaLine: "2 nodes · into 127",
        reason: 'Reason sdlc:D-205 "Unify jacquard base tokens"',
        testTarget: "concept-map-test@51",
        productiveTarget: "concept-map@127",
        forkRevision: 125,
        testRevision: 51,
        productiveRevision: 127,
        writeSummary: "2 nodes promoted into 127",
        unchangedNodes: "skin:jacquard, skin:tokens",
        promotionKey: "promote.jacquard-base.51",
        nodes: [
          {
            nodeId: "skin:jacquard",
            nodeKind: "token role",
            addedLine: "--j-surface: slate-950",
            testSummary: "promoted at 127",
            productionStatus: "promoted",
            conflicted: false,
          },
        ],
        gateChecks: [
          { id: "scenarios", label: "Scenarios 14 of 14 green", verdict: "PASS", detail: "verified at 127" },
          { id: "rules", label: "Rules 0 violations", verdict: "PASS", detail: "clean" },
          { id: "dry-run", label: "Dry run on production", verdict: "PASS", detail: "committed as 127" },
        ],
      },
    ],
    [
      "chip-shadow",
      {
        id: "chip-shadow",
        status: "DROPPED",
        subtitle: "Literal shadow refused",
        metaLine: "1 node",
        reason: "Dropped experiment: literal box-shadow violated token rule",
        testTarget: "concept-map-test@49",
        productiveTarget: "concept-map@134",
        forkRevision: 124,
        testRevision: 49,
        productiveRevision: 134,
        writeSummary: "dropped (0 writes)",
        unchangedNodes: "skin:chip-shadow",
        promotionKey: "promote.chip-shadow.49",
        nodes: [],
        gateChecks: [
          { id: "rules", label: "Rules 1 violation", verdict: "REFUSED", detail: "literal shadow token prohibited" },
        ],
      },
    ],
  ]);
}

async function readJsonObject(request: Request): Promise<JsonRecord> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
