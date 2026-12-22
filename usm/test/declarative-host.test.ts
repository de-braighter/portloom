import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import {
  ProductionBootSecurityError,
  SkeletonCompileError,
  runUsmCli,
  startDeclarativeUsmHost,
  verifyHostManifestFile,
  type JsonObj
} from "../src/index.js";

function writeYaml(filePath: string, doc: JsonObj): void {
  writeFileSync(filePath, stringifyYaml(doc), "utf8");
}

function scaffoldMiniHexagonApp(dir: string): {
  readonly hostYamlPath: string;
} {
  writeYaml(resolve(dir, "tickets.openapi.yaml"), {
    openapi: "3.1.0",
    info: { title: "Tickets API", version: "1.0.0" },
    paths: {
      "/api/tickets": {
        get: {
          operationId: "listTickets",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      data: {
                        type: "array",
                        items: { $ref: "#/components/schemas/Ticket" }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        post: {
          operationId: "openTicket",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Ticket" }
              }
            }
          },
          responses: {
            "201": {
              description: "Created",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Ticket" }
                }
              }
            }
          }
        }
      },
      "/api/tickets/{id}": {
        get: {
          operationId: "getTicket",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Ticket" }
                }
              }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        Ticket: {
          type: "object",
          required: ["id", "title"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            status: { type: "string", enum: ["open", "closed"], readOnly: true },
            _actions: { type: "array", items: { type: "string" }, readOnly: true },
            _version: { type: "integer", readOnly: true }
          }
        }
      }
    }
  });

  writeYaml(resolve(dir, "tickets.backend.yaml"), {
    usmVersion: "1.0",
    kind: "BackendModule",
    module: "tickets-service",
    contracts: {
      ticketsApi: { openapi: "./tickets.openapi.yaml" }
    },
    domain: {
      aggregates: {
        Ticket: {
          schema: {
            $fromSchema: "ticketsApi#/components/schemas/Ticket",
            delta: { exclude: ["_actions", "_version"] }
          },
          commands: {
            OpenTicket: { $fromOperation: "ticketsApi.openTicket" }
          },
          stateMachine: {
            initial: "open",
            createCommand: { command: "OpenTicket" },
            states: {
              open: {},
              closed: {}
            }
          }
        }
      }
    },
    inbound: {
      openapiBindings: {
        "ticketsApi.listTickets": { aggregate: "Ticket", kind: "search" },
        "ticketsApi.openTicket": { aggregate: "Ticket", kind: "create" },
        "ticketsApi.getTicket": { aggregate: "Ticket", kind: "read" }
      }
    },
    outbound: {
      persistence: {
        Ticket: { table: "tickets", idStrategy: "assigned" }
      }
    }
  });

  writeYaml(resolve(dir, "tickets.frontend.yaml"), {
    usmVersion: "1.0",
    kind: "FrontendModule",
    module: "tickets-ui",
    theme: { preset: "stone" },
    shell: {
      brandIcon: "✓",
      titleKey: "tickets-ui.brand"
    },
    contracts: {
      ticketsApi: { openapi: "./tickets.openapi.yaml" }
    },
    models: {
      TicketRow: { $fromSchema: "ticketsApi#/components/schemas/Ticket" }
    },
    stateMachine: {
      initial: "list",
      states: {
        list: {
          entry: [{ invoke: "ticketsApi.listTickets", outputTo: "TicketRow" }]
        }
      }
    },
    routes: [{ path: "/tickets", state: "list" }],
    surfaces: {
      root: {
        id: "main",
        archetype: "Table",
        model: "TicketRow",
        uiDelta: { columns: ["id", "title", "status"] }
      }
    }
  });

  writeYaml(resolve(dir, "tickets.i18n.yaml"), {
    usmVersion: "1.0",
    kind: "I18nCatalog",
    catalog: "tickets-i18n",
    defaultLocale: "de",
    locales: ["de", "fr"],
    includeUiLabels: true,
    modules: ["./tickets.backend.yaml", "./tickets.frontend.yaml"],
    messages: {
      de: {
        "tickets-ui.brand": "TicketDesk",
        "tickets-ui.TicketRow.id.label": "Nr.",
        "tickets-ui.TicketRow.title.label": "Titel",
        "tickets-ui.TicketRow.status.label": "Status"
      },
      fr: {
        "tickets-ui.brand": "GuichetTickets",
        "tickets-ui.TicketRow.id.label": "N°",
        "tickets-ui.TicketRow.title.label": "Titre",
        "tickets-ui.TicketRow.status.label": "Statut"
      }
    }
  });

  writeYaml(resolve(dir, "demo.seed.usm.yaml"), {
    usmVersion: "1.0",
    kind: "VerificationSuite",
    suite: "tickets-demo-seed",
    contracts: {
      ticketsApi: { openapi: "./tickets.openapi.yaml" }
    },
    actors: {
      admin: { subject: "alice@example.org", roles: ["admin"] }
    },
    scenarios: [
      {
        name: "seed initial demo ticket",
        steps: [
          {
            actor: "admin",
            callOperation: "ticketsApi.openTicket",
            body: { id: "T-100", title: "Seeded from YAML suite" },
            expectStatus: 201
          }
        ]
      }
    ]
  });

  const hostYamlPath = resolve(dir, "tickets.host.yaml");
  writeYaml(hostYamlPath, {
    usmVersion: "1.0",
    kind: "HostManifest",
    host: "tickets-zero-code-host",
    assembly: {
      backendModules: ["./tickets.backend.yaml"],
      frontendModule: "./tickets.frontend.yaml",
      i18nCatalog: "./tickets.i18n.yaml",
      defaultLocale: "de"
    },
    defaultProfile: "dev",
    profiles: {
      dev: {
        mode: "workbench",
        http: { host: "127.0.0.1", port: "${PORT:-0}" },
        storage: { adapter: "sqlite", path: ":memory:" },
        defaultPrincipal: { subject: "alice@example.org", roles: ["admin"] },
        personas: [
          {
            label: "Alice Admin",
            subject: "alice@example.org",
            roles: ["admin"],
            homeRoute: "/tickets"
          }
        ],
        bootstrap: {
          seedSuites: ["./demo.seed.usm.yaml"],
          ensureRecords: [
            {
              readOperation: "ticketsApi.getTicket",
              targetId: "T-BOOT",
              ifMissingCall: "ticketsApi.openTicket",
              body: { id: "T-BOOT", title: "Boot Ticket (${BOOT_MODE:-standard})" }
            }
          ]
        }
      },
      production: {
        mode: "production",
        http: { host: "127.0.0.1", port: 0, serveFrontend: true },
        security: {
          mode: "${SEC_MODE:-oidc}",
          oidc: { jwksUrl: "${OIDC_JWKS_URL:-}" },
          systemPrincipal: { subject: "system@example.org", roles: ["admin"] }
        },
        storage: { adapter: "sqlite", path: ":memory:" },
        blobs: {
          adapter: "s3",
          endpoint: "http://s3.local:5000",
          region: "eu-central-1",
          bucket: "tickets-worm-vault",
          accessKeyId: "AKIATEST",
          secretAccessKey: "secret-test-key",
          signingSecret: "${BLOB_SIGNING_SECRET}",
          objectLockMode: "GOVERNANCE",
          objectLockRetentionDays: 3650,
          ensureBucket: true
        },
        messaging: { adapter: "in-memory" },
        bootstrap: {
          ensureRecords: [
            {
              readOperation: "ticketsApi.getTicket",
              targetId: "T-PROD",
              ifMissingCall: "ticketsApi.openTicket",
              body: { id: "T-PROD", title: "Production Boot Record" }
            }
          ]
        }
      }
    }
  });

  return { hostYamlPath };
}

