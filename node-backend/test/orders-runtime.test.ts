import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  CUST_ACME,
  DemoHttpBindingInvoker,
  ORDER_DRAFT,
  registerDemoRoutes,
  seedDemoOrders,
} from "../src/examples/orders/demo.js";
import { registerHooks } from "../src/examples/orders/generated/wiring.js";
import { moneyWireConverter } from "../src/examples/orders/money-wire-converter.js";
import { orderApprovalDecider } from "../src/examples/orders/order-approval-decider.js";
import { orderNotEmptyGuard } from "../src/examples/orders/order-not-empty-guard.js";
import { toProblemPayload } from "../src/errors/problem.js";
import { Authenticator } from "../src/httpserver/auth.js";
import { jsonResponse, listenFetchServer, PortloomHttpServer } from "../src/httpserver/server.js";
import { Engine } from "../src/runtime/executor.js";
import { HookRegistry } from "../src/runtime/hooks.js";
import { MutableControlClock } from "../src/runtime/ports.js";
import { parseSpecFile } from "../src/spec/parser.js";
import { SqlPersistenceAdapter } from "../src/sqlstore/adapter.js";
import { ensureSchema, resetTables } from "../src/sqlstore/ddl.js";
import { openDatabase } from "../src/sqlstore/dialect.js";
import {
  SqlInboxStore,
  SqlOutboxStore,
  SqlTimerStore,
  SqlUnitOfWork,
} from "../src/sqlstore/stores.js";
import { TestControlServer } from "../src/testcontrol/server.js";

const ORDERS_SPEC_PATH = resolve("../portloom-example-orders/src/main/resources/orders.openapi.yaml");

