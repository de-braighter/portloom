import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dispatchNodeRequest,
  Engine,
  HookRegistry,
  InMemoryPersistenceAdapter,
  listenFetchServer,
  parseSpecText,
  PortloomHttpServer,
} from "../src/index.js";

const EMBEDDED_SPEC_YAML = `
openapi: 3.1.0
info:
  title: Embedded Configurator Test
  version: 1.0.0
x-portloom:
  version: "1.0"
  slices:
    draft:
      key: id
      templates:
        - crud.create
        - crud.read
        - crud.search
      model:
        fromSchema: "#/components/schemas/DraftDto"
      state:
        field: status
        initial: CONFIGURING
      flows:
        toggleItem:
          input:
            fromSchema: "#/components/schemas/ToggleItemInput"
          when:
            stateIn: [CONFIGURING]
          outcome:
            mutator: toggle-item-mutator
            commit: update
        exportZip:
          when:
            stateIn: [CONFIGURING]
            guards: [non-empty-selection]
            blockedReason: Select at least one item before exporting.
          outcome:
            commit: none
          outOverrideHook: build-zip-archive
paths:
  /api/drafts:
    post:
      operationId: createDraft
      x-portloom:
        flow: draft.create
        includeAllowedFlows: true
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/DraftDto"
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/DraftDto"
  /api/drafts/{id}:
    get:
      operationId: readDraft
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      x-portloom:
        flow: draft.read
        includeAllowedFlows: true
      responses:
        "200":
          description: Read
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/DraftDto"
  /api/drafts/{id}/toggle:
    post:
      operationId: toggleDraftItem
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      x-portloom:
        flow: draft.toggleItem
        includeAllowedFlows: true
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/ToggleItemInput"
      responses:
        "200":
          description: Updated
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/DraftDto"
  /api/drafts/{id}/export:
    post:
      operationId: exportDraftZip
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      x-portloom:
        flow: draft.exportZip
      responses:
        "200":
          description: Binary PKZIP archive
          content:
            application/zip:
              schema:
                type: string
                format: binary
components:
  schemas:
    DraftDto:
      type: object
      properties:
        id:
          type: string
        projectName:
          type: string
        status:
          type: string
        selectedItems:
          type: array
          items:
            type: string
    ToggleItemInput:
      type: object
      required: [itemId]
      properties:
        itemId:
          type: string
`;

describe("embedded PortloomHttpServer with basePath, input-aware mutators, and binary outOverrideHook", () => {
  it("mounts under basePath, passes flow input to mutators, and streams binary zip archives", async () => {
    const doc = parseSpecText(EMBEDDED_SPEC_YAML);
    const hooks = new HookRegistry();

    hooks.registerGuard("non-empty-selection", (agg) => {
      const items = Array.isArray(agg.selectedItems) ? agg.selectedItems : [];
      if (items.length === 0) {
        throw new Error("At least one item is required.");
      }
    });

    hooks.registerMutator("toggle-item-mutator", (agg, input) => {
      const itemId = String(input?.itemId ?? "");
      const current = Array.isArray(agg.selectedItems) ? agg.selectedItems.map(String) : [];
      const nextItems = current.includes(itemId)
        ? current.filter((item) => item !== itemId)
        : [...current, itemId];
      return { ...agg, selectedItems: nextItems };
    });

    hooks.registerOutOverride("build-zip-archive", async (agg) => {
      const pkMagic = Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from(String(agg.projectName ?? "demo"))]);
      return {
        dataBytes: pkMagic,
        contentType: "application/zip",
        filename: `${String(agg.projectName ?? "workbench")}.zip`,
      };
    });

    hooks.validateAgainst(doc);

    const store = new InMemoryPersistenceAdapter("draft", "id");
    const engine = new Engine({
      document: doc,
      hooks,
      persistence: new Map([["draft", store]]),
    });

    const server = new PortloomHttpServer(engine, {
      basePath: "/initializr-api",
      corsOrigin: "*",
    });

    assert.equal(server.matchesRequest("GET", "/initializr-api/openapi.json"), true);
    assert.equal(server.matchesRequest("GET", "/mcp"), false);

    const bound = await listenFetchServer((req) => server.fetch(req), "127.0.0.1", 0);
    assert.equal(typeof dispatchNodeRequest, "function");

    try {
      const openApiRes = await fetch(`${bound.baseUrl}/initializr-api/openapi.json`);
      assert.equal(openApiRes.status, 200);

      const createRes = await fetch(`${bound.baseUrl}/initializr-api/api/drafts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectName: "obsidian-workbench", selectedItems: [] }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as Record<string, unknown>;
      const draftId = String(created.id);
      assert.ok(draftId.length > 0);
      assert.deepEqual(created._blockedFlows, {
        exportDraftZip: "Select at least one item before exporting.",
      });

      const toggleRes = await fetch(`${bound.baseUrl}/initializr-api/api/drafts/${draftId}/toggle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ itemId: "arch-ports-and-adapters" }),
      });
      assert.equal(toggleRes.status, 200);
      const updated = (await toggleRes.json()) as Record<string, unknown>;
      assert.deepEqual(updated.selectedItems, ["arch-ports-and-adapters"]);
      assert.ok((updated._allowedFlows as string[]).includes("exportDraftZip"));

      const zipRes = await fetch(`${bound.baseUrl}/initializr-api/api/drafts/${draftId}/export`, {
        method: "POST",
      });
      assert.equal(zipRes.status, 200);
      assert.equal(zipRes.headers.get("content-type"), "application/zip");
      assert.equal(
        zipRes.headers.get("content-disposition"),
        'attachment; filename="obsidian-workbench.zip"',
      );
      assert.equal(zipRes.headers.get("access-control-expose-headers"), "ETag, Content-Disposition");
      const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
      assert.equal(zipBytes[0], 0x50);
      assert.equal(zipBytes[1], 0x4b);
      assert.equal(zipBytes[2], 0x03);
      assert.equal(zipBytes[3], 0x04);
    } finally {
      await bound.close();
    }
  });
});
