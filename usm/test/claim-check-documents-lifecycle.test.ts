import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  BackendDocumentEffectAdapter,
  BlobStorageError,
  GenericOpenApiHttpAdapter,
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  GenericSqliteJsonStoreAdapter,
  InMemoryBlobClaimCheckAdapter,
  InMemoryKafkaBroker,
  LocalFsBlobClaimCheckAdapter,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  SkeletonCompileError,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  WebDomDesignSystemAdapter,
  compileFromMemory,
  createServerlessStudioRuntime,
  generateSchemaDdl,
  type DomUploadFileLike,
  type JsonObj
} from "../src/index.js";

// --- Headless Mini-DOM for exercising document & documentList slots ---
class MiniNode {
  public children: MiniNode[] = [];
  public textContent = "";
  constructor(public readonly nodeName: string) {}
  appendChild(child: MiniNode): MiniNode {
    this.children.push(child);
    return child;
  }
}

class MiniElement extends MiniNode {
  public id = "";
  public className = "";
  public type = "";
  public value = "";
  public placeholder = "";
  public disabled = false;
  public selected = false;
  public checked = false;
  public rows = 0;
  public min = "";
  public max = "";
  public step = "";
  public htmlFor = "";
  public files: readonly DomUploadFileLike[] = [];
  public style: Record<string, string> = {};
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<() => void>>();

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(event: string, fn: () => void): void {
    const arr = this.listeners.get(event) ?? [];
    arr.push(fn);
    this.listeners.set(event, arr);
  }
  trigger(event: string): void {
    for (const fn of this.listeners.get(event) ?? []) fn();
  }
  replaceChildren(...nodes: MiniNode[]): void {
    this.children = [...nodes];
  }
  focus(): void {}
  findByAttr(attrName: string, attrVal: string): MiniElement | null {
    if (this.attrs.get(attrName) === attrVal) return this;
    for (const c of this.children) {
      if (c instanceof MiniElement) {
        const hit = c.findByAttr(attrName, attrVal);
        if (hit) return hit;
      }
    }
    return null;
  }
  querySelector(selector: string): MiniElement | null {
    const m = /^\[data-usm-focus-key="(.+)"\]$/.exec(selector);
    if (m) return this.findByAttr("data-usm-focus-key", m[1]!);
    return null;
  }
}

function createMiniDocument(): { readonly doc: Document; readonly root: MiniElement } {
  const root = new MiniElement("div");
  const docStub = {
    activeElement: null,
    createElement: (tag: string) => new MiniElement(tag.toLowerCase()),
    createTextNode: (txt: string) => {
      const n = new MiniNode("#text");
      n.textContent = txt;
      return n;
    }
  };
  return { doc: docStub as unknown as Document, root };
}