function signRs256Jwt(
  privateKeyPem: string,
  kid: string,
  claims: Record<string, unknown>,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  signer.end();
  const signature = signer.sign(privateKeyPem).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

describe("orders runtime + RS256 JWKS + test-control + demo endpoints", () => {
  it("runs full order lifecycle, timer cancellation, tenant isolation, and demo routes", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
    const privatePem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;

    const jwksServer = await listenFetchServer(
      async () => jsonResponse(200, { keys: [jwk] }),
      "127.0.0.1",
      0,
    );

    const db = openDatabase("sqlite", ":memory:");
    try {
      const doc = parseSpecFile(ORDERS_SPEC_PATH);
      await ensureSchema(db, doc);
      const hooks = new HookRegistry();
      registerHooks(hooks, { moneyWireConverter, orderNotEmptyGuard, orderApprovalDecider });
      hooks.validateAgainst(doc);

      const clock = new MutableControlClock();
      const orderAdapter = new SqlPersistenceAdapter(db, doc, doc.extension.slices.get("order")!);
      const engine = new Engine({
        document: doc,
        hooks,
        clock,
        unitOfWork: new SqlUnitOfWork(db),
        outbox: new SqlOutboxStore(db),
        inbox: new SqlInboxStore(db, () => clock.now()),
        timers: new SqlTimerStore(db),
        httpInvoker: new DemoHttpBindingInvoker(),
        persistence: new Map([["order", orderAdapter]]),
      });

      const httpServer = new PortloomHttpServer(engine, {
        security: { enabled: true, jwksUrl: `${jwksServer.baseUrl}/.well-known/jwks.json`, hmacSecret: "" },
      });
      registerDemoRoutes(httpServer);
      const ctrl = new TestControlServer(engine, clock, () => resetTables(db, doc));

      const tokenA = signRs256Jwt(privatePem, "k1", {
        sub: "00000000-0000-4000-8000-000000000001",
        tenantId: "11111111-1111-4111-8111-111111111111",
        roles: ["MANAGER"],
        scopes: ["orders:read", "orders:write", "orders:approve", "customers:read"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const tokenB = signRs256Jwt(privatePem, "k1", {
        sub: "00000000-0000-4000-8000-000000000002",
        tenantId: "22222222-2222-4222-8222-222222222222",
        roles: ["MANAGER"],
        scopes: ["orders:read", "orders:write"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });

      // Unauthenticated -> 401
      const unauth = await httpServer.fetch(
        new Request("http://local/api/orders/search", { method: "POST", body: "{}" }),
      );
      assert.equal(unauth.status, 401);
      assert.equal(unauth.headers.get("access-control-expose-headers"), "ETag");

      // Create standard order (> autoApproveLimit 5000.00 -> UNDER_REVIEW on submit)
      const createRes = await httpServer.fetch(
        new Request("http://local/api/orders", {
          method: "POST",
          headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({
            customerId: CUST_ACME,
            amount: "9900.00",
            currency: "EUR",
            lines: [{ position: 1, productId: "33333333-3333-4333-8333-333333333301", quantity: 1 }],
          }),
        }),
      );
      assert.equal(createRes.status, 201);
      assert.equal(createRes.headers.get("etag"), '"0"');
      const created = (await createRes.json()) as { id: string; _allowedFlows: string[] };
      assert.equal(created._allowedFlows.includes("submitOrder"), true);

      // Cross-tenant isolation -> 404
      const crossRes = await httpServer.fetch(
        new Request(`http://local/api/orders/${created.id}`, {
          headers: { authorization: `Bearer ${tokenB}` },
        }),
      );
      assert.equal(crossRes.status, 404);

      const badPath = await httpServer.fetch(new Request("http://local/api/orders/%ZZ", {
        headers: { authorization: `Bearer ${tokenA}` },
      }));
      assert.equal(badPath.status, 400);
      assert.equal((await badPath.json() as { errorCode: string }).errorCode, "DOMAIN_VALIDATION_FAILED");

      // An invalid version must not silently disable the optimistic lock.
      const malformed = await httpServer.fetch(
        new Request(`http://local/api/orders/${created.id}/submit`, {
          method: "POST", headers: { authorization: `Bearer ${tokenA}`, "if-match": "garbage" },
        }),
      );
      assert.equal(malformed.status, 400);
      assert.equal((await malformed.json() as { errorCode: string }).errorCode, "DOMAIN_VALIDATION_FAILED");
      const afterMalformed = await httpServer.fetch(
        new Request(`http://local/api/orders/${created.id}`, { headers: { authorization: `Bearer ${tokenA}` } }),
      );
      assert.equal(afterMalformed.headers.get("etag"), '"0"');
      assert.equal((await afterMalformed.json() as { status: string }).status, "DRAFT");
      for (const query of ["page=-1", "size=0", "size=abc"]) {
        const invalidSearch = await httpServer.fetch(new Request(`http://local/api/orders/search?${query}`, {
          method: "POST", body: "{}", headers: { authorization: `Bearer ${tokenA}` },
        }));
        assert.equal(invalidSearch.status, 400, query);
        assert.equal((await invalidSearch.json() as { errorCode: string }).errorCode, "DOMAIN_VALIDATION_FAILED");
      }
      const clampedSearch = await httpServer.fetch(new Request("http://local/api/orders/search?size=101", {
        method: "POST", body: "{}", headers: { authorization: `Bearer ${tokenA}` },
      }));
      assert.equal(clampedSearch.status, 200);
      assert.equal((await clampedSearch.json() as { size: number }).size, 100);

      // Submit order and drain outbox (triggers auto-evaluate -> UNDER_REVIEW)
      const submitRes = await httpServer.fetch(
        new Request(`http://local/api/orders/${created.id}/submit`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokenA}`, "if-match": '"0"' },
        }),
      );
      assert.equal(submitRes.status, 200);
      const drainRes = await ctrl.fetch(
        new Request("http://ctrl/__portloom/channels/drain", { method: "POST", body: "{}" }),
      );
      const drained = (await drainRes.json()) as { messages: Array<{ eventType: string }> };
      assert.equal(drained.messages.some((m) => m.eventType === "order.submitted.v1"), true);
      assert.equal(drained.messages.some((m) => m.eventType === "review.requested.v1"), true);

      // Cancel suppresses timers
      const cancelRes = await httpServer.fetch(
        new Request(`http://local/api/orders/${created.id}/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokenA}` },
        }),
      );
      assert.equal(cancelRes.status, 200);
      const advRes = await ctrl.fetch(
        new Request("http://ctrl/__portloom/clock/advance", {
          method: "POST",
          body: JSON.stringify({ duration: "PT48H" }),
        }),
      );
      const adv = (await advRes.json()) as { firedTimers: string[] };
      assert.deepEqual(adv.firedTimers, []);

      // Demo endpoints: public stays public; demo login returns 404 when security=true; composer requires Bearer JWT + scope
      const statusRes = await httpServer.fetch(
        new Request("http://local/api/public/system-status", {
          headers: { origin: "http://localhost:4200" },
        }),
      );
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.headers.get("vary"), "Origin");

      for (const loginPath of ["/api/auth/login", "/api/demo/auth/login"]) {
        const loginRes = await httpServer.fetch(
          new Request(`http://local${loginPath}`, {
            method: "POST",
            body: JSON.stringify({ email: "alex@portloom.dev", password: "secret" }),
          }),
        );
        assert.equal(loginRes.status, 404);
        assert.equal(loginRes.headers.get("content-type"), "application/problem+json");
        const loginProb = (await loginRes.json()) as { errorCode: string };
        assert.equal(loginProb.errorCode, "RESOURCE_NOT_FOUND");
      }

      const unauthComposerRes = await httpServer.fetch(
        new Request("http://local/api/composer/change-sets/search", { method: "POST", body: "{}" }),
      );
      assert.equal(unauthComposerRes.status, 401);

      const composerRes = await httpServer.fetch(
        new Request("http://local/api/composer/change-sets/search", {
          method: "POST",
          headers: { authorization: `Bearer ${tokenB}` },
          body: "{}",
        }),
      );
      assert.equal(composerRes.status, 200);
      const composerPage = (await composerRes.json()) as { items: unknown[] };
      assert.equal(composerPage.items.length, 4);

      const forbiddenPromoteRes = await httpServer.fetch(
        new Request("http://local/api/composer/change-sets/lead-statement/promote", {
          method: "POST",
          headers: { authorization: `Bearer ${tokenB}` },
          body: "{}",
        }),
      );
      assert.equal(forbiddenPromoteRes.status, 403);
      const forbiddenProb = (await forbiddenPromoteRes.json()) as { errorCode: string };
      assert.equal(forbiddenProb.errorCode, "INSUFFICIENT_SCOPE");

      // P1 Mass-assignment / tenant spoofing blocked
      const chosenId = "77777777-7777-4777-8777-777777777777";
      const spoofRes = await httpServer.fetch(
        new Request("http://local/api/orders", {
          method: "POST",
          headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({
            id: chosenId,
            tenantId: "22222222-2222-4222-8222-222222222222",
            status: "APPROVED",
            version: 99,
            customerId: CUST_ACME,
            amount: "200.00",
            currency: "EUR",
            lines: [{ position: 1, productId: "33333333-3333-4333-8333-333333333301", quantity: 1 }],
          }),
        }),
      );
      assert.equal(spoofRes.status, 201);
      const spoofCreated = (await spoofRes.json()) as { id: string; status: string };
      assert.notEqual(spoofCreated.id, chosenId);
      assert.equal(spoofCreated.status, "DRAFT");

      const bChosenRes = await httpServer.fetch(
        new Request(`http://local/api/orders/${chosenId}`, {
          headers: { authorization: `Bearer ${tokenB}` },
        }),
      );
      assert.equal(bChosenRes.status, 404);
      const bSpoofRes = await httpServer.fetch(
        new Request(`http://local/api/orders/${spoofCreated.id}`, {
          headers: { authorization: `Bearer ${tokenB}` },
        }),
      );
      assert.equal(bSpoofRes.status, 404);
      const aSpoofRes = await httpServer.fetch(
        new Request(`http://local/api/orders/${spoofCreated.id}`, {
          headers: { authorization: `Bearer ${tokenA}` },
        }),
      );
      assert.equal(aSpoofRes.status, 200);

      // P2 Missing tenantId claim rejected with 403 TENANT_CLAIM_REQUIRED
      const tokenNoTenant = signRs256Jwt(privatePem, "k1", {
        sub: "00000000-0000-4000-8000-000000000009",
        scopes: ["orders:read", "orders:write"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const noTenantRes = await httpServer.fetch(
        new Request("http://local/api/orders/search", {
          method: "POST",
          headers: { authorization: `Bearer ${tokenNoTenant}`, "content-type": "application/json" },
          body: "{}",
        }),
      );
      assert.equal(noTenantRes.status, 403);
      assert.equal(noTenantRes.headers.get("content-type"), "application/problem+json");
      const noTenantProb = (await noTenantRes.json()) as {
        type: string;
        title: string;
        errorCode: string;
      };
      assert.equal(noTenantProb.errorCode, "TENANT_CLAIM_REQUIRED");
      assert.equal(noTenantProb.type, "https://portloom.dev/problems/tenant-claim-required");
      assert.equal(noTenantProb.title, "Tenant Claim Required");

      // JWT hardening: missing exp -> 401; roles & '*' do not grant scopes -> 403
      const tokenNoExp = signRs256Jwt(privatePem, "k1", {
        sub: "00000000-0000-4000-8000-000000000001",
        tenantId: "11111111-1111-4111-8111-111111111111",
        scopes: ["orders:read"],
      });
      const noExpRes = await httpServer.fetch(
        new Request("http://local/api/orders/search", {
          method: "POST",
          headers: { authorization: `Bearer ${tokenNoExp}`, "content-type": "application/json" },
          body: "{}",
        }),
      );
      assert.equal(noExpRes.status, 401);

      const tokenWildcard = signRs256Jwt(privatePem, "k1", {
        sub: "00000000-0000-4000-8000-000000000001",
        tenantId: "11111111-1111-4111-8111-111111111111",
        roles: ["orders:read"],
        scopes: ["*"],
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const wildcardRes = await httpServer.fetch(
        new Request("http://local/api/orders/search", {
          method: "POST",
          headers: { authorization: `Bearer ${tokenWildcard}`, "content-type": "application/json" },
          body: "{}",
        }),
      );
      assert.equal(wildcardRes.status, 403);

      await seedDemoOrders(engine);
      assert.ok(await orderAdapter.readVersioned(ORDER_DRAFT));

      // Empty/null tenantId entity must not be visible or mutable by tenant-bearing actor when security=true
      const emptyTenantId = "22222222-2222-4222-8222-222222222298";
      await orderAdapter.insert({
        id: emptyTenantId,
        customerId: CUST_ACME,
        status: "DRAFT",
        tenantId: "",
        total: { amount: "100.00", currency: "EUR" },
        lines: [{ position: 1, productId: "33333333-3333-4333-8333-333333333301", quantity: 1 }],
      });
      const emptyTenantRead = await httpServer.fetch(
        new Request(`http://local/api/orders/${emptyTenantId}`, {
          headers: { authorization: `Bearer ${tokenA}` },
        }),
      );
      assert.equal(emptyTenantRead.status, 404);

      // >10 MiB Content-Length rejected with 413 PAYLOAD_TOO_LARGE
      const tooLargeRes = await httpServer.fetch(
        new Request("http://local/api/orders/search", {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenA}`,
            "content-type": "application/json",
            "content-length": String(10 * 1024 * 1024 + 1),
          },
          body: "{}",
        }),
      );
      assert.equal(tooLargeRes.status, 413);
      const tooLargeProb = (await tooLargeRes.json()) as { errorCode: string };
      assert.equal(tooLargeProb.errorCode, "PAYLOAD_TOO_LARGE");

      // 500 error sanitization never leaks internal SQL/driver details
      const sanitized500 = toProblemPayload(new Error("SELECT * FROM orders WHERE dsn=postgres://secret"));
      assert.equal(sanitized500.status, 500);
      assert.equal(sanitized500.body.errorCode, "INTERNAL_ERROR");
      assert.equal(sanitized500.body.detail, "An unexpected internal error occurred.");

      // file:// JWKS URL rejected with 401
      const badJwksAuth = new Authenticator({
        enabled: true,
        jwksUrl: "file:///etc/passwd",
        hmacSecret: "",
      });
      await assert.rejects(() =>
        badJwksAuth.authenticateScopes(
          "searchOrders",
          ["orders:read"],
          new Request("http://local/api/orders/search", {
            headers: { authorization: `Bearer ${tokenA}` },
          }),
        ),
      );
    } finally {
      await jwksServer.close();
      await db.close();
    }
  });
});
