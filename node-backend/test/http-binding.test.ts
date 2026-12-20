import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FetchHttpBindingInvoker } from "../src/runtime/http-binding.js";
import { parseSpecText } from "../src/spec/parser.js";

function buildTestSpec() {
  return parseSpecText(`
openapi: 3.1.0
info: { title: RetryTest, version: 1.0.0 }
x-portloom:
  version: "1.0"
  upstreams:
    svc:
      resilience:
        timeout: PT0.5S
        retry: { maxAttempts: 3, backoff: fixed, initialDelay: PT0.01S }
  slices:
    item:
      model: { fromSchema: ItemDto }
      binding:
        http:
          upstream: svc
          ops:
            read: { method: GET, path: "/items/{id}" }
            submitWithKey: { method: POST, path: /items, idempotencyKeyFrom: id }
            submitNoKey: { method: POST, path: /items }
components:
  schemas:
    ItemDto:
      type: object
      properties:
        id: { type: string }
`);
}

describe("FetchHttpBindingInvoker retry and idempotency policy", () => {
  it("retries GET requests on transient 503 responses", async () => {
    const doc = buildTestSpec();
    const sl = doc.extension.slices.get("item")!;
    const op = sl.http!.ops.get("read")!;
    let attempts = 0;
    const invoker = new FetchHttpBindingInvoker(
      doc,
      { svc: { baseUrl: "http://stub.local" } },
      async () => {
        attempts++;
        if (attempts < 3) return new Response("unavailable", { status: 503 });
        return new Response(JSON.stringify({ id: "abc" }), { status: 200 });
      },
    );
    const res = await invoker.invoke({
      sliceName: "item",
      flowName: "read",
      binding: sl.http!,
      op,
      key: "abc",
      requestPayload: null,
      idempotencyKey: "",
      execCtx: {},
    });
    assert.equal(attempts, 3);
    assert.equal(res.found, true);
    assert.deepEqual(res.value, { id: "abc" });
  });

  it("retries POST with Idempotency-Key and never retries POST without Idempotency-Key", async () => {
    const doc = buildTestSpec();
    const sl = doc.extension.slices.get("item")!;
    const opWithKey = sl.http!.ops.get("submitWithKey")!;
    const opNoKey = sl.http!.ops.get("submitNoKey")!;

    let keyAttempts = 0;
    const seenKeys: string[] = [];
    const retryInvoker = new FetchHttpBindingInvoker(
      doc,
      { svc: { baseUrl: "http://stub.local" } },
      async (_url, init) => {
        keyAttempts++;
        const hdrs = init?.headers as Record<string, string>;
        seenKeys.push(hdrs["idempotency-key"] ?? "");
        if (keyAttempts < 2) return new Response("bad gateway", { status: 502 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    await retryInvoker.invoke({
      sliceName: "item",
      flowName: "submitWithKey",
      binding: sl.http!,
      op: opWithKey,
      key: "",
      requestPayload: { id: "ord-1" },
      idempotencyKey: "ord-1",
      execCtx: {},
    });
    assert.equal(keyAttempts, 2);
    assert.deepEqual(seenKeys, ["ord-1", "ord-1"]);

    let noKeyAttempts = 0;
    const noRetryInvoker = new FetchHttpBindingInvoker(
      doc,
      { svc: { baseUrl: "http://stub.local" } },
      async () => {
        noKeyAttempts++;
        return new Response("unavailable", { status: 503 });
      },
    );
    await assert.rejects(() =>
      noRetryInvoker.invoke({
        sliceName: "item",
        flowName: "submitNoKey",
        binding: sl.http!,
        op: opNoKey,
        key: "",
        requestPayload: { id: "ord-2" },
        idempotencyKey: "",
        execCtx: {},
      }),
    );
    assert.equal(noKeyAttempts, 1);
  });
});