const DOCUMENT_CONTRACTS: Readonly<Record<string, JsonObj>> = {
  dmsEvents: {
    openapi: "3.1.0",
    info: { title: "DMS Malware Scan & Order Approved Kafka Contracts", version: "1.0.0" },
    components: {
      schemas: {
        DocumentRef: {
          type: "object",
          required: ["blobId", "filename", "mimeType", "sizeBytes", "sha256", "scanStatus"],
          properties: {
            blobId: { type: "string" },
            filename: { type: "string" },
            mimeType: { type: "string" },
            sizeBytes: { type: "integer" },
            sha256: { type: "string" },
            scanStatus: { type: "string", enum: ["PENDING_SCAN", "CLEAN", "QUARANTINED"] },
            uploadedBy: { type: "string" },
            uploadedAt: { type: "string" },
            wormLocked: { type: "boolean" },
            templateId: { type: "string" },
            extractedMeta: { type: "object" }
          }
        },
        DocumentScanResultMessage: {
          type: "object",
          required: ["orderId", "blobId", "scanStatus"],
          properties: {
            orderId: { type: "string" },
            blobId: { type: "string" },
            scanStatus: { type: "string", enum: ["CLEAN", "QUARANTINED"] },
            extractedMeta: { type: "object" }
          }
        },
        OrderApprovedEventMessage: {
          type: "object",
          required: ["id", "title", "status", "approvalCertificate"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            status: { type: "string" },
            approvalCertificate: { $ref: "#/components/schemas/DocumentRef" }
          }
        }
      }
    }
  },
  customsOrdersApi: {
    openapi: "3.1.0",
    info: { title: "Customs Orders & Claim-Check Document API", version: "1.0.0" },
    paths: {
      "/api/documents": {
        post: {
          operationId: "stageDocument",
          responses: {
            "201": {
              description: "Staged Claim-Check DocumentRef",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/DocumentRef" }
                }
              }
            }
          }
        }
      },
      "/api/orders/{id}/documents/{blobId}": {
        get: {
          operationId: "downloadOrderDocument",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "blobId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: {
            "200": {
              description: "Verified Document Binary Stream"
            }
          }
        }
      },
      "/api/orders": {
        get: {
          operationId: "searchOrders",
          responses: {
            "200": {
              description: "Orders",
              content: { "application/json": { schema: { type: "object" } } }
            }
          }
        },
        post: {
          operationId: "createOrder",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateCustomsOrderRequest" }
              }
            }
          },
          responses: {
            "201": {
              description: "Created",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CustomsOrderResource" }
                }
              }
            }
          }
        }
      },
      "/api/orders/{id}": {
        get: {
          operationId: "getOrder",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Order",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CustomsOrderResource" }
                }
              }
            }
          }
        }
      },
      "/api/orders/{id}/purge-quarantined": {
        post: {
          operationId: "purgeQuarantinedDocs",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ReplaceAttachmentsRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "Updated",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CustomsOrderResource" }
                }
              }
            }
          }
        }
      },
      "/api/orders/{id}/approve": {
        post: {
          operationId: "approveOrder",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Approved",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CustomsOrderResource" }
                }
              }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        DocumentRef: {
          type: "object",
          required: ["blobId", "filename", "mimeType", "sizeBytes", "sha256", "scanStatus"],
          properties: {
            blobId: { type: "string" },
            filename: { type: "string" },
            mimeType: { type: "string" },
            sizeBytes: { type: "integer" },
            sha256: { type: "string" },
            scanStatus: { type: "string", enum: ["PENDING_SCAN", "CLEAN", "QUARANTINED"] },
            uploadedBy: { type: "string" },
            uploadedAt: { type: "string" },
            wormLocked: { type: "boolean" },
            templateId: { type: "string" },
            extractedMeta: { type: "object" }
          }
        },
        CreateCustomsOrderRequest: {
          type: "object",
          required: ["title", "teamId", "attachments"],
          properties: {
            title: { type: "string" },
            teamId: { type: "string" },
            internalAuditorNote: { type: "string" },
            attachments: {
              type: "array",
              items: { $ref: "#/components/schemas/DocumentRef" }
            }
          }
        },
        ReplaceAttachmentsRequest: {
          type: "object",
          required: ["attachments"],
          properties: {
            attachments: {
              type: "array",
              items: { $ref: "#/components/schemas/DocumentRef" }
            }
          }
        },
        CustomsOrderResource: {
          type: "object",
          required: ["id", "status", "title", "teamId"],
          properties: {
            id: { type: "string" },
            status: {
              type: "string",
              enum: ["AWAITING_SCAN", "READY_FOR_APPROVAL", "APPROVED"]
            },
            title: { type: "string" },
            teamId: { type: "string" },
            internalAuditorNote: { type: "string" },
            attachments: {
              type: "array",
              items: { $ref: "#/components/schemas/DocumentRef" }
            },
            approvalCertificate: { $ref: "#/components/schemas/DocumentRef" },
            _actions: { type: "array", items: { type: "string" }, readOnly: true },
            _version: { type: "integer", readOnly: true }
          }
        }
      }
    }
  }
};

