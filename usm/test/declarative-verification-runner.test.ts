import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runVerificationSuite, type VerificationWireMessage } from "../src/verifier/verification-runner.js";

describe("Declarative VerificationSuite Runner Extensions", () => {
  it("supports ABAC claims, seedMessages, forEach + $expr, expectWhere, uploadDocument, assertWormLocked, and expectOutbox", async () => {
    const published: VerificationWireMessage[] = [];
    const seenHeaders: Record<string, string>[] = [];

    const contractDoc = {
      openapi: "3.1.0",
      info: { title: "Test API", version: "1.0.0" },
      paths: {
        "/api/items": {
          post: {
            operationId: "createItem",
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object" } } }
            },
            responses: { "201": { description: "Created" } }
          }
        },
        "/api/items/{id}/receipt": {
          get: {
            operationId: "downloadReceipt",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "PDF" } }
          }
        }
      }
    };

    const suiteDoc = {
      usmVersion: "1.0",
      kind: "VerificationSuite",
      suite: "extended-verifier-capabilities",
      contracts: {
        api: { openapi: "./api.openapi.yaml" }
      },
      actors: {
        org_lead: {
          subject: "alice@example.org",
          roles: ["lead"],
          tenantId: "t-1",
          claims: { organisationId: "org-a" }
        }
      },
      seedMessages: [
        {
          topic: "mdm.catalog.v1",
          keyField: "id",
          value: { id: "cat-1", items: ["alpha", "beta", "skip-me"] }
        }
      ],
      scenarios: [
        {
          name: "end-to-end declarative primitives",
          steps: [
            {
              actor: "org_lead",
              uploadDocument: {
                slot: "attachments",
                filename: "evidence.pdf",
                samplePdf: true
              },
              expectStatus: 201,
              expectData: { mimeType: "application/pdf" },
              capture: { uploadedDoc: "$root" }
            },
            {
              forEach: {
                items: ["alpha", "beta", "skip-me"],
                as: "code",
                when: { "!=": [{ var: "code" }, "skip-me"] },
                steps: [
                  {
                    actor: {
                      subject: "$captured.code-user@example.org",
                      roles: ["lead"],
                      claims: {
                        code: "$captured.code",
                        upperFlag: { $expr: { "==": [{ var: "code" }, "alpha"] } }
                      }
                    },
                    callOperation: "api.createItem",
                    body: {
                      code: "$captured.code",
                      blobId: "$captured.uploadedDoc.blobId"
                    },
                    expectStatus: 201,
                    expectTextNotContains: ["secretPiiToken"],
                    expectWhere: [
                      {
                        label: "tags include active",
                        expr: {
                          "!=": [
                            { find: [{ var: "tags" }, { "==": [{ var: "item.kind" }, "active"] }] },
                            null
                          ]
                        }
                      }
                    ],
                    capture: {
                      activeTag: {
                        expr: { find: [{ var: "tags" }, { "==": [{ var: "item.kind" }, "active"] }] }
                      }
                    }
                  }
                ]
              }
            },
            {
              assertWormLocked: {
                blobId: "$captured.uploadedDoc.blobId"
              }
            },
            {
              expectOutbox: {
                eventName: "ItemCreated",
                expectPayloadKeys: ["code", "status"],
                expectPayload: { status: "created" }
              }
            },
            {
              actor: "org_lead",
              callOperation: "api.downloadReceipt",
              params: { id: "alpha" },
              expectStatus: 200,
              expectContentType: "application/pdf",
              expectTextStartsWith: "%PDF-1.4"
            }
          ]
        }
      ]
    };

    const report = await runVerificationSuite(
      suiteDoc,
      { api: contractDoc },
      {
        baseUrls: { api: "http://usm.local" },
        authHeaderForActor: (actor) => ({
          "x-usm-subject": actor.subject,
          "x-usm-roles": actor.roles.join(","),
          ...(actor.tenantId ? { "x-usm-tenant": actor.tenantId } : {}),
          ...(actor.claims ? { "x-usm-claims": JSON.stringify(actor.claims) } : {})
        }),
        publishMessages: async (msgs) => {
          published.push(...msgs);
        },
        deleteBlob: async (blobId) => {
          throw new Error(`Blob '${blobId}' is WORM-locked until 2036`);
        },
        readOutbox: () => [
          {
            eventName: "ItemCreated",
            aggregateId: "beta",
            payload: { code: "beta", status: "created" }
          }
        ],
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          seenHeaders.push(hdrs);
          if (u.endsWith("/api/documents/attachments")) {
            return new Response(
              JSON.stringify({ blobId: "blob-123", mimeType: "application/pdf" }),
              { status: 201, headers: { "content-type": "application/json" } }
            );
          }
          if (u.endsWith("/api/items")) {
            const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            return new Response(
              JSON.stringify({
                id: parsedBody["code"],
                blobId: parsedBody["blobId"],
                tags: [{ kind: "active", label: `TAG-${String(parsedBody["code"])}` }]
              }),
              { status: 201, headers: { "content-type": "application/json" } }
            );
          }
          return new Response("%PDF-1.4\n%%EOF\n", {
            status: 200,
            headers: { "content-type": "application/pdf" }
          });
        }) as typeof globalThis.fetch
      }
    );

    assert.equal(published.length, 1);
    assert.equal(published[0]?.key, "cat-1");
    assert.equal(report.scenarios[0]?.stepsExecuted, 6);
    assert.deepEqual(report.scenarios[0]?.captured["activeTag"], {
      kind: "active",
      label: "TAG-beta"
    });
    assert.equal(seenHeaders[0]?.["x-usm-claims"], JSON.stringify({ organisationId: "org-a" }));
    assert.equal(
      seenHeaders[1]?.["x-usm-claims"],
      JSON.stringify({ code: "alpha", upperFlag: true })
    );
  });
});
