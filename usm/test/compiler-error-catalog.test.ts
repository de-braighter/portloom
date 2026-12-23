import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SkeletonCompileError,
  compileAndVerifyRuleLibrary,
  compileFromMemory,
  parseIsoDurationToMs,
  parseOpenApiContract,
  type CompileErrorCode,
  type JsonObj
} from "../src/index.js";

function expectCompileError(fn: () => unknown, expectedCode: CompileErrorCode): SkeletonCompileError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof SkeletonCompileError,
    `Expected SkeletonCompileError(${expectedCode}), got ${String(caught)}`
  );
  assert.equal(caught.code, expectedCode);
  return caught;
}

const MIN_CONTRACT: JsonObj = {
  openapi: "3.1.0",
  info: { title: "Catalog Contract", version: "1.0.0" },
  paths: {
    "/items": {
      post: {
        operationId: "createItem",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateItemReq" }
            }
          }
        },
        responses: {
          "201": {
            description: "Created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ItemDto" }
              }
            }
          }
        }
      },
      get: {
        operationId: "listItems",
        responses: { "200": { description: "OK" } }
      }
    },
    "/items/{id}/submit": {
      post: {
        operationId: "submitItem",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "OK" } }
      }
    }
  },
  components: {
    schemas: {
      CreateItemReq: {
        type: "object",
        required: ["code", "qty"],
        properties: {
          code: { type: "string", minLength: 3, maxLength: 10 },
          qty: { type: "integer", minimum: 1, maximum: 50 },
          tier: { type: "string", enum: ["BASIC", "PRO"] }
        }
      },
      ItemDto: {
        type: "object",
        required: ["id", "code", "qty"],
        properties: {
          id: { type: "string" },
          code: { type: "string", minLength: 3, maxLength: 10 },
          qty: { type: "integer", minimum: 1, maximum: 50 },
          tier: { type: "string", enum: ["BASIC", "PRO"] },
          _actions: { type: "array", readOnly: true, items: { type: "string" } },
          _version: { type: "integer", readOnly: true }
        }
      },
      PlainDtoWithoutAffordance: {
        type: "object",
        properties: {
          id: { type: "string" },
          label: { type: "string" }
        }
      }
    }
  }
};

const VALID_RULE_LIB: JsonObj = {
  usmVersion: "1.0",
  kind: "RuleLibrary",
  library: "math-rules",
  version: "1.0.0",
  rules: {
    atLeast: {
      params: {
        value: { type: "number" },
        min: { type: "number" }
      },
      returns: "boolean",
      defaultErrorKey: "math.tooSmall",
      logic: { ">=": [{ var: "value" }, { var: "min" }] },
      tests: [
        { name: "passes when >= min", given: { value: 10, min: 5 }, expect: true },
        { name: "fails when < min", given: { value: 2, min: 5 }, expect: false }
      ]
    }
  }
};