function buildCustomsDocumentBackend(): JsonObj {
  return {
    usmVersion: "1.0",
    kind: "BackendModule",
    module: "customs-document-orders",
    contracts: {
      dmsEvents: { openapi: "dms.openapi.yaml" },
      customsOrdersApi: {
        openapi: "customs-orders.openapi.yaml",
        affordanceField: "_actions",
        versionField: "_version"
      }
    },
    domain: {
      aggregates: {
        Order: {
          schema: {
            $fromSchema: "customsOrdersApi#/components/schemas/CustomsOrderResource"
          },
          commands: {
            CreateOrder: { $fromOperation: "customsOrdersApi.createOrder" },
            PurgeQuarantined: { $fromOperation: "customsOrdersApi.purgeQuarantinedDocs" },
            RecordScan: {
              schema: {
                type: "object",
                required: ["blobId", "scanStatus"],
                properties: {
                  orderId: { type: "string" },
                  blobId: { type: "string" },
                  scanStatus: { type: "string", enum: ["CLEAN", "QUARANTINED"] },
                  extractedMeta: { type: "object" }
                }
              }
            }
          },
          stateMachine: {
            stateField: "status",
            initial: "AWAITING_SCAN",
            createCommand: {
              command: "CreateOrder"
            },
            states: {
              AWAITING_SCAN: {
                invariants: ["atLeastOneAttachment"],
                // Auto-advance the instant EVERY attached document has finished scanning as CLEAN!
                always: [
                  {
                    when: {
                      and: [
                        { ">": [{ len: [{ var: "entity.attachments" }] }, 0] },
                        {
                          all: [
                            { var: "entity.attachments" },
                            { "==": [{ var: "item.scanStatus" }, "CLEAN"] }
                          ]
                        }
                      ]
                    },
                    target: "READY_FOR_APPROVAL"
                  }
                ],
                on: {
                  RECORD_SCAN: {
                    command: "RecordScan",
                    target: "AWAITING_SCAN",
                    patchDelta: { exclude: ["orderId", "blobId", "scanStatus", "extractedMeta"] },
                    computed: {
                      attachments: {
                        updateByKey: [
                          { var: "entity.attachments" },
                          "blobId",
                          { var: "command.blobId" },
                          {
                            scanStatus: { var: "command.scanStatus" },
                            extractedMeta: { var: "command.extractedMeta" }
                          }
                        ]
                      }
                    }
                  },
                  PURGE_QUARANTINED: {
                    command: "PurgeQuarantined",
                    target: "AWAITING_SCAN"
                  }
                }
              },
              READY_FOR_APPROVAL: {
                invariants: ["allAttachmentsMustBeClean"],
                on: {
                  APPROVE: {
                    target: "APPROVED",
                    invariants: ["allAttachmentsMustBeClean"],
                    generateDocuments: {
                      approvalCertificate: "CustomsApprovalCertificatePdf"
                    },
                    emitEvent: "OrderApproved"
                  }
                }
              },
              APPROVED: {
                final: true,
                // Freezing attachments & approvalCertificate automatically WORM-locks every blobId in BlobStore!
                frozenFields: ["attachments", "approvalCertificate"],
                invariants: ["certificateMustExist"]
              }
            }
          }
        }
      }
    },
    rules: {
      invariants: {
        atLeastOneAttachment: {
          field: "attachments",
          errorKey: "order.attachments.required",
          assert: { ">": [{ len: [{ var: "entity.attachments" }] }, 0] }
        },
        allAttachmentsMustBeClean: {
          field: "attachments",
          errorKey: "order.attachments.notClean",
          assert: {
            and: [
              {
                some: [
                  { var: "entity.attachments" },
                  { "==": [{ var: "item.mimeType" }, "application/pdf"] }
                ]
              },
              {
                none: [
                  { var: "entity.attachments" },
                  { "!=": [{ var: "item.scanStatus" }, "CLEAN"] }
                ]
              }
            ]
          }
        },
        certificateMustExist: {
          field: "approvalCertificate",
          errorKey: "order.certificate.missing",
          assert: { "!!": [{ var: "entity.approvalCertificate.sha256" }] }
        }
      },
      rowPolicies: {
        Order: {
          bypassRoles: ["ADMIN"],
          onDeny: "FORBIDDEN",
          anyOf: [
            {
              whenRole: "TEAM_LEAD",
              field: "teamId",
              op: "eq",
              principalFrom: "claims.teamId"
            }
          ]
        }
      }
    },
    inbound: {
      openapiBindings: {
        "customsOrdersApi.searchOrders": { aggregate: "Order", kind: "search" },
        "customsOrdersApi.createOrder": { aggregate: "Order", kind: "create" },
        "customsOrdersApi.getOrder": { aggregate: "Order", kind: "read" },
        "customsOrdersApi.purgeQuarantinedDocs": {
          aggregate: "Order",
          kind: "transition",
          transitionIntent: "PURGE_QUARANTINED"
        },
        "customsOrdersApi.approveOrder": {
          aggregate: "Order",
          kind: "transition",
          transitionIntent: "APPROVE"
        }
      },
      documentBindings: {
        "customsOrdersApi.stageDocument": {
          kind: "upload",
          maxBytes: 1024 * 1024,
          allowedMimeTypes: ["application/pdf", "image/png"],
          requireScan: true
        },
        "customsOrdersApi.downloadOrderDocument": {
          kind: "download",
          aggregate: "Order",
          targetIdParam: "id",
          blobIdParam: "blobId"
        }
      },
      messageBindings: {
        onDocumentScanCompleted: {
          topic: "dms.scan-results.v1",
          $fromSchema: "dmsEvents#/components/schemas/DocumentScanResultMessage",
          aggregate: "Order",
          kind: "transition",
          transitionIntent: "RECORD_SCAN",
          targetIdFrom: "orderId"
        }
      }
    },
    outbound: {
      persistence: {
        Order: {
          table: "customs_orders",
          idStrategy: "uuidv7",
          jsonbColumns: ["attachments", "approvalCertificate"]
        }
      },
      documentTemplates: {
        CustomsApprovalCertificatePdf: {
          mimeType: "application/pdf",
          filenamePattern: "zollfreigabe-{{id}}.pdf",
          wormLock: true,
          template: "ZOLLFREIGABE\nAuftrag: {{title}}\nTeam: {{teamId}}\nRef: {{id}}",
          delta: {
            include: ["id", "title", "teamId"] // excludes internalAuditorNote!
          }
        }
      },
      outboxEvents: {
        OrderApproved: {
          topic: "orders.approved.v1",
          $fromSchema: "dmsEvents#/components/schemas/OrderApprovedEventMessage",
          keyFrom: "id"
        }
      }
    }
  };
}

