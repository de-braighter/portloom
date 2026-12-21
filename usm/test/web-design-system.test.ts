import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DeterministicContextAdapter,
  GenericOpenApiFetchAdapter,
  MapExtensionAdapter,
  ReactiveSnapshotStore,
  SkeletonMachine,
  SurfaceProjector,
  UrlRouterSyncAdapter,
  WebDomDesignSystemAdapter,
  type ApplicationSkeleton
} from "../src/index.js";
import { startUsmWorkbenchServer } from "../src/serve.js";

const EXAMPLES_DIR = resolve(import.meta.dirname, "../../..", "docs/usm-architecture/examples");

// Lightweight W3C-compatible DOM implementation for deterministic Node 24 DOM verification
class MiniNode {
  constructor(public nodeText = "") {}
  get textContent(): string {
    return this.nodeText;
  }
  set textContent(v: string) {
    this.nodeText = v;
  }
}

class MiniElement extends MiniNode {
  public className = "";
  public id = "";
  public htmlFor = "";
  public type = "text";
  public value = "";
  public checked = false;
  public disabled = false;
  public selected = false;
  public tabIndex = -1;
  public rows = 0;
  public colSpan = 1;
  public min = "";
  public max = "";
  public step = "";
  public selectionStart: number | null = 0;
  public selectionEnd: number | null = 0;
  public readonly style: Record<string, string> = {};
  public readonly children: MiniNode[] = [];
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, ((ev: Record<string, unknown>) => void)[]>();

  constructor(
    public readonly tagName: string,
    private readonly ownerDoc: MiniDocument
  ) {
    super("");
  }

  override get textContent(): string {
    if (this.children.length === 0) return this.nodeText;
    return this.children.map((c) => c.textContent).join("");
  }

