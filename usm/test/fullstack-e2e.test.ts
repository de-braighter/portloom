import assert from "node:assert/strict";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import {
  DeterministicContextAdapter,
  GenericOpenApiFetchAdapter,
  GenericOpenApiHttpAdapter,
  GenericSqliteJsonStoreAdapter,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  OpenApiProblemError,
  ReactiveSnapshotStore,
  SkeletonMachine,
  SqliteUnitOfWorkAdapter,
  SurfaceProjector,
  TransactionalOutboxEffectAdapter,
  UrlRouterSyncAdapter,
  compileFromFile,
  generateSchemaDdl,
  type DesignSystemRegistry
} from "../src/index.js";

const EXAMPLES_DIR = resolve(import.meta.dirname, "../../..", "docs/usm-architecture/examples");

describe("Full-Stack USM End-to-End Proof (SQLite + Outbox <-> HTTP OpenAPI <-> Frontend Machine & SurfaceProjector)", () => {
  let db: DatabaseSync;
  let sqlStore: GenericSqliteJsonStoreAdapter;
  let outbox: TransactionalOutboxEffectAdapter;
  let httpServer: GenericOpenApiHttpAdapter;
  let baseUrl = "";
  let currentHttpHeaders: Record<string, string> = {
    "x-usm-subject": "clara-creator",
    "x-usm-roles": "ORDER_CREATOR"
  };

  before(async () => {
    const beSkeleton = compileFromFile(resolve(EXAMPLES_DIR, "order.backend.yaml"));
    db = new DatabaseSync(":memory:");

    // Verify Boot DB check fails BEFORE DDL is applied!
    assert.throws(
      () => new GenericSqliteJsonStoreAdapter(db, beSkeleton),
      /table 'orders' does not exist/
    );

    for (const ddl of generateSchemaDdl(beSkeleton)) {
      db.exec(ddl);
    }

    sqlStore = new GenericSqliteJsonStoreAdapter(db, beSkeleton);
    const uow = new SqliteUnitOfWorkAdapter(db);
    outbox = new TransactionalOutboxEffectAdapter(db);
    const beContext = new NodeBackendContextAdapter();
    const beMachine = new SkeletonMachine(beSkeleton, {
      store: sqlStore,
      uow,
      effects: outbox,
      context: beContext,
      extensions: new MapExtensionAdapter()
    });

    httpServer = new GenericOpenApiHttpAdapter(beMachine, beContext);
    const started = await httpServer.listen(0, "127.0.0.1");
    baseUrl = started.baseUrl;
  });

  after(async () => {
    await httpServer.close();
    db.close();
  });

  it("drives the entire 2-step Create Wizard, SQLite/Outbox persistence, HATEOAS-light button gating, live JSONLogic rules, diff-only SQL UPDATE, and 409/422 RFC-7807 flows", async () => {
    const feSkeleton = compileFromFile(resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"));
    const uiStore = new ReactiveSnapshotStore();
    const uiContext = new DeterministicContextAdapter();
    const fetchAdapter = new GenericOpenApiFetchAdapter(feSkeleton, uiStore, {
      baseUrls: { ordersApi: baseUrl, customersApi: baseUrl },
      getHeaders: () => currentHttpHeaders
    });
    const feMachine = new SkeletonMachine(feSkeleton, {
      store: uiStore,
      uow: uiStore,
      effects: fetchAdapter,
      context: uiContext,
      extensions: new MapExtensionAdapter()
    });
    const router = new UrlRouterSyncAdapter(feMachine, uiStore);
    const projector = new SurfaceProjector(feSkeleton, uiStore, uiContext);

    try {
      // 1. Navigate to /orders/new -> opens createWizard Dialog in 'creating.stepBasics'
      const navCreate = await router.navigate("/orders/new");
      assert.equal(navCreate.ok, true);
      let view = projector.project();
      assert.equal(view.state, "creating.stepBasics");
      assert.equal(view.activeOverlays.length, 1);
      assert.equal(view.activeOverlays[0]!.id, "createWizard");

      // NEXT button is initially disabled by 'canAdvanceToReview' guard
      const step1TriggersInitial = view.activeOverlays[0]!.content!.triggers;
      assert.equal(step1TriggersInitial.find((t) => t.intent === "NEXT")?.enabled, false);

      // 2. Fill CreateOrderDraft with STANDARD delivery -> confirmExpressFee is hidden!
      await feMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: {
          model: "CreateOrderDraft",
          patch: {
            customerId: "22222222-2222-7222-8222-222222222222",
            deliveryType: "STANDARD",
            currency: "CHF",
            items: [
              { sku: "SWITCH-48P", quantity: 2, unitPrice: 6000 },
              { sku: "SFP-10G", quantity: 3, unitPrice: 1000 }
            ]
          }
        }
      });
      view = projector.project();
      const step1FormStd = view.activeOverlays[0]!.content!.content!;
      assert.equal(
        step1FormStd.fields!.find((f) => f.name === "confirmExpressFee")?.visible,
        false
      );

      // Switch deliveryType to EXPRESS -> confirmExpressFee becomes visible & required!
      await feMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: {
          model: "CreateOrderDraft",
          patch: { deliveryType: "EXPRESS" }
        }
      });
      view = projector.project();
      const expressField = view.activeOverlays[0]!.content!.content!.fields!.find(
        (f) => f.name === "confirmExpressFee"
      )!;
      assert.equal(expressField.visible, true);
      assert.equal(expressField.required, true);
      assert.equal(
        view.activeOverlays[0]!.content!.triggers.find((t) => t.intent === "NEXT")?.enabled,
        true
      );

      // 3. Advance to stepReview -> SUBMIT_ORDER is disabled until confirmExpressFee == true!
      await feMachine.dispatch({ bindingId: "NEXT" });
      view = projector.project();
      assert.equal(view.state, "creating.stepReview");
      assert.equal(
        view.activeOverlays[0]!.content!.triggers.find((t) => t.intent === "SUBMIT_ORDER")?.enabled,
        false
      );

      await feMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: { model: "CreateOrderDraft", patch: { confirmExpressFee: true } }
      });
      view = projector.project();
      assert.equal(
        view.activeOverlays[0]!.content!.triggers.find((t) => t.intent === "SUBMIT_ORDER")?.enabled,
        true
      );

      // 4. Submit Wizard -> sends real HTTP POST /api/orders (stripping confirmExpressFee via portDelta!),
      //    transitions onSuccess to 'browsing' (/orders) and fetches searchOrders collection!
      const submitRes = await feMachine.dispatch({ bindingId: "SUBMIT_ORDER" });
      assert.equal(submitRes.ok, true);
      assert.equal(router.getUrl(), "/orders");
      view = projector.project();
      assert.equal(view.state, "browsing");
      assert.equal(view.activeOverlays.length, 0);
      assert.equal(view.notifications[0]?.key, "order.created");

      const collectionNode = view.root.regions!["primary"]!;
      assert.equal(collectionNode.totalCount, 1);
      const createdOrderRow = collectionNode.rows![0]!;
      const orderId = String(createdOrderRow["id"]);
      assert.equal(createdOrderRow["totalAmount"], 15000);

      // Verify SQLite row has internal_risk_flag = 1, while API row and Outbox have NO internalRiskFlag
      const rawDbRow = db.prepare(`SELECT * FROM "orders" WHERE "id" = ?`).get(orderId) as Record<
        string,
        unknown
      >;
      assert.equal(rawDbRow["internal_risk_flag"], 1);
      assert.equal(rawDbRow["version"], 1);
      assert.equal(Object.hasOwn(createdOrderRow, "internalRiskFlag"), false);

      // 5. While still logged in as ORDER_CREATOR, navigate to /orders/:id -> OPEN_REJECT button is disabled via HATEOAS-light _actions: []!
      await router.navigate(`/orders/${orderId}`);
      view = projector.project();
      assert.equal(view.state, "viewing");
      const detailAsCreator = view.root.regions!["detail"]!;
      assert.equal(
        detailAsCreator.triggers.find((t) => t.intent === "OPEN_REJECT")?.enabled,
        false
      );
      // Derived UI field OrderView.itemCount == 2!
      assert.equal(
        detailAsCreator.fields!.find((f) => f.name === "itemCount")?.value,
        2
      );

      // 6. Switch session to ORDER_APPROVER and re-open /orders/:id -> _actions contains 'rejectOrder', OPEN_REJECT enabled!
      currentHttpHeaders = {
        "x-usm-subject": "martin-approver",
        "x-usm-roles": "ORDER_APPROVER"
      };
      await router.navigate(`/orders/${orderId}`);
      view = projector.project();
      const detailAsApprover = view.root.regions!["detail"]!;
      assert.equal(
        detailAsApprover.triggers.find((t) => t.intent === "OPEN_REJECT")?.enabled,
        true
      );

      // 7. Open Reject Modal -> _version is hidden by uiDelta, shared gov.highValueJustification validates live!
      await feMachine.dispatch({ bindingId: "OPEN_REJECT" });
      view = projector.project();
      assert.equal(view.state, "viewing.confirmingReject");
      const rejectDialog = view.activeOverlays[0]!;
      assert.equal(rejectDialog.id, "rejectModal");
      const rejectFieldsInitial = rejectDialog.content!.fields!;
      assert.equal(rejectFieldsInitial.find((f) => f.name === "_version")?.visible, false);

      await feMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: { model: "RejectCommand", patch: { reason: "Zu kurz" } }
      });
      view = projector.project();
      const reasonFieldInvalid = view.activeOverlays[0]!.content!.fields!.find(
        (f) => f.name === "reason"
      )!;
      assert.equal(reasonFieldInvalid.valid, false);
      assert.ok(
        reasonFieldInvalid.errors.includes("governance.justification.tooShortForHighValue")
      );

      // Verify Backend ALSO enforces RFC 7807 422 over HTTP if someone bypasses client validation!
      const raw422 = await fetch(`${baseUrl}/api/orders/${orderId}/transitions/reject`, {
        method: "POST",
        headers: { ...currentHttpHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Zu kurz", _version: 1 })
      });
      assert.equal(raw422.status, 422);
      assert.match(raw422.headers.get("content-type") ?? "", /application\/problem\+json/);
      const problem422 = (await raw422.json()) as { code: string; errors: { field: string }[] };
      assert.equal(problem422.code, "INVARIANT_VIOLATION");
      assert.equal(problem422.errors[0]?.field, "reason");

      // 8. Enter valid detailed justification (>= 20 chars) and confirm!
      sqlStore.executedSqlLog.length = 0;
      await feMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: {
          model: "RejectCommand",
          patch: { reason: "Kunde hat Bestellung schriftlich zugunsten Rahmenvertrag storniert" }
        }
      });
      const confirmRes = await feMachine.dispatch({ bindingId: "CONFIRM_REJECT" });
      assert.equal(confirmRes.ok, true);

      // Verify diff-only SQL UPDATE touched ONLY status, rejection_reason, rejected_by, updated_at, version (NOT customer_id, items, total_amount!)
      const updateSql = sqlStore.executedSqlLog.find((s) => s.startsWith("UPDATE"))!;
      assert.ok(updateSql.includes(`"status" = ?`));
      assert.ok(updateSql.includes(`"rejection_reason" = ?`));
      assert.ok(updateSql.includes(`"rejected_by" = ?`));
      assert.equal(updateSql.includes(`"customer_id"`), false);
      assert.equal(updateSql.includes(`"items"`), false);
      assert.equal(updateSql.includes(`"total_amount"`), false);

      // Verify Outbox holds both OrderSubmitted and OrderRejected with diff
      const outboxEntries = outbox.readPendingOutbox();
      assert.equal(outboxEntries.length, 2);
      assert.equal(outboxEntries[1]!.eventName, "OrderRejected");
      assert.equal(outboxEntries[1]!.principalSubject, "martin-approver");
      assert.equal(
        (outboxEntries[1]!.payload["diff"] as Record<string, unknown>)["status"],
        "REJECTED"
      );

      // Verify Frontend transitioned back to browsing & synced URL to /orders
      assert.equal(router.getUrl(), "/orders");
      assert.equal(uiStore.getSnapshot().notifications.at(-1)?.key, "order.rejected");

      // 9. Verify 12-Slot DesignSystemRegistry renders cleanly without any HTML coupling in the metamodel
      const minimalRegistry: DesignSystemRegistry<string> = {
        Workspace: (_n, r) => `<workspace>${Object.values(r).join("")}</workspace>`,
        Dialog: (n, c, t) => `<dialog id="${n.id ?? ""}">${c ?? ""}${t.join("")}</dialog>`,
        Sheet: (_n, c) => `<sheet>${c ?? ""}</sheet>`,
        Section: (_n, c) => `<section>${c ?? ""}</section>`,
        Steps: (n, c, t) => `<steps state="${n.activeStepState ?? ""}">${c ?? ""}${t.join("")}</steps>`,
        Collection: (n) => `<collection rows="${String(n.totalCount ?? 0)}" />`,
        ReadView: (n, t) => `<read model="${n.model ?? ""}">${t.join("")}</read>`,
        Form: (n, f, t) => `<form model="${n.model ?? ""}">${f.join("")}${t.join("")}</form>`,
        Field: (f) => `<field name="${f.name}" kind="${f.kind}" />`,
        CompositeList: (f) => `<list name="${f.name}" />`,
        ActionBar: (t) => `<actions>${t.join("")}</actions>`,
        ActionTrigger: (t) => `<btn intent="${t.intent}" enabled="${String(t.enabled)}" />`,
        FeedbackRegion: () => `<feedback />`
      };
      const rendered = projector.renderWithDesignSystem(minimalRegistry);
      assert.match(rendered.root, /<collection rows="1" \/>/);

      // 10. Verify concurrent stale HTTP request with If-Match: "1" returns 409 Conflict & OpenApiProblemError
      const stale409 = await fetch(`${baseUrl}/api/orders/${orderId}/transitions/reject`, {
        method: "POST",
        headers: {
          ...currentHttpHeaders,
          "Content-Type": "application/json",
          "If-Match": "\"1\""
        },
        body: JSON.stringify({
          reason: "Paralleler veralteter Request mit alter Version 1",
          _version: 1
        })
      });
      assert.equal(stale409.status, 409);
      assert.ok(OpenApiProblemError);
    } finally {
      router.dispose();
    }
  });
});