function buildCustomsDocumentFrontend(): JsonObj {
  return {
    usmVersion: "1.0",
    kind: "FrontendModule",
    module: "customs-document-cockpit",
    contracts: {
      customsOrdersApi: {
        openapi: "customs-orders.openapi.yaml",
        affordanceField: "_actions",
        versionField: "_version"
      }
    },
    models: {
      CreateOrderDraft: {
        $fromOperation: "customsOrdersApi.createOrder",
        ephemeral: true,
        delta: {
          semantics: {
            attachments: {
              kind: "documentList",
              uploadPort: "customsOrdersApi.stageDocument",
              downloadPort: "customsOrdersApi.downloadOrderDocument",
              allowedMimeTypes: ["application/pdf", "image/png"],
              maxBytes: 65536
            }
          }
        }
      },
      OrderView: {
        $fromSchema: "customsOrdersApi#/components/schemas/CustomsOrderResource",
        delta: {
          semantics: {
            attachments: {
              kind: "documentList",
              downloadPort: "customsOrdersApi.downloadOrderDocument"
            },
            approvalCertificate: {
              kind: "document",
              downloadPort: "customsOrdersApi.downloadOrderDocument"
            }
          }
        }
      }
    },
    stateMachine: {
      initial: "creating",
      states: {
        creating: {
          on: {
            SUBMIT_ORDER: {
              invoke: "customsOrdersApi.createOrder",
              inputFrom: "CreateOrderDraft",
              outputTo: "OrderView",
              onSuccess: { target: "detail" }
            }
          }
        },
        detail: {
          on: {
            REFRESH_ORDER: {
              invoke: "customsOrdersApi.getOrder",
              params: { id: "OrderView.id" },
              outputTo: "OrderView",
              onSuccess: { target: "detail" }
            },
            APPROVE_ORDER: {
              affordance: { model: "OrderView", operation: "customsOrdersApi.approveOrder" },
              invoke: "customsOrdersApi.approveOrder",
              params: { id: "OrderView.id" },
              outputTo: "OrderView",
              onSuccess: { target: "detail" }
            }
          }
        }
      }
    },
    routes: [
      { path: "/orders/new", state: "creating" },
      { path: "/orders/{id}", state: "detail", paramBindings: { id: "OrderView.id" } }
    ],
    surfaces: {
      root: {
        id: "CustomsDocWorkspace",
        archetype: "Workspace",
        regions: {
          primary: {
            id: "createForm",
            archetype: "Form",
            visibleInStates: ["creating"],
            model: "CreateOrderDraft",
            triggers: [{ intent: "SUBMIT_ORDER", role: "primary" }]
          },
          detail: {
            id: "detailView",
            archetype: "Form",
            visibleInStates: ["detail"],
            model: "OrderView",
            uiDelta: { fields: ["title", "status", "attachments", "approvalCertificate"] },
            triggers: [{ intent: "APPROVE_ORDER", role: "primary" }]
          }
        }
      }
    }
  };
}