  override set textContent(v: string) {
    this.children.length = 0;
    this.nodeText = v;
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
    if (k === "id") this.id = v;
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  appendChild<T extends MiniNode>(child: T): T {
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes: MiniNode[]): void {
    this.children.length = 0;
    for (const n of nodes) this.appendChild(n);
  }

  addEventListener(event: string, cb: (ev: Record<string, unknown>) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }

  trigger(event: string, payload: Record<string, unknown> = {}): void {
    if (this.disabled && event === "click") return;
    if (this.tagName === "SELECT" && event === "change") {
      for (const c of this.children) {
        if (c instanceof MiniElement && c.tagName === "OPTION") {
          c.selected = c.value === this.value;
        }
      }
    }
    for (const cb of this.listeners.get(event) ?? []) {
      cb({ preventDefault: () => {}, ...payload });
    }
  }

  focus(): void {
    this.ownerDoc.activeElement = this;
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  queryAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const hits: MiniElement[] = [];
    const walk = (el: MiniElement): void => {
      if (predicate(el)) hits.push(el);
      for (const c of el.children) {
        if (c instanceof MiniElement) walk(c);
      }
    };
    walk(this);
    return hits;
  }

  querySelector(selector: string): MiniElement | null {
    const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(selector);
    if (attrMatch) {
      const [, attrName, attrVal] = attrMatch;
      return this.queryAll((el) => el.getAttribute(attrName!) === attrVal)[0] ?? null;
    }
    return this.queryAll((el) => el.tagName.toLowerCase() === selector.toLowerCase())[0] ?? null;
  }
}

class MiniDocument {
  public activeElement: MiniElement | null = null;
  createElement(tag: string): MiniElement {
    return new MiniElement(tag.toUpperCase(), this);
  }
  createTextNode(text: string): MiniNode {
    return new MiniNode(text);
  }
}

describe("12-Slot WebDomDesignSystemAdapter & Multi-Module Live Server", () => {
  let srv: Awaited<ReturnType<typeof startUsmWorkbenchServer>>;

  before(async () => {
    srv = await startUsmWorkbenchServer({
      backendFiles: [
        resolve(EXAMPLES_DIR, "customer.backend.yaml"),
        resolve(EXAMPLES_DIR, "order.backend.yaml")
      ],
      frontendFile: resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"),
      port: 0
    });
  });

  after(async () => {
    await srv.close();
  });

  it("serves HTML shell, compiled frontend skeleton, browser ES modules, Delta=0 customers API, and blocks traversal", async () => {
    const htmlRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /bootBrowserFrontendApp/);

    const jsRes = await fetch(`${srv.baseUrl}/__usm/js/kernel/skeleton-machine.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /text\/javascript/);

    // Verify path traversal attempt is rejected
    const badRes = await fetch(`${srv.baseUrl}/__usm/js/..%2F..%2Fpackage.json`);
    assert.equal(badRes.status, 403);

    // Verify Delta=0 customer.backend.yaml serves the 3 seeded customers
    const custRes = await fetch(`${srv.baseUrl}/api/customers`);
    assert.equal(custRes.status, 200);
    const custPage = (await custRes.json()) as { totalCount: number; data: { id: string; displayName: string }[] };
    assert.equal(custPage.totalCount, 3);
    assert.equal(custPage.data[0]?.displayName, "Post Logistics AG");

    // Verify inspector endpoint exposes outbox & SQL logs
    const inspRes = await fetch(`${srv.baseUrl}/__usm/inspector.json`);
    assert.equal(inspRes.status, 200);
    const insp = (await inspRes.json()) as { outbox: unknown[]; recentSql: string[] };
    assert.equal(insp.outbox.length, 1);
    assert.ok(insp.recentSql.length > 0);
  });

  it("mounts all 12 Design-System slots, loads lookup options, preserves input focus across live JSONLogic re-renders, and executes Wizard + Reject modal clicks", async () => {
    const skelRes = await fetch(`${srv.baseUrl}/__usm/skeleton.json`);
    const feSkeleton = (await skelRes.json()) as ApplicationSkeleton;

    const store = new ReactiveSnapshotStore();
    const context = new DeterministicContextAdapter();
    const extensions = new MapExtensionAdapter();
    const fetchAdapter = new GenericOpenApiFetchAdapter(feSkeleton, store, {
      baseUrls: { ordersApi: srv.baseUrl, customersApi: srv.baseUrl },
      getHeaders: () => ({
        "x-usm-subject": "clara-admin",
        "x-usm-roles": "ORDER_CREATOR,ORDER_APPROVER"
      })
    });
    const machine = new SkeletonMachine(feSkeleton, {
      store,
      uow: store,
      effects: fetchAdapter,
      context,
      extensions
    });
    const router = new UrlRouterSyncAdapter(machine, store);
    const projector = new SurfaceProjector(feSkeleton, store, context, extensions);

    const miniDoc = new MiniDocument();
    const container = miniDoc.createElement("div");
    const domAdapter = new WebDomDesignSystemAdapter({
      doc: miniDoc as unknown as Document,
      machine,
      store,
      projector,
      effects: fetchAdapter
    });
    const unmount = domAdapter.mount(container as unknown as HTMLElement);

    try {
      await router.navigate("/orders");
      // Allow async customer lookup to resolve so customer names replace UUIDs
      await new Promise((r) => setTimeout(r, 40));

      // 1. Seeded order row renders with ORD-... orderNumber and resolved lookup 'Post Logistics AG'
      const rowsInitial = container.queryAll((el) => el.tagName === "TR" && el.className === "clickable");
      assert.equal(rowsInitial.length, 1);
      assert.match(rowsInitial[0]!.textContent, /ORD-/);
      assert.match(rowsInitial[0]!.textContent, /Post Logistics AG/);

      // 2. Click '+ Start create' button -> opens createWizard Dialog
      const createBtn = container.querySelector(`[data-intent="START_CREATE"]`)!;
      createBtn.trigger("click");
      await new Promise((r) => setTimeout(r, 20));

      const wizardDlg = container.querySelector(`[data-dialog-id="createWizard"]`);
      assert.ok(wizardDlg, "createWizard dialog must be mounted");

      // Select customer from lookup <select>, deliveryType = EXPRESS, currency = CHF
      const customerSelect = container.querySelector(`[data-usm-focus-key="CreateOrderDraft.customerId"]`)!;
      const customerOptions = customerSelect.queryAll((el) => el.tagName === "OPTION" && el.value !== "");
      assert.equal(customerOptions.length, 3);
      customerSelect.value = customerOptions[1]!.value; // SBB Cargo AG
      customerSelect.trigger("change");
      await new Promise((r) => setTimeout(r, 15));

      const deliverySelect = container.querySelector(`[data-usm-focus-key="CreateOrderDraft.deliveryType"]`)!;
      deliverySelect.value = "EXPRESS";
      deliverySelect.trigger("change");
      await new Promise((r) => setTimeout(r, 15));

      const currencySelect = container.querySelector(`[data-usm-focus-key="CreateOrderDraft.currency"]`)!;
      currencySelect.value = "CHF";
      currencySelect.trigger("change");
      await new Promise((r) => setTimeout(r, 15));

      // confirmExpressFee checkbox is now dynamically rendered!
      const expressCheckbox = container.querySelector(`[data-usm-focus-key="CreateOrderDraft.confirmExpressFee"]`)!;
      assert.ok(expressCheckbox);
      expressCheckbox.checked = true;
      expressCheckbox.trigger("change");
      await new Promise((r) => setTimeout(r, 15));

      // Add a line item via CompositeList '+ Add Item' button
      const addItemBtn = container.querySelector(`[data-composite-add="items"]`)!;
      addItemBtn.trigger("click");
      await new Promise((r) => setTimeout(r, 15));

      const skuInput = container.querySelector(`[data-usm-focus-key="CreateOrderDraft.items[0].sku"]`)!;
      skuInput.value = "GATEWAY-PRO";
      skuInput.trigger("input");
      await new Promise((r) => setTimeout(r, 15));

      const priceInput = container.querySelector(`[data-usm-focus-key="CreateOrderDraft.items[0].unitPrice"]`)!;
      priceInput.value = "2400";
      priceInput.trigger("input");
      await new Promise((r) => setTimeout(r, 15));

      // Click NEXT -> stepReview -> click SUBMIT_ORDER
      container.querySelector(`[data-intent="NEXT"]`)!.trigger("click");
      await new Promise((r) => setTimeout(r, 15));
      container.querySelector(`[data-intent="SUBMIT_ORDER"]`)!.trigger("click");
      await new Promise((r) => setTimeout(r, 50));

      // Wizard closed and table now renders 2 orders!
      assert.equal(container.querySelector(`[data-dialog-id="createWizard"]`), null);
      const rowsAfterCreate = container.queryAll((el) => el.tagName === "TR" && el.className === "clickable");
      assert.equal(rowsAfterCreate.length, 2);

      // 3. Click newly created SBB Cargo AG row -> detail view -> click OPEN_REJECT -> test focus preservation!
      const sbbRow = rowsAfterCreate.find((r) => r.textContent.includes("SBB Cargo AG"))!;
      sbbRow.trigger("click");
      await new Promise((r) => setTimeout(r, 40));

      const openRejectBtn = container.querySelector(`[data-intent="OPEN_REJECT"]`)!;
      assert.equal(openRejectBtn.disabled, false);
      openRejectBtn.trigger("click");
      await new Promise((r) => setTimeout(r, 15));

      const reasonTa = container.querySelector(`[data-usm-focus-key="RejectCommand.reason"]`)!;
      reasonTa.focus();
      reasonTa.value = "Kurz";
      reasonTa.setSelectionRange(4, 4);
      reasonTa.trigger("input");
      await new Promise((r) => setTimeout(r, 15));

      // Focus & cursor position preserved on newly reconciled textarea, and aria-invalid="true" set!
      const reasonTaAfterKeystroke = container.querySelector(`[data-usm-focus-key="RejectCommand.reason"]`)!;
      assert.equal(miniDoc.activeElement, reasonTaAfterKeystroke);
      assert.equal(reasonTaAfterKeystroke.selectionStart, 4);
      assert.equal(reasonTaAfterKeystroke.getAttribute("aria-invalid"), "true");

      // Enter full valid justification and confirm!
      reasonTaAfterKeystroke.value = "Projektbudget wurde auf das Folgequartal verschoben";
      reasonTaAfterKeystroke.trigger("input");
      await new Promise((r) => setTimeout(r, 15));

      container.querySelector(`[data-intent="CONFIRM_REJECT"]`)!.trigger("click");
      await new Promise((r) => setTimeout(r, 50));

      // Reject dialog closed, table badge updated to REJECTED!
      assert.equal(container.querySelector(`[data-dialog-id="rejectModal"]`), null);
      const badges = container.queryAll((el) => el.className.includes("usm-badge-REJECTED"));
      assert.equal(badges.length, 1);
    } finally {
      unmount();
      router.dispose();
    }
  });

  it("supports computed UI transitions, recursive object/additionalProperties editors, enum/boolean/primitive CompositeLists, and custom server personas", async () => {
    const customSrv = await startUsmWorkbenchServer({
      backendFiles: [
        resolve(EXAMPLES_DIR, "customer.backend.yaml"),
        resolve(EXAMPLES_DIR, "order.backend.yaml")
      ],
      frontendFile: resolve(EXAMPLES_DIR, "order-cockpit.frontend.yaml"),
      port: 0,
      personas: [
        {
          label: "Test Lead Persona",
          subject: "lead@example.org",
          roles: ["ORDER_CREATOR", "ORDER_APPROVER"],
          claims: { orgId: "org-1" }
        }
      ],
      messages: { "custom.banner": "Spezialtitel" }
    });
    try {
      const html = await (await fetch(`${customSrv.baseUrl}/`)).text();
      assert.match(html, /Test Lead Persona/);
      assert.match(html, /Spezialtitel/);
    } finally {
      await customSrv.close();
    }

    const { compileFrontendModule, parseOpenApiContract } = await import("../src/index.js");
    const oa = parseOpenApiContract("demoApi", {
      openapi: "3.1.0",
      info: { title: "Demo", version: "1.0.0" },
      paths: {
        "/api/items/{id}": {
          get: {
            operationId: "getItem",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } }
          },
          put: {
            operationId: "saveItem",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SaveItemRequest" } } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } }
          }
        }
      },
      components: {
        schemas: {
          Item: {
            type: "object",
            properties: {
              id: { type: "string" },
              matrix: {
                type: "object",
                properties: {
                  base: { type: "number" },
                  allocations: { type: "object", additionalProperties: { type: "number" } }
                }
              },
              tags: { type: "array", items: { type: "string" } },
              members: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name", "role", "active"],
                  properties: {
                    name: { type: "string" },
                    role: { type: "string", enum: ["staff", "lead"] },
                    active: { type: "boolean" }
                  }
                }
              },
              _actions: { type: "array", items: { type: "string" } },
              _version: { type: "integer" }
            }
          },
          SaveItemRequest: {
            type: "object",
            properties: {
              matrix: { $ref: "#/components/schemas/Item/properties/matrix" },
              tags: { type: "array", items: { type: "string" } },
              members: { $ref: "#/components/schemas/Item/properties/members" }
            }
          }
        }
      }
    });

    const feSkel = compileFrontendModule(
      {
        usmVersion: "1.0",
        kind: "FrontendModule",
        module: "nested-editor-test",
        contracts: { demoApi: { openapi: "./demo.yaml", affordanceField: "_actions", versionField: "_version" } },
        models: {
          ItemView: { $fromSchema: "demoApi#/components/schemas/Item" },
          EditDraft: { $fromOperation: "demoApi.saveItem", ephemeral: true }
        },
        stateMachine: {
          initial: "viewing",
          states: {
            viewing: {
              on: {
                OPEN_EDIT: {
                  resetModel: "EditDraft",
                  computed: {
                    "EditDraft.matrix": { var: "ItemView.matrix" },
                    "EditDraft.tags": { var: "ItemView.tags" },
                    "EditDraft.members": { var: "ItemView.members" }
                  },
                  target: "editing"
                }
              }
            },
            editing: {
              on: {
                CANCEL: { target: "viewing" }
              }
            }
          }
        },
        routes: [{ path: "/view", state: "viewing" }],
        surfaces: {
          root: {
            archetype: "Workspace",
            regions: {
              detail: {
                visibleInStates: ["viewing"],
                archetype: "ReadView",
                model: "ItemView",
                uiDelta: { fields: ["matrix", "tags", "members"] },
                triggers: [{ intent: "OPEN_EDIT", role: "primary" }]
              }
            }
          },
          overlays: [
            {
              id: "editDlg",
              activeInStates: ["editing"],
              archetype: "Dialog",
              content: {
                archetype: "Form",
                model: "EditDraft",
                uiDelta: { fields: ["matrix", "tags", "members"] }
              },
              triggers: [{ intent: "CANCEL", role: "neutral" }]
            }
          ]
        }
      },
      { demoApi: oa },
      {},
      "hash-nested"
    );

    const store = new ReactiveSnapshotStore();
    const context = new DeterministicContextAdapter();
    const extensions = new MapExtensionAdapter();
    const machine = new SkeletonMachine(feSkel, {
      store,
      uow: store,
      effects: { emit: async () => ({}) },
      context,
      extensions
    });
    const projector = new SurfaceProjector(feSkel, store, context, extensions);
    const miniDoc = new MiniDocument();
    const container = miniDoc.createElement("div");
    const dom = new WebDomDesignSystemAdapter({
      doc: miniDoc as unknown as Document,
      machine,
      store,
      projector
    });
    const unmount = dom.mount(container as unknown as HTMLElement);
    try {
      // Seed ItemView directly via store save & verify ReadView renders sub-table and mini-dl
      await store.save("__ui__", "__singleton__", null, {
        __state: "viewing",
        ItemView: {
          id: "i-1",
          matrix: { base: 100, allocations: { social: 80 } },
          tags: ["A", "B"],
          members: [{ name: "Anna", role: "staff", active: true }]
        },
        EditDraft: {}
      }, {});
      assert.ok(container.querySelector("table"), "ReadView renders object array as sub-table");

      // Trigger OPEN_EDIT -> computed pre-populates EditDraft from ItemView!
      container.querySelector(`[data-intent="OPEN_EDIT"]`)!.trigger("click");
      await new Promise((r) => setTimeout(r, 10));

      const baseInp = container.querySelector(`[data-usm-focus-key="EditDraft.matrix.base"]`)!;
      assert.equal(baseInp.value, "100");
      baseInp.value = "250";
      baseInp.trigger("input");
      await new Promise((r) => setTimeout(r, 10));

      // Add dynamic key-value entry to allocations
      const kvKey = container.querySelector(`[data-usm-focus-key="EditDraft.matrix.allocations.__newKey"]`)!;
      const kvVal = container.querySelector(`[data-usm-focus-key="EditDraft.matrix.allocations.__newVal"]`)!;
      kvKey.value = "courses";
      kvVal.value = "170";
      container.querySelector(`[data-kv-add="EditDraft.matrix.allocations"]`)!.trigger("click");
      await new Promise((r) => setTimeout(r, 10));

      // Toggle member role select and active checkbox
      const roleSel = container.querySelector(`[data-usm-focus-key="EditDraft.members[0].role"]`)!;
      roleSel.value = "lead";
      roleSel.trigger("change");
      await new Promise((r) => setTimeout(r, 10));

      const snapDraft = store.getSnapshot().bundle["EditDraft"] as Record<string, unknown>;
      assert.deepEqual(snapDraft["matrix"], { base: 250, allocations: { social: 80, courses: 170 } });
      assert.deepEqual(snapDraft["members"], [{ name: "Anna", role: "lead", active: true }]);

      // Live locale / messages switch re-renders labels and booleans instantaneously
      dom.setMessages({
        "nested-editor-test.transitions.CANCEL": "Annuler",
        "common.yes": "Oui",
        "common.no": "Non"
      });
      const cancelBtn = container.querySelector(`[data-intent="CANCEL"]`)!;
      assert.equal(cancelBtn.textContent, "Annuler");
    } finally {
      unmount();
    }
  });
});
