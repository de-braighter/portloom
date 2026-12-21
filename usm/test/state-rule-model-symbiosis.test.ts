import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DeterministicContextAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  ReactiveSnapshotStore,
  RecordingEffectAdapter,
  SkeletonCompileError,
  SkeletonMachine,
  SurfaceProjector,
  compileFromMemory,
  generateMermaidDiagrams,
  type CompileErrorCode,
  type JsonObj
} from "../src/index.js";

function expectCompileError(fn: () => unknown, code: CompileErrorCode): SkeletonCompileError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof SkeletonCompileError,
    `Expected SkeletonCompileError(${code}), got ${String(caught)}`
  );
  assert.equal(caught.code, code);
  return caught;
}

describe("100% State Machine x Rule Engine x Data Model Symbiosis", () => {
  it("1) enforces state-level frozenFields, target-state post-condition invariants, and first-class { var: 'state' } rules (incl. compile-time state-name check)", async () => {
    // Compile-time proof: comparing { var: 'state' } against a typo state name fails with UNKNOWN_STATE_TARGET!
    expectCompileError(
      () =>
        compileFromMemory({
          moduleDoc: {
            usmVersion: "1.0",
            kind: "BackendModule",
            module: "typo-state-check",
            domain: {
              aggregates: {
                Order: {
                  schema: { type: "object", properties: { label: { type: "string" } } },
                  stateMachine: {
                    initial: "DRAFT",
                    states: { DRAFT: {}, SUBMITTED: { final: true } }
                  }
                }
              }
            },
            rules: {
              derivations: {
                "Order.label": {
                  if: [{ "===": [{ var: "state" }, "TYPO_NON_EXISTENT_STATE"] }, "A", "B"]
                }
              }
            }
          }
        }),
      "UNKNOWN_STATE_TARGET"
    );

    const skel = compileFromMemory({
      contracts: {
        api: {
          openapi: "3.1.0",
          info: { title: "Contract Lifecycle", version: "1.0.0" },
          paths: {
            "/contracts": {
              post: {
                operationId: "createContract",
                requestBody: {
                  required: true,
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["customerId", "amount"],
                        properties: { customerId: { type: "string" }, amount: { type: "number" } }
                      }
                    }
                  }
                },
                responses: { "201": { description: "Created" } }
              }
            },
            "/contracts/{id}": {
              patch: {
                operationId: "amendContract",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                requestBody: {
                  required: true,
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: { customerId: { type: "string" }, amount: { type: "number" } }
                      }
                    }
                  }
                },
                responses: { "200": { description: "Amended" } }
              }
            },
            "/contracts/{id}/lock": {
              post: {
                operationId: "lockContract",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "Locked" } }
              }
            },
            "/contracts/{id}/reject": {
              post: {
                operationId: "rejectContract",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                requestBody: {
                  required: true,
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: { rejectionReason: { type: "string" } }
                      }
                    }
                  }
                },
                responses: { "200": { description: "Rejected" } }
              }
            }
          }
        }
      },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "contract-symbiosis",
        contracts: { api: { openapi: "api" } },
        domain: {
          aggregates: {
            Contract: {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  customerId: { type: "string" },
                  amount: { type: "number" },
                  rejectionReason: { type: "string" },
                  editBanner: { type: "string", readOnly: true }
                }
              },
              commands: {
                Create: { $fromOperation: "api.createContract" },
                Amend: { $fromOperation: "api.amendContract" },
                Reject: { $fromOperation: "api.rejectContract" }
              },
              stateMachine: {
                initial: "DRAFT",
                createCommand: { command: "Create" },
                states: {
                  DRAFT: {
                    on: {
                      AMEND: { target: "DRAFT", command: "Amend" },
                      LOCK: { target: "LOCKED_REVIEW" }
                    }
                  },
                  LOCKED_REVIEW: {
                    // Once in LOCKED_REVIEW, customerId is frozen on the model (amount may still be adjusted)!
                    frozenFields: ["customerId"],
                    on: {
                      AMEND: { target: "LOCKED_REVIEW", command: "Amend" },
                      REJECT_VIA_CMD: { target: "REJECTED", command: "Reject" },
                      REJECT_WITHOUT_REASON: { target: "REJECTED" }
                    }
                  },
                  REJECTED: {
                    final: true,
                    // Target-state post-condition invariant: NO path can enter REJECTED without a non-empty rejectionReason!
                    invariants: ["mustHaveRejectionReason"]
                  }
                }
              }
            }
          }
        },
        rules: {
          invariants: {
            mustHaveRejectionReason: {
              field: "rejectionReason",
              errorKey: "contract.rejected.reasonMissing",
              assert: { ">=": [{ len: [{ var: "entity.rejectionReason" }] }, 5] }
            }
          },
          derivations: {
            "Contract.editBanner": {
              if: [
                { "===": [{ var: "state" }, "DRAFT"] },
                "FULLY_EDITABLE",
                { in: [{ var: "state" }, ["LOCKED_REVIEW", "REJECTED"]] },
                "CUSTOMER_FROZEN",
                "OTHER"
              ]
            }
          }
        },
        inbound: {
          openapiBindings: {
            "api.createContract": { aggregate: "Contract", kind: "create" },
            "api.amendContract": { aggregate: "Contract", kind: "transition", transitionIntent: "AMEND" },
            "api.lockContract": { aggregate: "Contract", kind: "transition", transitionIntent: "LOCK" },
            "api.rejectContract": {
              aggregate: "Contract",
              kind: "transition",
              transitionIntent: "REJECT_VIA_CMD"
            }
          },
          eventBindings: {
            AutoRejectAttempt: {
              aggregate: "Contract",
              kind: "transition",
              transitionIntent: "REJECT_WITHOUT_REASON"
            }
          }
        },
        outbound: { persistence: { Contract: { table: "contracts" } } }
      }
    });

    const machine = new SkeletonMachine(skel, {
      store: new InMemoryStateStoreAdapter(),
      uow: new ImmediateUnitOfWorkAdapter(),
      effects: new RecordingEffectAdapter(),
      context: new DeterministicContextAdapter(),
      extensions: new MapExtensionAdapter()
    });

    // 1. In DRAFT, editBanner evaluates { var: 'state' } === 'DRAFT' and customerId CAN be amended
    const created = await machine.dispatch({
      bindingId: "api.createContract",
      payload: { customerId: "cust-1", amount: 1000 }
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.data["editBanner"], "FULLY_EDITABLE");

    const amendedDraft = await machine.dispatch({
      bindingId: "api.amendContract",
      targetId: created.id,
      payload: { customerId: "cust-2", amount: 1500 }
    });
    assert.equal(amendedDraft.ok && amendedDraft.data["customerId"], "cust-2");

    // 2. Move to LOCKED_REVIEW -> editBanner becomes 'CUSTOMER_FROZEN'; changing amount succeeds, changing customerId FAILS!
    const locked = await machine.dispatch({ bindingId: "api.lockContract", targetId: created.id });
    assert.equal(locked.ok && locked.data["editBanner"], "CUSTOMER_FROZEN");

    const adjustAmountOk = await machine.dispatch({
      bindingId: "api.amendContract",
      targetId: created.id,
      payload: { amount: 1800 }
    });
    assert.equal(adjustAmountOk.ok && adjustAmountOk.data["amount"], 1800);

    const mutateFrozenFail = await machine.dispatch({
      bindingId: "api.amendContract",
      targetId: created.id,
      payload: { customerId: "cust-ILLEGAL-SWAP" }
    });
    assert.equal(mutateFrozenFail.ok, false);
    if (!mutateFrozenFail.ok) {
      assert.equal(mutateFrozenFail.code, "INVARIANT_VIOLATION");
      assert.equal(
        mutateFrozenFail.violations?.[0]?.errorKey,
        "state.LOCKED_REVIEW.frozenField.customerId"
      );
    }

    // 3. Entering REJECTED via event::AutoRejectAttempt without rejectionReason is blocked by REJECTED.invariants!
    const badReject = await machine.dispatch({
      bindingId: "event::AutoRejectAttempt",
      targetId: created.id,
      payload: {}
    });
    assert.equal(badReject.ok, false);
    if (!badReject.ok) {
      assert.equal(badReject.code, "INVARIANT_VIOLATION");
      assert.equal(badReject.violations?.[0]?.errorKey, "contract.rejected.reasonMissing");
    }

    // Entering REJECTED with valid rejectionReason satisfies REJECTED.invariants!
    const goodReject = await machine.dispatch({
      bindingId: "api.rejectContract",
      targetId: created.id,
      payload: { rejectionReason: "Compliance sanctions match" }
    });
    assert.equal(goodReject.ok && goodReject.state, "REJECTED");
  });

  it("2) executes rule-driven 'always' completion transitions (Quorum auto-approval) and enforces 8-hop infinite-loop protection", async () => {
    const quorumSkel = compileFromMemory({
      contracts: {
        api: {
          openapi: "3.1.0",
          info: { title: "Quorum", version: "1.0.0" },
          paths: {
            "/proposals": {
              post: {
                operationId: "createProposal",
                requestBody: {
                  required: true,
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["requiredVotes"],
                        properties: { requiredVotes: { type: "integer" } }
                      }
                    }
                  }
                },
                responses: { "201": { description: "Created" } }
              }
            },
            "/proposals/{id}/vote": {
              post: {
                operationId: "castVote",
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "Voted" } }
              }
            }
          }
        }
      },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "quorum-workflow",
        contracts: { api: { openapi: "api" } },
        domain: {
          aggregates: {
            Proposal: {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string", readOnly: true },
                  status: { type: "string", readOnly: true },
                  requiredVotes: { type: "integer" },
                  yesVotes: { type: "integer", default: 0 },
                  quorumBadge: { type: "string" }
                }
              },
              commands: { Create: { $fromOperation: "api.createProposal" } },
              stateMachine: {
                initial: "VOTING",
                createCommand: { command: "Create" },
                states: {
                  VOTING: {
                    // As soon as yesVotes >= requiredVotes, automatically complete into APPROVED & emit event!
                    always: [
                      {
                        when: { ">=": [{ var: "entity.yesVotes" }, { var: "entity.requiredVotes" }] },
                        target: "APPROVED",
                        computed: { quorumBadge: "QUORUM_REACHED" },
                        emitEvent: "ProposalApproved"
                      }
                    ],
                    on: {
                      VOTE: {
                        target: "VOTING",
                        computed: {
                          yesVotes: { "+": [{ var: "entity.yesVotes" }, 1] }
                        }
                      }
                    }
                  },
                  APPROVED: { final: true }
                }
              }
            }
          }
        },
        inbound: {
          openapiBindings: {
            "api.createProposal": { aggregate: "Proposal", kind: "create" },
            "api.castVote": { aggregate: "Proposal", kind: "transition", transitionIntent: "VOTE" }
          }
        },
        outbound: {
          persistence: { Proposal: { table: "proposals" } },
          outboxEvents: { ProposalApproved: { topic: "proposal.approved" } }
        }
      }
    });

    const diag = generateMermaidDiagrams(quorumSkel);
    assert.ok(diag.stateDiagrams["Proposal"]?.includes("VOTING --> APPROVED : [always] (emit:ProposalApproved)"));

    const effects = new RecordingEffectAdapter();
    const machine = new SkeletonMachine(quorumSkel, {
      store: new InMemoryStateStoreAdapter(),
      uow: new ImmediateUnitOfWorkAdapter(),
      effects,
      context: new DeterministicContextAdapter(),
      extensions: new MapExtensionAdapter()
    });

    const p = await machine.dispatch({
      bindingId: "api.createProposal",
      payload: { requiredVotes: 2 }
    });
    assert.equal(p.ok && p.state, "VOTING");
    if (!p.ok) return;

    // 1st vote: yesVotes = 1 < 2 -> stays in VOTING
    const v1 = await machine.dispatch({ bindingId: "api.castVote", targetId: p.id });
    assert.equal(v1.ok && v1.state, "VOTING");
    assert.equal(effects.recorded.length, 0);

    // 2nd vote: yesVotes = 2 >= 2 -> 'always' fires automatically into APPROVED + emits ProposalApproved!
    const v2 = await machine.dispatch({ bindingId: "api.castVote", targetId: p.id });
    assert.equal(v2.ok && v2.state, "APPROVED");
    assert.equal(v2.ok && v2.data["quorumBadge"], "QUORUM_REACHED");
    assert.equal(effects.recorded.length, 1);
    assert.equal(effects.recorded[0]?.portId, "outbox.ProposalApproved");

    // Ping-pong cycle A <-> B via 'always' is safely halted by MAX_ALWAYS_HOPS (8) with STATE_CONFLICT!
    const pingPongSkel = compileFromMemory({
      contracts: {
        api: {
          openapi: "3.1.0",
          info: { title: "Loop", version: "1.0.0" },
          paths: { "/go": { post: { operationId: "go", responses: { "201": { description: "OK" } } } } }
        }
      },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "loop-guard",
        contracts: { api: { openapi: "api" } },
        domain: {
          aggregates: {
            Ping: {
              schema: { type: "object", properties: { active: { type: "boolean", default: true } } },
              commands: { Go: { schema: { type: "object" } } },
              stateMachine: {
                initial: "A",
                createCommand: { command: "Go" },
                states: {
                  A: { always: [{ when: { var: "entity.active" }, target: "B" }] },
                  B: { always: [{ when: { var: "entity.active" }, target: "A" }] }
                }
              }
            }
          }
        },
        inbound: { openapiBindings: { "api.go": { aggregate: "Ping", kind: "create" } } },
        outbound: { persistence: { Ping: { table: "pings" } } }
      }
    });
    const loopMachine = new SkeletonMachine(pingPongSkel, {
      store: new InMemoryStateStoreAdapter(),
      uow: new ImmediateUnitOfWorkAdapter(),
      effects: new RecordingEffectAdapter(),
      context: new DeterministicContextAdapter(),
      extensions: new MapExtensionAdapter()
    });
    const halted = await loopMachine.dispatch({ bindingId: "api.go", payload: {} });
    assert.equal(halted.ok, false);
    if (!halted.ok) {
      assert.equal(halted.code, "STATE_CONFLICT");
      assert.ok(halted.message.includes("maximum 'always' auto-transition depth"));
    }
  });

  it("3) unifies Frontend Statechart with DMN decide, post-HTTP onSuccess.decide, { var: 'state' } fieldPolicies, and Harel LCA exit.resetModels", async () => {
    const feSkel = compileFromMemory({
      contracts: {
        api: {
          openapi: "3.1.0",
          info: { title: "UI Symbiosis", version: "1.0.0" },
          paths: {
            "/auth/login": {
              post: {
                operationId: "login",
                requestBody: {
                  required: true,
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["email"],
                        properties: { email: { type: "string" } }
                      }
                    }
                  }
                },
                responses: { "200": { description: "Login step" } }
              }
            }
          }
        }
      },
      moduleDoc: {
        usmVersion: "1.0",
        kind: "FrontendModule",
        module: "ui-triad-cockpit",
        contracts: { api: { openapi: "api" } },
        models: {
          LoginForm: { $fromOperation: "api.login" },
          LoginResp: {
            ephemeral: true,
            properties: { nextStep: { type: "string" } }
          },
          WizardDraft: {
            ephemeral: true,
            properties: {
              amount: { type: "number", default: 0 },
              complianceJustification: { type: "string", default: "" }
            }
          }
        },
        rules: {
          decisionTables: {
            wizardStepRouting: {
              hitPolicy: "FIRST",
              inputs: { amount: { var: "WizardDraft.amount" } },
              rows: [
                { id: "R_SKIP_COMPLIANCE", when: { amount: "< 10000" }, then: "FAST_REVIEW" },
                { id: "R_REQUIRE_COMPLIANCE", when: { amount: "*" }, then: "NEEDS_COMPLIANCE" }
              ]
            }
          },
          fieldPolicies: {
            "WizardDraft.complianceJustification": {
              // Directly driven by first-class { var: "state" } (typechecked against flattened UI state names!)
              visibleWhen: { "===": [{ var: "state" }, "wizard.stepCompliance"] },
              requiredWhen: { "===": [{ var: "state" }, "wizard.stepCompliance"] }
            }
          }
        },
        stateMachine: {
          initial: "login",
          states: {
            login: {
              on: {
                SUBMIT_LOGIN: {
                  invoke: "api.login",
                  inputFrom: "LoginForm",
                  outputTo: "LoginResp",
                  onSuccess: {
                    decide: {
                      expr: { var: "LoginResp.nextStep" },
                      branches: {
                        MFA_REQUIRED: { target: "mfaChallenge" },
                        AUTHENTICATED: { target: "dashboard" }
                      }
                    }
                  }
                }
              }
            },
            mfaChallenge: {
              on: { VERIFY_OK: { target: "dashboard" } }
            },
            dashboard: {
              on: { OPEN_WIZARD: { target: "wizard.stepAmount" } }
            },
            wizard: {
              // Harel LCA exit cleanup: leaving wizard.* resets WizardDraft automatically,
              // whereas moving between wizard.stepAmount <-> wizard.stepReview preserves WizardDraft!
              exit: { resetModels: ["WizardDraft"] },
              on: { CANCEL_WIZARD: { target: "dashboard" } },
              states: {
                stepAmount: {
                  on: {
                    NEXT_STEP: {
                      decide: {
                        table: "wizardStepRouting",
                        branches: {
                          FAST_REVIEW: { target: "stepReview" },
                          NEEDS_COMPLIANCE: { target: "stepCompliance" }
                        }
                      }
                    }
                  }
                },
                stepCompliance: {
                  on: { TO_REVIEW: { target: "stepReview" } }
                },
                stepReview: {
                  on: { FINISH: { target: "^.dashboard" } }
                }
              }
            }
          }
        },
        surfaces: {
          root: {
            archetype: "Workspace",
            regions: {
              loginBox: {
                visibleInStates: ["login", "mfaChallenge"],
                archetype: "Form",
                model: "LoginForm",
                triggers: [{ intent: "SUBMIT_LOGIN" }, { intent: "VERIFY_OK" }]
              },
              main: {
                visibleInStates: ["dashboard"],
                archetype: "ActionBar",
                triggers: [{ intent: "OPEN_WIZARD" }]
              }
            }
          },
          overlays: [
            {
              id: "wizardModal",
              archetype: "Dialog",
              activeInStates: ["wizard"],
              content: { archetype: "Form", model: "WizardDraft" },
              triggers: [
                { intent: "NEXT_STEP" },
                { intent: "TO_REVIEW" },
                { intent: "FINISH" },
                { intent: "CANCEL_WIZARD" }
              ]
            }
          ]
        }
      }
    });

    const feDiag = generateMermaidDiagrams(feSkel);
    assert.ok(feDiag.stateDiagrams["__ui__"]?.includes("decide:MFA_REQUIRED"));
    assert.ok(feDiag.stateDiagrams["__ui__"]?.includes("decide:FAST_REVIEW"));

    const store = new ReactiveSnapshotStore();
    const ctx = new DeterministicContextAdapter();
    let mockLoginStep = "MFA_REQUIRED";

    const machine = new SkeletonMachine(feSkel, {
      store,
      uow: store,
      effects: {
        emit: async () => ({ nextStep: mockLoginStep })
      },
      context: ctx,
      extensions: new MapExtensionAdapter()
    });
    const projector = new SurfaceProjector(feSkel, store, ctx);

    // 1. Post-HTTP onSuccess.decide routes login -> mfaChallenge when server returns MFA_REQUIRED
    await machine.dispatch({
      bindingId: "__PATCH_MODEL__",
      payload: { model: "LoginForm", patch: { email: "pilot@apollo.space" } }
    });
    const login1 = await machine.dispatch({ bindingId: "SUBMIT_LOGIN" });
    assert.equal(login1.ok && login1.state, "mfaChallenge");

    await machine.dispatch({ bindingId: "VERIFY_OK" });
    assert.equal(store.getSnapshot().state, "dashboard");

    // 2. Enter wizard.stepAmount with amount = 500 (< 10'000):
    //    - fieldPolicy visibleWhen ({ var: 'state' } === 'wizard.stepCompliance') hides complianceJustification
    //    - NEXT_STEP DMN table skips stepCompliance -> jumps directly to wizard.stepReview!
    //    - WizardDraft.amount (500) is preserved because LCA stays inside 'wizard'!
    await machine.dispatch({ bindingId: "OPEN_WIZARD" });
    await machine.dispatch({
      bindingId: "__PATCH_MODEL__",
      payload: { model: "WizardDraft", patch: { amount: 500 } }
    });

    const step1OverlayForm = projector.project().activeOverlays[0]?.content;
    const justFieldInStepAmount = step1OverlayForm?.fields?.find(
      (f) => f.name === "complianceJustification"
    );
    assert.equal(justFieldInStepAmount?.visible, false);

    const fastNext = await machine.dispatch({ bindingId: "NEXT_STEP" });
    assert.equal(fastNext.ok && fastNext.state, "wizard.stepReview");
    assert.equal((store.getSnapshot().bundle["WizardDraft"] as JsonObj)["amount"], 500);

    // 3. Leaving wizard.* -> dashboard via CANCEL_WIZARD triggers Harel LCA exit.resetModels -> WizardDraft.amount resets to 0!
    await machine.dispatch({ bindingId: "CANCEL_WIZARD" });
    assert.equal(store.getSnapshot().state, "dashboard");
    assert.equal((store.getSnapshot().bundle["WizardDraft"] as JsonObj)["amount"], 0);

    // 4. Re-enter wizard with high amount = 25'000 (>= 10'000) -> DMN table routes to wizard.stepCompliance,
    //    where { var: 'state' } makes complianceJustification visible & required!
    await machine.dispatch({ bindingId: "OPEN_WIZARD" });
    await machine.dispatch({
      bindingId: "__PATCH_MODEL__",
      payload: { model: "WizardDraft", patch: { amount: 25000 } }
    });
    const slowNext = await machine.dispatch({ bindingId: "NEXT_STEP" });
    assert.equal(slowNext.ok && slowNext.state, "wizard.stepCompliance");

    const compOverlayForm = projector.project().activeOverlays[0]?.content;
    const justFieldInCompliance = compOverlayForm?.fields?.find(
      (f) => f.name === "complianceJustification"
    );
    assert.equal(justFieldInCompliance?.visible, true);
    assert.equal(justFieldInCompliance?.required, true);
    void mockLoginStep;
  });
});
