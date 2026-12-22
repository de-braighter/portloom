import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SkeletonCompileError,
  compactUsmManifest,
  compileAndVerifyRuleLibrary,
  compileFromMemory,
  decompileJsonLogicToExpr,
  evalJsonLogic,
  parseUsmExpression,
  type JsonLogicAst,
  type JsonObj
} from "../src/index.js";

describe("USM Compile-Time Formula DSL ('= ...') & Lossless AST Decompiler", () => {
  it("1) parses arithmetic, boolean, null-coalescing, string concat, ranges, indexing, and let/if expressions to JsonLogicAst", () => {
    const scope: JsonObj = {
      order: {
        status: "submitted",
        lines: [
          { id: "L1", units: 10, rate: 50, active: true },
          { id: "L2", units: 4, rate: 100, active: false },
          { id: "L3", units: 6, rate: 75, active: true }
        ],
        discount: null,
        meta: { tag: "rush" }
      },
      annualCap: 800,
      principal: { roles: ["umbrella", "lead"] }
    };

    const guardAst = parseUsmExpression(
      "= order.status === 'submitted' && 'umbrella' in principal.roles && 'guest' not in principal.roles"
    );
    assert.equal(evalJsonLogic(guardAst, scope), true);

    const calcAst = parseUsmExpression(`=
      let
        activeLines = filter(order.lines, x => x.active && 0 < x.units <= 100),
        gross = reduce(activeLines, (acc, x) => acc + x.units * x.rate, 0),
        disc = order.discount ?? 50,
        net = min(gross - disc, annualCap)
      in {
        gross: gross,
        net: net,
        tag: upper(order.meta["tag"]),
        summary: "Netto CHF " ~ net ~ " (" ~ len(activeLines) ~ " Pos.)"
      }
    `);

    assert.deepEqual(evalJsonLogic(calcAst, scope), {
      gross: 950,
      net: 800,
      tag: "RUSH",
      summary: "Netto CHF 800 (2 Pos.)"
    });
  });

  it("2) preserves outer lambda bindings across nested collection HOFs without variable shadowing", () => {
    const nestedAst = parseUsmExpression(`=
      map(orgs, org => {
        id: org.id,
        total: sum(filter(reports, r => r.orgId === org.id && r.approved), "amount")
      })
    `);

    const res = evalJsonLogic(nestedAst, {
      orgs: [{ id: "kls" }, { id: "kl-zh" }],
      reports: [
        { orgId: "kls", amount: 120, approved: true },
        { orgId: "kl-zh", amount: 300, approved: true },
        { orgId: "kl-zh", amount: 90, approved: false },
        { orgId: "kls", amount: 80, approved: true }
      ]
    });

    assert.deepEqual(res, [
      { id: "kls", total: 200 },
      { id: "kl-zh", total: 300 }
    ]);
  });

  it("3) enforces all 5-pass compile-time type & path proofs on '= ...' formulas and rejects syntax errors cleanly", () => {
    assert.throws(
      () => parseUsmExpression("= let x = 10 in (x + )", "test.badSyntax"),
      (err: unknown) =>
        err instanceof SkeletonCompileError && err.code === "INVALID_EXPRESSION_SYNTAX"
    );

    const contract: JsonObj = {
      openapi: "3.1.0",
      info: { title: "Formula Proof API", version: "1.0.0" },
      paths: {
        "/invoices": {
          post: {
            operationId: "createInvoice",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Invoice" }
                }
              }
            },
            responses: {
              "201": {
                description: "Created",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Invoice" }
                  }
                }
              }
            }
          }
        }
      },
      components: {
        schemas: {
          Invoice: {
            type: "object",
            required: ["id", "status", "netAmount"],
            properties: {
              id: { type: "string" },
              status: { type: "string", enum: ["draft", "approved"] },
              netAmount: { type: "number" },
              grossAmount: { type: "number" },
              _actions: { type: "array", items: { type: "string" }, readOnly: true },
              _version: { type: "integer", readOnly: true }
            }
          }
        }
      }
    };

    const ruleLibDoc: JsonObj = {
      usmVersion: "1.0",
      kind: "RuleLibrary",
      library: "vat",
      version: "1.0.0",
      rules: {
        addSwissVat: {
          params: { net: { type: "number" }, rate: { type: "number" } },
          returns: "number",
          logic: "= round(net * (1 + rate), 2)",
          tests: [{ name: "8.1% VAT", given: { net: 100, rate: 0.081 }, expect: 108.1 }]
        }
      }
    };

    const verifiedLib = compileAndVerifyRuleLibrary(ruleLibDoc);
    assert.equal(Object.keys(verifiedLib.rules).length, 1);

    // Valid formula module compiles cleanly
    const validSkel = compileFromMemory({
      contracts: { api: contract },
      ruleLibraries: { vat: ruleLibDoc },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "billing-service",
        ruleLibraries: { vat: { source: "vat", version: "1.0.0" } },
        contracts: { api: { openapi: "api" } },
        domain: {
          aggregates: {
            Invoice: {
              schema: { $fromSchema: "api#/components/schemas/Invoice", delta: { exclude: ["_actions", "_version"] } },
              commands: { CreateInvoice: { $fromOperation: "api.createInvoice" } },
              stateMachine: {
                initial: "draft",
                createCommand: {
                  command: "CreateInvoice",
                  guard: "= command.netAmount >= 0"
                },
                states: {
                  draft: {},
                  approved: {}
                }
              }
            }
          }
        },
        rules: {
          derivations: {
            "Invoice.grossAmount": "= useRule('vat.addSwissVat', { net: Invoice.netAmount, rate: 0.081 })"
          }
        },
        inbound: {
          openapiBindings: {
            "api.createInvoice": { aggregate: "Invoice", kind: "create" }
          }
        },
        outbound: {
          persistence: { Invoice: { table: "invoices", idStrategy: "assigned" } }
        }
      }
    });
    assert.equal(validSkel.moduleId, "billing-service");

    // Typo in field path inside '= ...' formula is caught at compile-time with UNKNOWN_VAR_PATH!
    assert.throws(
      () =>
        compileFromMemory({
          contracts: { api: contract },
          moduleDoc: {
            usmVersion: "1.0",
            kind: "FrontendModule",
            module: "billing-ui",
            contracts: { api: { openapi: "api" } },
            models: {
              InvoiceView: { $fromSchema: "api#/components/schemas/Invoice" }
            },
            stateMachine: {
              initial: "view",
              states: { view: {} }
            },
            surfaces: {
              root: {
                id: "main",
                archetype: "ReadView",
                model: "InvoiceView",
                visibleWhen: "= InvoiceView.nonExistentField === 'draft'"
              }
            }
          }
        }),
      (err: unknown) =>
        err instanceof SkeletonCompileError && err.code === "UNKNOWN_VAR_PATH"
    );
  });

  it("4) round-trips complex JsonLogic ASTs via decompileJsonLogicToExpr and compacts manifests losslessly", () => {
    const originalAst: JsonLogicAst = {
      let: [
        {
          catMap: {
            fromEntries: [
              { coalesce: [{ var: "categories" }, []] },
              { var: "item.id" },
              { var: "item" }
            ]
          },
          filtered: {
            filter: [
              { coalesce: [{ var: "entries" }, []] },
              {
                and: [
                  { "!==": [{ get: [{ var: "catMap" }, { var: "item.category" }] }, null] },
                  { "!": { in: [{ var: "item.id" }, { var: "excludedIds" }] } }
                ]
              }
            ]
          }
        },
        {
          if: [
            { ">": [{ len: [{ var: "filtered" }] }, 0] },
            {
              obj: {
                ok: true,
                totalHours: { sum: [{ var: "filtered" }, "hours"] }
              }
            },
            {
              obj: {
                ok: false,
                totalHours: 0
              }
            }
          ]
        }
      ]
    };

    const formula = decompileJsonLogicToExpr(originalAst);
    assert.equal(formula.startsWith("= let"), true);
    const reparsed = parseUsmExpression(formula);

    const sampleInput: JsonObj = {
      categories: [{ id: "sc", label: "Sozialberatung" }],
      excludedIds: ["e2"],
      entries: [
        { id: "e1", category: "sc", hours: 12 },
        { id: "e2", category: "sc", hours: 99 },
        { id: "e3", category: "unknown", hours: 50 }
      ]
    };
    assert.deepEqual(evalJsonLogic(reparsed, sampleInput), evalJsonLogic(originalAst, sampleInput));

    const rawLib: JsonObj = {
      usmVersion: "1.0",
      kind: "RuleLibrary",
      library: "demo",
      version: "1.0.0",
      rules: {
        calc: {
          params: {
            categories: { type: "array" },
            excludedIds: { type: "array" },
            entries: { type: "array" }
          },
          returns: "object",
          logic: originalAst,
          tests: [{ name: "t1", given: sampleInput, expect: { ok: true, totalHours: 12 } }]
        }
      }
    };

    const { compacted, convertedCount } = compactUsmManifest(rawLib);
    assert.equal(convertedCount, 1);
    const verifiedCompacted = compileAndVerifyRuleLibrary(compacted);
    assert.equal(Object.keys(verifiedCompacted.rules).length, 1);
  });
});