describe("First-Class Claim-Check Document Architecture (Upload, Async AV/OCR Scan, Transition PDF Gen, WORM Freeze & RLS Download)", () => {
  it("1) enforces compile-time proofs for all/some/updateByKey item fields, generateDocuments, and documentBindings", () => {
    const skel = compileFromMemory({
      moduleDoc: buildCustomsDocumentBackend(),
      contracts: DOCUMENT_CONTRACTS
    });
    assert.equal(skel.adapterPlans.httpDocumentRoutes?.length, 2);
    assert.ok(skel.adapterPlans.documentTemplates?.["CustomsApprovalCertificatePdf"]);

    // Negative 1: Typo inside JSONLogic 'all' item predicate ('item.scanStauts') caught at compile time!
    assert.throws(
      () => {
        const bad = buildCustomsDocumentBackend();
        (
          ((bad["rules"] as JsonObj)["invariants"] as JsonObj)[
            "allAttachmentsMustBeClean"
          ] as JsonObj
        )["assert"] = {
          all: [
            { var: "entity.attachments" },
            { "==": [{ var: "item.scanStauts" }, "CLEAN"] }
          ]
        };
        compileFromMemory({ moduleDoc: bad, contracts: DOCUMENT_CONTRACTS });
      },
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
    );

    // Negative 2: generateDocuments targeting scalar string field ('title') instead of object/array DocumentRef
    assert.throws(
      () => {
        const bad = buildCustomsDocumentBackend();
        const readyOn = (
          (
            (
              (((bad["domain"] as JsonObj)["aggregates"] as JsonObj)["Order"] as JsonObj)[
                "stateMachine"
              ] as JsonObj
            )["states"] as JsonObj
          )["READY_FOR_APPROVAL"] as JsonObj
        )["on"] as JsonObj;
        ((readyOn["APPROVE"] as JsonObj)["generateDocuments"] as JsonObj) = {
          title: "CustomsApprovalCertificatePdf"
        };
        compileFromMemory({ moduleDoc: bad, contracts: DOCUMENT_CONTRACTS });
      },
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "PORT_CONTRACT_MISMATCH"
    );

    // Negative 3: documentBindings download referencing non-existent path param
    assert.throws(
      () => {
        const bad = buildCustomsDocumentBackend();
        (
          ((bad["inbound"] as JsonObj)["documentBindings"] as JsonObj)[
            "customsOrdersApi.downloadOrderDocument"
          ] as JsonObj
        )["blobIdParam"] = "missingParam";
        compileFromMemory({ moduleDoc: bad, contracts: DOCUMENT_CONTRACTS });
      },
      (err: unknown) => err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
    );
  });

  it("2) executes upload, async Kafka AV/OCR scan, auto-state advance, transition PDF generation, WORM lock & RLS/IDOR-protected download", async () => {
    const skeleton = compileFromMemory({
      moduleDoc: buildCustomsDocumentBackend(),
      contracts: DOCUMENT_CONTRACTS
    });

    const tmpDir = await mkdtemp(join(tmpdir(), "usm-worm-vault-"));
    const db = new DatabaseSync(":memory:");
    for (const stmt of generateSchemaDdl(skeleton)) db.exec(stmt);

    // Test real LocalFsBlobClaimCheckAdapter (on disk!) + InMemoryBlobClaimCheckAdapter parity
    const blobStore = new LocalFsBlobClaimCheckAdapter(tmpDir, {
      signingSecret: "swiss-post-customs-vault-secret-2026"
    });
    const docEffects = new BackendDocumentEffectAdapter(skeleton, blobStore);

    const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
    const uow = new SqliteUnitOfWorkAdapter(db);
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const lifecycle = new SqliteBackendLifecycleEffectAdapter(db, outbox, undefined, docEffects);
    const ctx = new NodeBackendContextAdapter();
    const machine = new SkeletonMachine(skeleton, {
      store,
      uow,
      effects: lifecycle,
      context: ctx,
      extensions: new MapExtensionAdapter()
    });

    const broker = new InMemoryKafkaBroker(2);
    const kafkaProducer = new GenericOpenApiKafkaOutboxProducerAdapter(db, skeleton, broker);
    const kafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, ctx, {
      dltProducer: broker
    });
    await kafkaConsumer.start(broker);

    const http = new GenericOpenApiHttpAdapter(machine, ctx, { blobStore });
    const { baseUrl } = await http.listen(0);

    try {
      const bernLeadHeaders = {
        "x-usm-subject": "lead-bern",
        "x-usm-roles": "TEAM_LEAD",
        "x-usm-claims": JSON.stringify({ teamId: "TEAM-BERN" })
      };
      const zurichLeadHeaders = {
        "x-usm-subject": "lead-zh",
        "x-usm-roles": "TEAM_LEAD",
        "x-usm-claims": JSON.stringify({ teamId: "TEAM-ZURICH" })
      };

      // A) Forbidden MIME (.exe) -> 415 BLOB_MIME_FORBIDDEN
      const forbiddenMimeRes = await fetch(`${baseUrl}/api/documents`, {
        method: "POST",
        headers: {
          ...bernLeadHeaders,
          "content-type": "application/x-msdownload",
          "x-document-filename": "malware.exe"
        },
        body: new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
      });
      assert.equal(forbiddenMimeRes.status, 415);

      // B) Stage two PDFs -> both receive scanStatus: "PENDING_SCAN" & SHA-256 checksum
      const stagePdf = async (name: string, text: string): Promise<JsonObj> => {
        const res = await fetch(`${baseUrl}/api/documents`, {
          method: "POST",
          headers: {
            ...bernLeadHeaders,
            "content-type": "application/pdf",
            "x-document-filename": encodeURIComponent(name)
          },
          body: new TextEncoder().encode(text)
        });
        assert.equal(res.status, 201);
        return (await res.json()) as JsonObj;
      };

      const cleanCustomsRef = await stagePdf(
        "zollformular-ch.pdf",
        "%PDF-1.4\nTARIFF:8471.30\nVALUE:4200 CHF\n%%EOF"
      );
      const infectedPdfRef = await stagePdf(
        "beilage-eicar.pdf",
        "%PDF-1.4\nEICAR-STANDARD-ANTIVIRUS-TEST\n%%EOF"
      );
      assert.equal(cleanCustomsRef["scanStatus"], "PENDING_SCAN");
      assert.equal(infectedPdfRef["scanStatus"], "PENDING_SCAN");

      // C) Create Customs Order for TEAM-BERN with both staged DocumentRefs -> lands in AWAITING_SCAN
      const createRes = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { ...bernLeadHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Zollsendung Genf -> Bern",
          teamId: "TEAM-BERN",
          internalAuditorNote: "GEHEIM-INTERN-999",
          attachments: [cleanCustomsRef, infectedPdfRef]
        })
      });
      assert.equal(createRes.status, 201);
      const createdOrder = (await createRes.json()) as JsonObj;
      const orderId = String(createdOrder["id"]);
      assert.equal(createdOrder["status"], "AWAITING_SCAN");

      // Downloading while PENDING_SCAN is blocked (409 BLOB_SCAN_PENDING)!
      const pendingDl = await fetch(
        `${baseUrl}/api/orders/${orderId}/documents/${String(cleanCustomsRef["blobId"])}`,
        { headers: bernLeadHeaders }
      );
      assert.equal(pendingDl.status, 409);

      // Trying to APPROVE while in AWAITING_SCAN is blocked (409 STATE_CONFLICT)!
      const prematureApprove = await fetch(`${baseUrl}/api/orders/${orderId}/approve`, {
        method: "POST",
        headers: bernLeadHeaders
      });
      assert.equal(prematureApprove.status, 409);

      // D) Async AV/OCR Worker finishes scanning:
      // 1) infectedPdfRef -> QUARANTINED
      await blobStore.updateScanStatus(String(infectedPdfRef["blobId"]), {
        scanStatus: "QUARANTINED"
      });
      await broker.sendBatch([
        {
          topic: "dms.scan-results.v1",
          key: orderId,
          value: JSON.stringify({
            orderId,
            blobId: infectedPdfRef["blobId"],
            scanStatus: "QUARANTINED"
          }),
          headers: {}
        }
      ]);

      // Download of quarantined document MUST fail with 423 BLOB_QUARANTINED!
      const quarantinedDl = await fetch(
        `${baseUrl}/api/orders/${orderId}/documents/${String(infectedPdfRef["blobId"])}`,
        { headers: bernLeadHeaders }
      );
      assert.equal(quarantinedDl.status, 423);

      // 2) cleanCustomsRef -> CLEAN + OCR extractedMeta -> Order still in AWAITING_SCAN because infectedPdfRef is QUARANTINED!
      await blobStore.updateScanStatus(String(cleanCustomsRef["blobId"]), {
        scanStatus: "CLEAN",
        extractedMeta: { tariffCode: "8471.30", declaredChf: 4200 }
      });
      await broker.sendBatch([
        {
          topic: "dms.scan-results.v1",
          key: orderId,
          value: JSON.stringify({
            orderId,
            blobId: cleanCustomsRef["blobId"],
            scanStatus: "CLEAN",
            extractedMeta: { tariffCode: "8471.30", declaredChf: 4200 }
          }),
          headers: {}
        }
      ]);

      const stillWaiting = (await (
        await fetch(`${baseUrl}/api/orders/${orderId}`, { headers: bernLeadHeaders })
      ).json()) as JsonObj;
      assert.equal(stillWaiting["status"], "AWAITING_SCAN");

      // Purge the quarantined attachment -> 'always' transition IMMEDIATELY advances Order to READY_FOR_APPROVAL!
      const keptCleanAttachment = (stillWaiting["attachments"] as readonly JsonObj[]).filter(
        (d) => d["blobId"] === cleanCustomsRef["blobId"]
      );
      const purgeRes = await fetch(`${baseUrl}/api/orders/${orderId}/purge-quarantined`, {
        method: "POST",
        headers: { ...bernLeadHeaders, "content-type": "application/json" },
        body: JSON.stringify({ attachments: keptCleanAttachment })
      });
      assert.equal(purgeRes.status, 200);
      const readyOrder = (await purgeRes.json()) as JsonObj;
      assert.equal(readyOrder["status"], "READY_FOR_APPROVAL");
      assert.deepEqual((readyOrder["attachments"] as readonly JsonObj[])[0]?.["extractedMeta"], {
        tariffCode: "8471.30",
        declaredChf: 4200
      });

      // Quarantined unattached blob CAN be deleted (not WORM-locked!)
      assert.equal(await blobStore.deleteBlob(String(infectedPdfRef["blobId"])), true);

      // E) APPROVE Transition -> Generates real PDF-1.4 CustomsApprovalCertificatePdf + WORM-locks ALL documents + emits Claim-Check Kafka event!
      const approveRes = await fetch(`${baseUrl}/api/orders/${orderId}/approve`, {
        method: "POST",
        headers: bernLeadHeaders
      });
      assert.equal(approveRes.status, 200);
      const approvedOrder = (await approveRes.json()) as JsonObj;
      assert.equal(approvedOrder["status"], "APPROVED");

      const certRef = approvedOrder["approvalCertificate"] as JsonObj;
      assert.ok(certRef);
      assert.equal(certRef["filename"], `zollfreigabe-${orderId}.pdf`);
      assert.equal(certRef["mimeType"], "application/pdf");
      assert.equal(certRef["wormLocked"], true);
      assert.equal(
        ((approvedOrder["attachments"] as readonly JsonObj[])[0] ?? {})["wormLocked"],
        true
      );

      // Both the uploaded customs PDF AND the generated certificate PDF are now WORM-locked on disk!
      await assert.rejects(
        () => blobStore.deleteBlob(String(cleanCustomsRef["blobId"])),
        (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_WORM_LOCKED"
      );
      await assert.rejects(
        () => blobStore.deleteBlob(String(certRef["blobId"])),
        (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_WORM_LOCKED"
      );

      // Relay Outbox -> Kafka and verify 100% Claim-Check (no raw binary bytes on Kafka, only DocumentRef!)
      const publishedCount = await kafkaProducer.publishPendingOutbox();
      assert.equal(publishedCount, 1);
      const kafkaMsg = JSON.parse(broker.readTopic("orders.approved.v1")[0]!.value) as JsonObj;
      assert.equal(
        (kafkaMsg["approvalCertificate"] as JsonObj)["sha256"],
        certRef["sha256"]
      );

      // F) RLS & IDOR-Proof Binary Download Verification!
      // 1) Authorized Bern TEAM_LEAD downloads generated PDF inline -> 200 OK, valid %PDF-1.4, internalAuditorNote NOT leaked!
      const certDlRes = await fetch(
        `${baseUrl}/api/orders/${orderId}/documents/${String(certRef["blobId"])}?disposition=inline`,
        { headers: bernLeadHeaders }
      );
      assert.equal(certDlRes.status, 200);
      assert.equal(certDlRes.headers.get("content-type"), "application/pdf");
      assert.equal(certDlRes.headers.get("etag"), `"${String(certRef["sha256"])}"`);
      assert.ok(certDlRes.headers.get("content-disposition")?.startsWith("inline;"));
      const pdfText = Buffer.from(await certDlRes.arrayBuffer()).toString("utf8");
      assert.ok(pdfText.startsWith("%PDF-1.4"));
      assert.ok(pdfText.includes("Zollsendung Genf -> Bern"));
      assert.equal(pdfText.includes("GEHEIM-INTERN-999"), false);

      // 2) Unauthorized Zürich TEAM_LEAD denied by Order's rowPolicies -> 403 FORBIDDEN!
      const zhForbiddenDl = await fetch(
        `${baseUrl}/api/orders/${orderId}/documents/${String(certRef["blobId"])}`,
        { headers: zurichLeadHeaders }
      );
      assert.equal(zhForbiddenDl.status, 403);

      // 3) IDOR / BOLA Attack: Zürich TEAM_LEAD creates own order and tries to fetch Bern's blobId via Zürich's orderId -> 404 NOT_FOUND!
      const zhDoc = await stagePdf("zh-doc.pdf", "%PDF-1.4\nZH\n%%EOF");
      const zhOrderRes = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { ...zurichLeadHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Zürich Sendung",
          teamId: "TEAM-ZURICH",
          attachments: [zhDoc]
        })
      });
      const zhOrderId = String(((await zhOrderRes.json()) as JsonObj)["id"]);
      const idorAttackRes = await fetch(
        `${baseUrl}/api/orders/${zhOrderId}/documents/${String(certRef["blobId"])}`,
        { headers: zurichLeadHeaders }
      );
      assert.equal(idorAttackRes.status, 404);

      // Verify InMemoryBlobClaimCheckAdapter WORM parity as well
      const memVault = new InMemoryBlobClaimCheckAdapter({
        signingSecret: "in-memory-worm-secret-2026"
      });
      const memRef = await memVault.stageUpload({
        filename: "beleg.pdf",
        mimeType: "application/pdf",
        bytes: new Uint8Array([1, 2, 3]),
        uploadedBy: "u1",
        wormLocked: true
      });
      await assert.rejects(
        () => memVault.deleteBlob(memRef.blobId),
        (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_WORM_LOCKED"
      );
    } finally {
      await http.drainAndClose(1000);
      db.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("3) drives document & documentList UI slots in Browser/Serverless Studio (0 node:* imports) & MCP Agent", async () => {
    const studio = createServerlessStudioRuntime({
      contracts: DOCUMENT_CONTRACTS,
      backendModules: [buildCustomsDocumentBackend()],
      frontendModule: buildCustomsDocumentFrontend(),
      initialPrincipal: {
        subject: "lead-bern",
        roles: ["TEAM_LEAD"],
        claims: { teamId: "TEAM-BERN" }
      }
    });

    try {
      const { doc, root } = createMiniDocument();
      const domAdapter = new WebDomDesignSystemAdapter({
        doc,
        machine: studio.frontendMachine,
        store: studio.frontendStore,
        projector: studio.projector,
        effects: studio.frontendEffects
      });
      const unmount = domAdapter.mount(root as unknown as HTMLElement);

      await studio.router.navigate("/orders/new");

      // 1. Client-side MIME pre-check rejects text/plain before network upload!
      const fileInput = root.findByAttr("data-usm-doc-input", "CreateOrderDraft.attachments")!;
      fileInput.files = [
        {
          name: "notiz.txt",
          type: "text/plain",
          size: 12,
          bytes: new TextEncoder().encode("forbidden")
        }
      ];
      fileInput.trigger("change");
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(studio.frontendStore.getSnapshot().lastProblemCode, "BLOB_MIME_FORBIDDEN");

      // 2. Upload first PDF via DOM <input type="file"> -> Web-Crypto SHA-256 Claim-Check in RAM!
      fileInput.files = [
        {
          name: "lieferschein.pdf",
          type: "application/pdf",
          size: 28,
          bytes: new TextEncoder().encode("%PDF-1.4\nLIEFERSCHEIN\n%%EOF")
        }
      ];
      fileInput.trigger("change");
      await new Promise((r) => setTimeout(r, 25));

      // 3. Upload second PDF via MCP Agent 'usm_upload_document' tool!
      const mcpUpload = await studio.mcpAgent.handleJsonRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "usm_upload_document",
          arguments: {
            model: "CreateOrderDraft",
            field: "attachments",
            filename: "handelsrechnung.pdf",
            mimeType: "application/pdf",
            contentText: "%PDF-1.4\nRECHNUNG\n%%EOF"
          }
        }
      });
      assert.equal((mcpUpload?.result as JsonObj)?.["isError"], false);

      const draft = studio.frontendStore.getSnapshot().bundle["CreateOrderDraft"] as JsonObj;
      const draftDocs = draft["attachments"] as readonly JsonObj[];
      assert.equal(draftDocs.length, 2);
      assert.equal(draftDocs[0]!["scanStatus"], "PENDING_SCAN");

      // Fill title & teamId and submit Order -> lands in detail view ('AWAITING_SCAN')
      await studio.frontendMachine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: {
          model: "CreateOrderDraft",
          patch: { title: "Studio Zollauftrag", teamId: "TEAM-BERN" }
        }
      });
      const subRes = await studio.frontendMachine.dispatch({ bindingId: "SUBMIT_ORDER" });
      assert.equal(subRes.ok, true);

      const orderView1 = studio.frontendStore.getSnapshot().bundle["OrderView"] as JsonObj;
      const studioOrderId = String(orderView1["id"]);
      assert.equal(orderView1["status"], "AWAITING_SCAN");

      // Simulate async scan completion in Studio RAM vault + backend transition -> auto-advances to READY_FOR_APPROVAL!
      const beMachine = studio.backendMachines.get("customs-document-orders")!;
      for (const dRef of draftDocs) {
        const bId = String(dRef["blobId"]);
        studio.blobVault.updateScanStatus(bId, { scanStatus: "CLEAN" });
        await beMachine.dispatch({
          bindingId: "message::onDocumentScanCompleted",
          targetId: studioOrderId,
          payload: { orderId: studioOrderId, blobId: bId, scanStatus: "CLEAN" }
        });
      }

      // Reload OrderView via declarative statechart REFRESH_ORDER and trigger APPROVE_ORDER -> generates approvalCertificate PDF & WORM-locks all blobs!
      const refreshRes = await studio.frontendMachine.dispatch({ bindingId: "REFRESH_ORDER" });
      assert.equal(refreshRes.ok, true);

      const uiApprove = await studio.frontendMachine.dispatch({ bindingId: "APPROVE_ORDER" });
      assert.equal(uiApprove.ok, true);

      const approvedView = studio.frontendStore.getSnapshot().bundle["OrderView"] as JsonObj;
      assert.equal(approvedView["status"], "APPROVED");
      const genCert = approvedView["approvalCertificate"] as JsonObj;
      assert.ok(genCert?.["blobId"]);
      assert.equal(genCert["wormLocked"], true);

      // Verify Studio RAM vault enforces WORM deletion lock!
      assert.throws(() => studio.blobVault.deleteBlob(String(genCert["blobId"])), /BLOB_WORM_LOCKED/);

      // Verify DOM rendered the WORM-locked certificate card with enabled download button and NO remove button!
      const certCard = root.findByAttr("data-usm-doc-blob", String(genCert["blobId"]))!;
      assert.ok(certCard);
      const certDlBtn = root.findByAttr("data-usm-doc-download", String(genCert["blobId"]))!;
      assert.equal(certDlBtn.disabled, false);
      assert.equal(root.findByAttr("data-usm-doc-remove", String(genCert["blobId"])), null);

      unmount();
    } finally {
      studio.dispose();
    }
  });
});