describe("Declarative Hexagon Zero-Code HostManifest ('usm host' & 'usm check')", () => {
  it("1) statically proves HostManifest via verifyHostManifestFile & 'usm check' and catches typos at compile time", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "usm-decl-host-check-"));
    try {
      const { hostYamlPath } = scaffoldMiniHexagonApp(dir);

      // Static check succeeds offline even though BLOB_SIGNING_SECRET has no default!
      const verified = verifyHostManifestFile(hostYamlPath, {});
      assert.equal(verified.host, "tickets-zero-code-host");
      assert.deepEqual(verified.profileNames, ["dev", "production"]);

      const outLines: string[] = [];
      const exitCode = await runUsmCli(["check", hostYamlPath], {
        stdout: (m) => outLines.push(m),
        stderr: (m) => outLines.push(m)
      });
      assert.equal(exitCode, 0);
      assert.ok(outLines.some((l) => l.includes("OK [HostManifest] tickets-zero-code-host")));

      // Misspelled ensureRecords operation fails at compile time with UNKNOWN_CONTRACT_OR_OPERATION
      const badOpHost = resolve(dir, "bad-op.host.yaml");
      writeYaml(badOpHost, {
        usmVersion: "1.0",
        kind: "HostManifest",
        host: "bad-host",
        assembly: {
          backendModules: ["./tickets.backend.yaml"],
          frontendModule: "./tickets.frontend.yaml"
        },
        defaultProfile: "dev",
        profiles: {
          dev: {
            mode: "workbench",
            bootstrap: {
              ensureRecords: [
                {
                  readOperation: "ticketsApi.nonExistentRead",
                  targetId: "1",
                  ifMissingCall: "ticketsApi.openTicket",
                  body: {}
                }
              ]
            }
          }
        }
      });
      assert.throws(
        () => verifyHostManifestFile(badOpHost),
        (err: unknown) =>
          err instanceof SkeletonCompileError && err.code === "UNKNOWN_CONTRACT_OR_OPERATION"
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("2) boots workbench & production profiles with 0 lines of JS glue, enforces fail-closed OIDC, initializes S3 WORM bucket, and serves Stone Edge UI", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "usm-decl-host-run-"));
    try {
      const { hostYamlPath } = scaffoldMiniHexagonApp(dir);

      // A) Workbench profile: executes declarative seedSuite + ensureRecords with env interpolation
      const wb = await startDeclarativeUsmHost(hostYamlPath, {
        profile: "dev",
        port: 0,
        env: { BOOT_MODE: "practice" }
      });
      try {
        const listRes = await fetch(`${wb.baseUrl}/api/tickets`);
        assert.equal(listRes.status, 200);
        const listBody = (await listRes.json()) as { readonly data: readonly JsonObj[] };
        assert.equal(listBody.data.length, 2);
        assert.ok(listBody.data.some((t) => t["id"] === "T-100"));
        assert.ok(
          listBody.data.some(
            (t) => t["id"] === "T-BOOT" && t["title"] === "Boot Ticket (practice)"
          )
        );
      } finally {
        await wb.close();
      }

      // B) Production profile fails fast if required env var BLOB_SIGNING_SECRET is missing
      await assert.rejects(
        () =>
          startDeclarativeUsmHost(hostYamlPath, {
            profile: "production",
            env: {},
            installSignalHandlers: false
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.message.includes("BLOB_SIGNING_SECRET")
      );

      // C) Production profile fails closed when security.mode=oidc without JWKS
      const s3BucketCalls: { readonly url: string; readonly lockHeader: string | null }[] = [];
      const mockS3Fetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        const hdrs = new Headers(init?.headers);
        s3BucketCalls.push({
          url,
          lockHeader: hdrs.get("x-amz-bucket-object-lock-enabled")
        });
        return new Response("", { status: 409 }); // BucketAlreadyOwnedByYou -> idempotent success
      };

      await assert.rejects(
        () =>
          startDeclarativeUsmHost(hostYamlPath, {
            profile: "production",
            env: { BLOB_SIGNING_SECRET: "prod-hmac-secret-2026" },
            installSignalHandlers: false,
            drivers: { s3FetchImpl: mockS3Fetch }
          }),
        (err: unknown) => err instanceof ProductionBootSecurityError
      );
      assert.equal(s3BucketCalls.length, 1);
      assert.equal(s3BucketCalls[0]!.lockHeader, "true");

      // D) Production profile with explicit local smoke mode serves Edge Stone UI, /readyz, API & blocks traversal
      const prod = await startDeclarativeUsmHost(hostYamlPath, {
        profile: "production",
        port: 0,
        env: {
          BLOB_SIGNING_SECRET: "prod-hmac-secret-2026",
          SEC_MODE: "explicit-insecure-local-dev"
        },
        installSignalHandlers: false,
        drivers: { s3FetchImpl: mockS3Fetch }
      });
      try {
        const htmlRes = await fetch(`${prod.baseUrl}/`);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.ok(html.includes("<title>TicketDesk</title>"));
        assert.ok(html.includes('id="locale-select"'));
        // No dev-only persona selector or SQL inspector in production HTML!
        assert.equal(html.includes("persona-select"), false);
        assert.equal(html.includes("toggle-inspector"), false);

        const traversalRes = await fetch(`${prod.baseUrl}/__usm/js/..%2F..%2Fpackage.json`);
        assert.equal(traversalRes.status, 403);

        const readyRes = await fetch(`${prod.baseUrl}/readyz`);
        assert.equal(readyRes.status, 200);

        const prodTicketsRes = await fetch(`${prod.baseUrl}/api/tickets`, {
          headers: { "x-usm-subject": "system@example.org", "x-usm-roles": "admin" }
        });
        assert.equal(prodTicketsRes.status, 200);
        const prodTickets = (await prodTicketsRes.json()) as { readonly data: readonly JsonObj[] };
        assert.equal(prodTickets.data.length, 1);
        assert.equal(prodTickets.data[0]!["id"], "T-PROD");
      } finally {
        await prod.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
