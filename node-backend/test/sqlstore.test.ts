import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { isErrorCode } from "../src/errors/problem.js";
import { parseSpecFile } from "../src/spec/parser.js";
import { SqlPersistenceAdapter } from "../src/sqlstore/adapter.js";
import { ensureSchema, resetTables } from "../src/sqlstore/ddl.js";
import { openDatabase } from "../src/sqlstore/dialect.js";
import { SqlInboxStore, SqlOutboxStore, SqlTimerStore } from "../src/sqlstore/stores.js";

const ORDERS_SPEC_PATH = resolve("../portloom-example-orders/src/main/resources/orders.openapi.yaml");

describe("sqlstore on node:sqlite", () => {
  it("persists flattened money, 1:N lines, optimistic locking, EXISTS filter, and rejects unsafe sort", async () => {
    const doc = parseSpecFile(ORDERS_SPEC_PATH);
    const db = openDatabase("sqlite", ":memory:");
    try {
      await ensureSchema(db, doc);
      const orderSlice = doc.extension.slices.get("order")!;
      const adapter = new SqlPersistenceAdapter(db, doc, orderSlice);

      const id = "22222222-2222-4222-8222-222222222299";
      const productId = "33333333-3333-4333-8333-333333333301";
      await adapter.insert({
        id,
        customerId: "11111111-1111-4111-8111-111111111101",
        status: "DRAFT",
        tenantId: "11111111-1111-4111-8111-111111111111",
        total: { amount: "1490.00", currency: "EUR" },
        lines: [{ position: 1, productId, quantity: 2 }],
      });

      const rawRows = await db.query("SELECT total_amount, total_currency FROM orders WHERE id = ?", [id]);
      assert.equal(rawRows[0]?.total_amount, "1490.00");
      assert.equal(rawRows[0]?.total_currency, "EUR");

      const read = await adapter.readVersioned(id);
      assert.ok(read);
      assert.equal(read.version, 0);
      assert.equal((read.value.total as { amount: string }).amount, "1490.00");
      assert.equal((read.value.lines as unknown[]).length, 1);

      const updated = await adapter.updateVersioned({ ...read.value, status: "SUBMITTED" }, 0);
      assert.equal(updated.version, 1);

      await assert.rejects(
        () => adapter.updateVersioned({ ...read.value, status: "CANCELLED" }, 0),
        (err) => isErrorCode(err, "OPTIMISTIC_LOCK_CONFLICT"),
      );

      const searchPage = await adapter.search({
        filters: [{ field: "lines.productId", op: "eq", value: productId }],
        page: 0,
        size: 10,
        sort: [{ field: "id", direction: "DESC" }],
      });
      assert.equal(searchPage.totalElements, 1);

      const likeEscapedMiss = await adapter.search({
        filters: [{ field: "status", op: "containsIgnoreCase", value: "s%d" }],
        page: 0,
        size: 10,
        sort: [],
      });
      assert.equal(likeEscapedMiss.totalElements, 0);

      const likeEscapedHit = await adapter.search({
        filters: [{ field: "status", op: "containsIgnoreCase", value: "mit" }],
        page: 0,
        size: 10,
        sort: [],
      });
      assert.equal(likeEscapedHit.totalElements, 1);

      await assert.rejects(
        () =>
          adapter.search({
            filters: [],
            page: 0,
            size: 10,
            sort: [{ field: "id; DROP TABLE orders--", direction: "ASC" }],
          }),
        (err) => isErrorCode(err, "DOMAIN_VALIDATION_FAILED"),
      );

      const inbox = new SqlInboxStore(db);
      assert.equal(await inbox.markIfAbsent("sub-1", "evt-1"), true);
      assert.equal(await inbox.markIfAbsent("sub-1", "evt-1"), false);

      const outbox = new SqlOutboxStore(db);
      const now = new Date("2026-01-01T12:00:00.000Z");
      await outbox.append({
        eventId: "e-1",
        channel: "orderEvents",
        eventType: "order.submitted.v1",
        orderingKey: id,
        correlationId: "c-1",
        traceparent: "",
        occurredAt: now,
        payload: { orderId: id, status: "SUBMITTED" },
      });
      assert.equal((await outbox.pending()).length, 1);
      await outbox.markPublished("e-1");
      assert.equal((await outbox.pending()).length, 0);

      const timers = new SqlTimerStore(db);
      await timers.arm({
        timerId: "t-1",
        sliceName: "order",
        aggregateId: id,
        timerName: "review-reminder",
        flowName: "sendReviewReminder",
        inStates: ["UNDER_REVIEW"],
        dueAt: now,
        repeatEveryMs: 86_400_000,
        hasRepeat: true,
        maxOccurrences: 1,
        occurrencesFired: 0,
        cancelled: false,
        completed: false,
      });
      assert.equal((await timers.findDue(now)).length, 1);

      await resetTables(db, doc);
      assert.equal((await outbox.allEvents()).length, 0);
      assert.equal((await timers.findDue(now)).length, 0);
      assert.equal(await adapter.readVersioned(id), null);
    } finally {
      await db.close();
    }
  });
});