describe("Compiler & Linker Negative Test Catalog — All 17 CompileErrorCodes", () => {
  describe("1. Headers, RuleLibraries & $useRule Typechecking", () => {
    it("rejects invalid module & RuleLibrary headers with INVALID_MODULE_HEADER", () => {
      expectCompileError(
        () => compileFromMemory({ moduleDoc: { usmVersion: "1.0", kind: "UnknownKind" } }),
        "INVALID_MODULE_HEADER"
      );
      expectCompileError(
        () => compileFromMemory({ moduleDoc: { usmVersion: "2.0", kind: "BackendModule", module: "x" } }),
        "INVALID_MODULE_HEADER"
      );
      expectCompileError(
        () => compileFromMemory({ moduleDoc: { usmVersion: "2.0", kind: "FrontendModule", module: "x" } }),
        "INVALID_MODULE_HEADER"
      );
      expectCompileError(
        () => compileAndVerifyRuleLibrary({ usmVersion: "1.0", kind: "Wrong" }),
        "INVALID_MODULE_HEADER"
      );
      expectCompileError(
        () => compileAndVerifyRuleLibrary({ usmVersion: "1.0", kind: "RuleLibrary", library: "", rules: {} }),
        "INVALID_MODULE_HEADER"
      );
    });

    it("rejects RuleLibrary rules without self-tests or with failing self-tests via RULE_SELF_TEST_FAILED", () => {
      expectCompileError(
        () =>
          compileAndVerifyRuleLibrary({
            usmVersion: "1.0",
            kind: "RuleLibrary",
            library: "empty-tests",
            version: "1.0.0",
            rules: {
              alwaysTrue: { params: {}, logic: true, tests: [] }
            }
          }),
        "RULE_SELF_TEST_FAILED"
      );

      expectCompileError(
        () =>
          compileAndVerifyRuleLibrary({
            usmVersion: "1.0",
            kind: "RuleLibrary",
            library: "bad-tests",
            version: "1.0.0",
            rules: {
              badMath: {
                params: { x: { type: "number" } },
                logic: { ">": [{ var: "x" }, 10] },
                tests: [{ name: "wrong expectation", given: { x: 3 }, expect: true }]
              }
            }
          }),
        "RULE_SELF_TEST_FAILED"
      );
    });

    it("rejects undeclared RuleLibrary parameter references with UNKNOWN_VAR_PATH", () => {
      expectCompileError(
        () =>
          compileAndVerifyRuleLibrary({
            usmVersion: "1.0",
            kind: "RuleLibrary",
            library: "undeclared-var",
            version: "1.0.0",
            rules: {
              leak: {
                params: { x: { type: "number" } },
                logic: { ">": [{ var: "undeclaredParam" }, 0] },
                tests: [{ name: "t1", given: { x: 1 }, expect: false }]
              }
            }
          }),
        "UNKNOWN_VAR_PATH"
      );
    });

    it("rejects missing ruleLibraries, malformed $useRule, or unknown rule names with UNKNOWN_RULE_REFERENCE", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              ruleLibraries: { missingLib: { source: "./missing.rules.yaml" } }
            }
          }),
        "UNKNOWN_RULE_REFERENCE"
      );

      for (const badRef of ["noDotRef", "unknownAlias.atLeast", "math.noSuchRule"]) {
        expectCompileError(
          () =>
            compileFromMemory({
              ruleLibraries: { math: VALID_RULE_LIB },
              moduleDoc: {
                usmVersion: "1.0",
                kind: "BackendModule",
                module: "m",
                ruleLibraries: { math: { source: "math" } },
                domain: {
                  aggregates: {
                    Item: {
                      schema: { type: "object", properties: { qty: { type: "number" } } },
                      stateMachine: {
                        initial: "A",
                        states: { A: { on: { GO: { target: "A", guard: "g1" } } } }
                      }
                    }
                  }
                },
                rules: {
                  guards: {
                    g1: { $useRule: badRef, with: { value: { var: "entity.qty" }, min: 1 } }
                  }
                }
              }
            }),
          "UNKNOWN_RULE_REFERENCE"
        );
      }
    });

    it("rejects missing or unknown $useRule parameters with RULE_PARAM_MISMATCH and wrong types with RULE_PARAM_TYPE_MISMATCH", () => {
      const makeWith = (withObj: JsonObj) => () =>
        compileFromMemory({
          ruleLibraries: { math: VALID_RULE_LIB },
          moduleDoc: {
            usmVersion: "1.0",
            kind: "BackendModule",
            module: "m",
            ruleLibraries: { math: { source: "math" } },
            domain: {
              aggregates: {
                Item: {
                  schema: {
                    type: "object",
                    properties: { qty: { type: "number" }, label: { type: "string" } }
                  },
                  stateMachine: {
                    initial: "A",
                    states: { A: { on: { GO: { target: "A", guard: "g1" } } } }
                  }
                }
              }
            },
            rules: {
              guards: {
                g1: { $useRule: "math.atLeast", with: withObj }
              }
            }
          }
        });

      expectCompileError(makeWith({ value: { var: "entity.qty" } }), "RULE_PARAM_MISMATCH");
      expectCompileError(
        makeWith({ value: { var: "entity.qty" }, min: 1, extraParam: 2 }),
        "RULE_PARAM_MISMATCH"
      );
      expectCompileError(
        makeWith({ value: { var: "entity.label" }, min: 1 }),
        "RULE_PARAM_TYPE_MISMATCH"
      );
    });

    it("rejects numeric operators applied to string/boolean fields with OPERATOR_TYPE_MISMATCH", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: {
                aggregates: {
                  Item: {
                    schema: { type: "object", properties: { name: { type: "string" } } },
                    stateMachine: {
                      initial: "A",
                      states: { A: { on: { GO: { target: "A", guard: "badOp" } } } }
                    }
                  }
                }
              },
              rules: {
                guards: {
                  badOp: { "+": [{ var: "entity.name" }, 5] }
                }
              }
            }
          }),
        "OPERATOR_TYPE_MISMATCH"
      );
    });

    it("detects cyclic derivations across both entity.* and AggregateName.* aliases with DERIVATION_CYCLE", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              domain: {
                aggregates: {
                  Order: {
                    schema: {
                      type: "object",
                      properties: { a: { type: "number" }, b: { type: "number" } }
                    }
                  }
                }
              },
              rules: {
                derivations: {
                  "Order.a": { "+": [{ var: "Order.b" }, 1] },
                  "Order.b": { "+": [{ var: "entity.a" }, 1] }
                }
              }
            }
          }),
        "DERIVATION_CYCLE"
      );
    });
  });

  describe("2. OpenAPI Contract Resolution & All 6 Monotonic Narrowing Rules", () => {
    it("rejects missing contracts, external/broken $ref pointers, bad $fromSchema, and unknown operations with UNKNOWN_CONTRACT_OR_OPERATION", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "m",
              contracts: { api: { openapi: "missing" } }
            }
          }),
        "UNKNOWN_CONTRACT_OR_OPERATION"
      );

      expectCompileError(
        () =>
          parseOpenApiContract("api", {
            openapi: "3.1.0",
            components: { schemas: { X: { $ref: "https://external.example/x.json" } } }
          }),
        "UNKNOWN_CONTRACT_OR_OPERATION"
      );

      expectCompileError(
        () =>
          parseOpenApiContract("api", {
            openapi: "3.1.0",
            components: { schemas: { X: { $ref: "#/components/schemas/NonExistent" } } }
          }),
        "UNKNOWN_CONTRACT_OR_OPERATION"
      );

      // Cyclic $ref A -> B -> A must fail cleanly without infinite recursion!
      expectCompileError(
        () =>
          parseOpenApiContract("api", {
            openapi: "3.1.0",
            components: {
              schemas: {
                A: { $ref: "#/components/schemas/B" },
                B: { $ref: "#/components/schemas/A" }
              }
            }
          }),
        "UNKNOWN_CONTRACT_OR_OPERATION"
      );

      // Valid chained $ref Alias -> RealSchema must fold properties accurately!
      const chained = parseOpenApiContract("api", {
        openapi: "3.1.0",
        components: {
          schemas: {
            Real: { type: "object", properties: { title: { type: "string" } } },
            Alias: { $ref: "#/components/schemas/Real" }
          }
        }
      });
      assert.equal(chained.schemas["Alias"]?.["title"]?.type, "string");

      for (const badSchemaRef of ["badFormat", "unknownAlias#/components/schemas/ItemDto", "api#/components/schemas/MissingDto"]) {
        expectCompileError(
          () =>
            compileFromMemory({
              contracts: { api: MIN_CONTRACT },
              moduleDoc: {
                usmVersion: "1.0",
                kind: "FrontendModule",
                module: "fe",
                contracts: { api: { openapi: "api" } },
                models: { M: { $fromSchema: badSchemaRef } },
                stateMachine: { initial: "idle", states: { idle: {} } },
                surfaces: { root: { archetype: "Workspace" } }
              }
            }),
          "UNKNOWN_CONTRACT_OR_OPERATION"
        );
      }

      for (const badOpRef of ["noDotOp", "unknownContract.createItem", "api.noSuchOperation"]) {
        expectCompileError(
          () =>
            compileFromMemory({
              contracts: { api: MIN_CONTRACT },
              moduleDoc: {
                usmVersion: "1.0",
                kind: "FrontendModule",
                module: "fe",
                contracts: { api: { openapi: "api" } },
                models: { M: { $fromOperation: badOpRef } },
                stateMachine: { initial: "idle", states: { idle: {} } },
                surfaces: { root: { archetype: "Workspace" } }
              }
            }),
          "UNKNOWN_CONTRACT_OR_OPERATION"
        );
      }
    });

    it("enforces all 6 NON_MONOTONIC_CONSTRAINT checks (required, minLength, maxLength, minimum, maximum, enum)", () => {
      const narrowCases: readonly JsonObj[] = [
        { code: { required: false } }, // relaxing required=true -> false
        { code: { minLength: 1 } }, // weaker than minLength: 3
        { code: { maxLength: 50 } }, // exceeds maxLength: 10
        { qty: { minimum: 0 } }, // weaker than minimum: 1
        { qty: { maximum: 999 } }, // exceeds maximum: 50
        { tier: { enum: ["BASIC", "ULTRA_ILLEGAL"] } } // outside ["BASIC", "PRO"]
      ];

      for (const narrow of narrowCases) {
        expectCompileError(
          () =>
            compileFromMemory({
              contracts: { api: MIN_CONTRACT },
              moduleDoc: {
                usmVersion: "1.0",
                kind: "FrontendModule",
                module: "fe",
                contracts: { api: { openapi: "api" } },
                models: {
                  Draft: {
                    $fromOperation: "api.createItem",
                    delta: { narrow }
                  }
                },
                stateMachine: { initial: "idle", states: { idle: {} } },
                surfaces: { root: { archetype: "Workspace" } }
              }
            }),
          "NON_MONOTONIC_CONSTRAINT"
        );
      }
    });
  });

  describe("3. Backend State Machine, Timer, Reachability, Policy & Port Mismatch Proofs", () => {
    it("rejects invalid ISO-8601 timer durations with INVALID_TIMER_DURATION and parses valid P/PT durations", () => {
      assert.equal(parseIsoDurationToMs("PT30S", "test"), 30_000);
      assert.equal(parseIsoDurationToMs("P2DT1H", "test"), (49 * 3600) * 1000);
      expectCompileError(() => parseIsoDurationToMs("24hours", "test"), "INVALID_TIMER_DURATION");
      expectCompileError(() => parseIsoDurationToMs("PT0S", "test"), "INVALID_TIMER_DURATION");
    });

    it("rejects unknown backend initial state, transition target, and timer intent with UNKNOWN_STATE_TARGET", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: { schema: { type: "object" }, stateMachine: { initial: "MISSING", states: { OPEN: {} } } }
                }
              }
            }
          }),
        "UNKNOWN_STATE_TARGET"
      );

      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: {
                    schema: { type: "object" },
                    stateMachine: {
                      initial: "OPEN",
                      states: { OPEN: { on: { GO: { target: "GHOST" } } } }
                    }
                  }
                }
              }
            }
          }),
        "UNKNOWN_STATE_TARGET"
      );

      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: {
                    schema: { type: "object" },
                    stateMachine: {
                      initial: "OPEN",
                      states: {
                        OPEN: {
                          timers: [{ id: "t1", after: "PT5M", intent: "NO_SUCH_INTENT" }]
                        }
                      }
                    }
                  }
                }
              }
            }
          }),
        "UNKNOWN_STATE_TARGET"
      );
    });

    it("rejects unreachable non-final backend subgraphs with UNREACHABLE_STATE", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: {
                    schema: { type: "object" },
                    stateMachine: {
                      initial: "OPEN",
                      states: {
                        OPEN: { final: true },
                        ISLAND: { on: { LOOP: { target: "ISLAND" } } }
                      }
                    }
                  }
                }
              }
            }
          }),
        "UNREACHABLE_STATE"
      );
    });

    it("rejects broken backend ports (unknown command, outboxEvent, externalPort, aggregate binding) with PORT_CONTRACT_MISMATCH", () => {
      // Unknown createCommand
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: {
                    schema: { type: "object" },
                    stateMachine: {
                      initial: "OPEN",
                      createCommand: { command: "MissingCmd" },
                      states: { OPEN: {} }
                    }
                  }
                }
              }
            }
          }),
        "PORT_CONTRACT_MISMATCH"
      );

      // Unknown outboxEvent
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: {
                    schema: { type: "object" },
                    stateMachine: {
                      initial: "OPEN",
                      states: { OPEN: { on: { GO: { target: "OPEN", emitEvent: "UndeclaredEvent" } } } }
                    }
                  }
                }
              }
            }
          }),
        "PORT_CONTRACT_MISMATCH"
      );

      // Unknown externalPort
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: {
                    schema: { type: "object" },
                    stateMachine: {
                      initial: "OPEN",
                      states: {
                        OPEN: { on: { GO: { target: "OPEN", invokeOutbound: ["undeclaredPartner"] } } }
                      }
                    }
                  }
                }
              }
            }
          }),
        "PORT_CONTRACT_MISMATCH"
      );

      // Inbound binding & eventBinding referencing unknown aggregate
      expectCompileError(
        () =>
          compileFromMemory({
            contracts: { api: MIN_CONTRACT },
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              contracts: { api: { openapi: "api" } },
              domain: { aggregates: {} },
              inbound: {
                openapiBindings: { "api.listItems": { aggregate: "GhostAgg", kind: "search" } }
              }
            }
          }),
        "PORT_CONTRACT_MISMATCH"
      );

      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: { aggregates: {} },
              inbound: {
                eventBindings: { SomethingHappened: { aggregate: "GhostAgg", kind: "create" } }
              }
            }
          }),
        "PORT_CONTRACT_MISMATCH"
      );
    });

    it("rejects malformed readPolicies and invalid patchDelta.rename paths with UNKNOWN_VAR_PATH", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: { aggregates: { A: { schema: { type: "object", properties: { x: { type: "string" } } } } } },
              rules: { readPolicies: { malformedKeyWithoutDot: { visibleWhen: true } } }
            }
          }),
        "UNKNOWN_VAR_PATH"
      );

      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "BackendModule",
              module: "be",
              domain: {
                aggregates: {
                  A: {
                    schema: { type: "object", properties: { x: { type: "string" } } },
                    commands: { Cmd: { schema: { type: "object", properties: { y: { type: "string" } } } } },
                    stateMachine: {
                      initial: "OPEN",
                      states: {
                        OPEN: {
                          on: {
                            GO: {
                              target: "OPEN",
                              command: "Cmd",
                              patchDelta: { rename: { nonExistentCmdField: "x" } }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }),
        "UNKNOWN_VAR_PATH"
      );
    });
  });

  describe("4. Frontend Statechart, Affordance, Out-Port Tightness, Unhandled Intents & Trapped Dialog Proofs", () => {
    it("rejects HATEOAS affordance binding when UIModel lacks _actions via HATEOAS_AFFORDANCE_MISMATCH", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            contracts: { api: MIN_CONTRACT },
            moduleDoc: {
              usmVersion: "1.0",
              kind: "FrontendModule",
              module: "fe",
              contracts: { api: { openapi: "api" } },
              models: {
                Plain: { $fromSchema: "api#/components/schemas/PlainDtoWithoutAffordance" }
              },
              stateMachine: {
                initial: "viewing",
                states: {
                  viewing: {
                    on: {
                      SUBMIT: {
                        affordance: { model: "Plain", operation: "api.submitItem" },
                        target: "viewing"
                      }
                    }
                  }
                }
              },
              surfaces: {
                root: {
                  archetype: "ReadView",
                  model: "Plain",
                  triggers: [{ intent: "SUBMIT" }]
                }
              }
            }
          }),
        "HATEOAS_AFFORDANCE_MISMATCH"
      );
    });

    it("rejects Frontend invoke missing required OpenAPI request fields via PORT_CONTRACT_MISMATCH", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            contracts: { api: MIN_CONTRACT },
            moduleDoc: {
              usmVersion: "1.0",
              kind: "FrontendModule",
              module: "fe",
              contracts: { api: { openapi: "api" } },
              models: {
                PartialDraft: {
                  ephemeral: true,
                  properties: { code: { type: "string" } } // missing required 'qty'!
                }
              },
              stateMachine: {
                initial: "creating",
                states: {
                  creating: {
                    on: {
                      SAVE: {
                        invoke: "api.createItem",
                        inputFrom: "PartialDraft",
                        target: "creating"
                      }
                    }
                  }
                }
              },
              surfaces: {
                root: {
                  archetype: "Form",
                  model: "PartialDraft",
                  triggers: [{ intent: "SAVE" }]
                }
              }
            }
          }),
        "PORT_CONTRACT_MISMATCH"
      );
    });

    it("rejects unhandled Collection rowIntent and ActionTrigger intents with UNHANDLED_SURFACE_INTENT", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            contracts: { api: MIN_CONTRACT },
            moduleDoc: {
              usmVersion: "1.0",
              kind: "FrontendModule",
              module: "fe",
              contracts: { api: { openapi: "api" } },
              models: {},
              stateMachine: { initial: "browsing", states: { browsing: {} } },
              surfaces: {
                root: {
                  archetype: "Collection",
                  bindPort: "api.listItems",
                  rowIntent: "ORPHAN_ROW_CLICK"
                }
              }
            }
          }),
        "UNHANDLED_SURFACE_INTENT"
      );

      expectCompileError(
        () =>
          compileFromMemory({
            contracts: { api: MIN_CONTRACT },
            moduleDoc: {
              usmVersion: "1.0",
              kind: "FrontendModule",
              module: "fe",
              contracts: { api: { openapi: "api" } },
              models: {},
              stateMachine: { initial: "browsing", states: { browsing: {} } },
              surfaces: {
                root: {
                  archetype: "ActionBar",
                  triggers: [{ intent: "ORPHAN_BUTTON" }]
                }
              }
            }
          }),
        "UNHANDLED_SURFACE_INTENT"
      );
    });

    it("rejects unreachable UI states with UNREACHABLE_STATE and trapped Dialogs with TRAPPED_OVERLAY_DIALOG", () => {
      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "FrontendModule",
              module: "fe",
              models: {},
              stateMachine: {
                initial: "home",
                states: {
                  home: {},
                  deadScreen: {}
                }
              },
              surfaces: { root: { archetype: "Workspace" } }
            }
          }),
        "UNREACHABLE_STATE"
      );

      expectCompileError(
        () =>
          compileFromMemory({
            moduleDoc: {
              usmVersion: "1.0",
              kind: "FrontendModule",
              module: "fe",
              models: {},
              stateMachine: {
                initial: "home",
                states: {
                  home: { on: { OPEN_MODAL: { target: "modal" } } },
                  modal: { on: { STAY_TRAPPED: { target: "modal" } } }
                }
              },
              surfaces: {
                root: { archetype: "ActionBar", triggers: [{ intent: "OPEN_MODAL" }] },
                overlays: [
                  {
                    id: "trap",
                    archetype: "Dialog",
                    activeInStates: ["modal"],
                    triggers: [{ intent: "STAY_TRAPPED" }]
                  }
                ]
              }
            }
          }),
        "TRAPPED_OVERLAY_DIALOG"
      );
    });
  });
});
