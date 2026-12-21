import { checkFrontendTransitionAllowed, computeAllowedActions } from "./affordance-calc.js";
import { DecisionEvaluationError, evaluateDecisionTable } from "./decision-engine.js";
import {
  applyModelDerivations,
  computeFieldDiff,
  deepEqual,
  projectDelta,
  redactSensitiveDiff,
  setPathValue
} from "./delta-projector.js";
import { evalJsonLogic, evalPredicate, getPathValue } from "./json-logic.js";
import {
  OptimisticLockConflictError,
  type AuditHistoryEntry,
  type CapabilityBundle,
  type DecisionExecutionTrace,
  type DispatchEnvelope,
  type DispatchPort,
  type EmittedEffectRecord,
  type ErrorCode,
  type ExecutionResult,
  type HistoryResult,
  type PrincipalContext,
  type QueryPort,
  type QueryResult,
  type SearchCriteria,
  type SearchFilterPredicate,
  type SearchResult,
  type StoredRecord
} from "./ports.js";
import type {
  ApplicationSkeleton,
  CompiledDocumentGenerationPlan,
  CompiledEffectPlan,
  CompiledMachinePlan,
  CompiledModelPlan,
  CompiledRowPolicyPlan,
  CompiledTransitionDecidePlan,
  CompiledTransitionPlan,
  JsonObj
} from "./skeleton-types.js";

const MAX_ALWAYS_HOPS = 8;

class RowPolicyCreateDeniedError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string
  ) {
    super(message);
    this.name = "RowPolicyCreateDeniedError";
  }
}

export class SkeletonMachine implements DispatchPort, QueryPort {
  constructor(
    public readonly skeleton: ApplicationSkeleton,
    private readonly caps: CapabilityBundle
  ) {
    for (const ext of skeleton.requiredCapabilities.extensions) {
      if (!caps.extensions.has(ext)) {
        throw new Error(
          `Boot capability handshake failed for module '${skeleton.moduleId}': missing extension '${ext}'`
        );
      }
    }
  }

  async dispatch(envelope: DispatchEnvelope): Promise<ExecutionResult> {
    const binding = this.skeleton.bindings[envelope.bindingId];
    if (!binding) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `Unknown binding '${envelope.bindingId}' in module '${this.skeleton.moduleId}'`
      };
    }

    const machine = this.skeleton.machines[binding.machineId];
    if (!machine && binding.kind !== "upsert" && binding.kind !== "delete") {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `Unknown machine '${binding.machineId}'`
      };
    }

    if (binding.kind === "upsert") {
      const principal = this.caps.context.principal();
      const projected = projectDelta(envelope.payload, binding.requestDelta, this.caps.extensions);
      const id =
        envelope.targetId ||
        (typeof projected["id"] === "string" ? projected["id"] : "") ||
        (typeof envelope.payload?.["id"] === "string" ? envelope.payload["id"] : "");
      if (!id) {
        return { ok: false, code: "INVARIANT_VIOLATION", message: `Missing key/id for replica upsert on '${binding.modelId}'` };
      }
      const replicaPlan = this.skeleton.adapterPlans.persistence?.[binding.modelId];
      const nextReplicaData: JsonObj = {
        ...projected,
        id,
        ...(replicaPlan?.tenantField && principal.tenantId && !projected[replicaPlan.tenantField]
          ? { [replicaPlan.tenantField]: principal.tenantId }
          : {})
      };
      const violations = this.validateAgainstModel(
        nextReplicaData,
        this.skeleton.models[binding.modelId]
      );
      if (violations.length > 0) {
        return {
          ok: false,
          code: "INVARIANT_VIOLATION",
          message: `Replica schema validation failed on '${binding.modelId}'`,
          violations
        };
      }
      return await this.caps.uow.executeAtomically(async () => {
        let savedVersion: number;
        if (this.caps.store.upsert) {
          savedVersion = await this.caps.store.upsert(binding.modelId, id, nextReplicaData);
        } else {
          const existing = await this.caps.store.load(binding.modelId, id);
          savedVersion = await this.caps.store.save(
            binding.modelId,
            id,
            existing ? existing.version : null,
            nextReplicaData,
            nextReplicaData
          );
        }
        return {
          ok: true,
          status: "OK",
          id,
          version: savedVersion,
          state: savedVersion === 0 ? "STALE_IGNORED" : "REPLICA_SYNCED",
          data: nextReplicaData,
          diff: savedVersion === 0 ? {} : nextReplicaData,
          emittedEffects: []
        };
      });
    }

    if (!machine) {
      // Tombstone delete on a machine-less read-only referenceModel replica!
      return await this.caps.uow.executeAtomically(async () => {
        if (!envelope.targetId) {
          return { ok: false, code: "NOT_FOUND", message: "Missing targetId for replica tombstone delete" };
        }
        if (this.caps.store.delete) {
          await this.caps.store.delete(binding.modelId, envelope.targetId, null);
        }
        return {
          ok: true,
          status: "OK",
          id: envelope.targetId,
          version: 0,
          state: "DELETED",
          data: {},
          diff: {},
          emittedEffects: []
        };
      });
    }

    if (machine.singletonId) {
      return this.dispatchSingletonUiStep(envelope, binding.transitionIntent ?? envelope.bindingId, machine.id);
    }

    const principal = this.caps.context.principal();
    const now = this.caps.context.now();

    if (machine.tenantField && !principal.tenantId && !binding.systemBypassAccess) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: `Tenant claim required for tenant-scoped aggregate '${binding.modelId}'`
      };
    }

    try {
      if (binding.kind === "delete") {
        return await this.caps.uow.executeAtomically(async () => {
          if (!envelope.targetId) {
            return { ok: false, code: "NOT_FOUND", message: "Missing targetId for delete" };
          }
          const existing = await this.caps.store.load(binding.modelId, envelope.targetId, {
            asOf: now
          });
          if (
            !existing ||
            (machine.tenantField && existing.data[machine.tenantField] !== principal.tenantId)
          ) {
            return { ok: false, code: "NOT_FOUND", message: `${binding.modelId}/${envelope.targetId} not found` };
          }
          const rlsDeleteDeny = await this.verifyRecordPassesRowPolicy(
            binding.modelId,
            envelope.targetId,
            principal,
            now,
            binding.systemBypassAccess
          );
          if (rlsDeleteDeny) {
            return { ok: false, code: rlsDeleteDeny.code, message: rlsDeleteDeny.message };
          }
          if (this.caps.store.delete) {
            await this.caps.store.delete(
              binding.modelId,
              envelope.targetId,
              envelope.expectedVersion ?? existing.version
            );
          }
          return {
            ok: true,
            status: "OK",
            id: envelope.targetId,
            version: existing.version + 1,
            state: "DELETED",
            data: {},
            diff: {},
            emittedEffects: []
          };
        });
      }

      const isCreate = binding.kind === "create";
      const mayInvokeExternalOutbound = isCreate
        ? (machine.createTransition?.outboundCalls?.length ?? 0) > 0 &&
          !machine.createTransition?.customHandler
        : Object.values(machine.states).some((st) => {
            const tr = st.transitions[binding.transitionIntent ?? ""];
            return (tr?.outboundCalls?.length ?? 0) > 0 && !tr?.customHandler;
          });

      const providedId = typeof envelope.payload?.["id"] === "string" ? envelope.payload["id"] : undefined;
      const id = isCreate
        ? this.caps.context.newId(machine.idStrategy, providedId)
        : envelope.targetId ?? "";

      if (!id) {
        return { ok: false, code: "NOT_FOUND", message: "Missing targetId" };
      }

      const prepareAndValidatePreState = async (): Promise<
        | { readonly ok: false; readonly failure: ExecutionResult }
        | {
            readonly ok: true;
            readonly loaded: { readonly id: string; readonly data: JsonObj; readonly version: number };
            readonly currentState: string | null;
            readonly transition: NonNullable<typeof machine.createTransition>;
            readonly expectedVersion: number | null;
            readonly cleanCommand: JsonObj;
            readonly contextData: JsonObj;
            readonly stepScope: JsonObj;
          }
      > => {
        // Stroke 3: Load current state
        const loaded = isCreate
          ? { id, data: this.buildModelDefaults(this.skeleton.models[binding.modelId], id), version: 0 }
          : await this.caps.store.load(binding.modelId, id, { asOf: now });

        if (
          !loaded ||
          (!isCreate &&
            !binding.systemBypassAccess &&
            machine.tenantField &&
            loaded.data[machine.tenantField] !== principal.tenantId)
        ) {
          return {
            ok: false,
            failure: { ok: false, code: "NOT_FOUND", message: `${binding.modelId}/${id} not found` }
          };
        }

        if (!isCreate) {
          const rlsMutateDeny = await this.verifyRecordPassesRowPolicy(
            binding.modelId,
            id,
            principal,
            now,
            binding.systemBypassAccess
          );
          if (rlsMutateDeny) {
            return {
              ok: false,
              failure: {
                ok: false,
                code: rlsMutateDeny.code,
                message: rlsMutateDeny.message
              }
            };
          }
        }

        const currentState = isCreate ? null : String(loaded.data[machine.stateField] ?? "");
        const transition = isCreate
          ? machine.createTransition
          : machine.states[currentState!]?.transitions[binding.transitionIntent ?? ""];

        if (!transition) {
          return {
            ok: false,
            failure: {
              ok: false,
              code: "STATE_CONFLICT",
              message: `Transition '${binding.transitionIntent ?? binding.bindingId}' is not allowed in state '${String(currentState)}'`,
              currentState: currentState ?? undefined
            }
          };
        }

        // Extract optimistic locking version from envelope or payload._version if configured
        const payloadVersion =
          binding.versionField && typeof envelope.payload?.[binding.versionField] === "number"
            ? (envelope.payload[binding.versionField] as number)
            : undefined;
        const expectedVersion = isCreate
          ? null
          : (envelope.expectedVersion ?? payloadVersion ?? loaded.version);

        if (!isCreate && expectedVersion !== loaded.version) {
          return {
            ok: false,
            failure: {
              ok: false,
              code: "VERSION_CONFLICT",
              message: `Version mismatch on ${binding.modelId}/${id}: expected ${String(expectedVersion)}, actual ${String(loaded.version)}`,
              currentState: currentState ?? undefined
            }
          };
        }

        // Stroke 4a: AccessPolicy (evaluated before command projection or context loads)
        const preScope: JsonObj = {
          entity: loaded.data,
          [binding.modelId]: loaded.data,
          state: currentState ?? machine.initialState,
          principal,
          now
        };
        if (
          !binding.systemBypassAccess &&
          !evalPredicate(transition.accessAst, preScope, this.caps.extensions)
        ) {
          return {
            ok: false,
            failure: {
              ok: false,
              code: "FORBIDDEN",
              message: `Access denied for '${binding.bindingId}'`
            }
          };
        }

        // Stroke 5a: Inbound & Command Whitelist Projection + Schema Checks
        const inboundProjected = projectDelta(envelope.payload, binding.requestDelta, this.caps.extensions);
        const cleanCommand = projectDelta(inboundProjected, transition.commandDelta, this.caps.extensions);
        const schemaViolations = this.validateAgainstModel(
          cleanCommand,
          transition.commandModelId ? this.skeleton.models[transition.commandModelId] : undefined
        );
        if (schemaViolations.length > 0) {
          return {
            ok: false,
            failure: {
              ok: false,
              code: "INVARIANT_VIOLATION",
              message: "Command schema validation failed",
              violations: schemaViolations
            }
          };
        }

        // Stroke 5b: Declarative Read-Only Context Loads (master data / temporal effective-dated / sibling aggregates)
        const contextData: JsonObj = {};
        const readEntityOrCreateCmdField = (path: string): unknown => {
          const fromEntity = getPathValue(loaded.data, path);
          if ((fromEntity === undefined || fromEntity === null || fromEntity === "") && isCreate) {
            return getPathValue(cleanCommand, path);
          }
          return fromEntity;
        };
        for (const cl of transition.contextLoads ?? []) {
          const rawLookupId =
            cl.idSourceRoot === "command"
              ? getPathValue(cleanCommand, cl.idSourcePath)
              : readEntityOrCreateCmdField(cl.idSourcePath);
          const lookupId =
            rawLookupId !== undefined && rawLookupId !== null ? String(rawLookupId) : "";

          let asOfVal = now;
          if (cl.asOfSource?.kind === "command") {
            const v = getPathValue(cleanCommand, cl.asOfSource.path);
            if (v !== undefined && v !== null && v !== "") asOfVal = String(v);
          } else if (cl.asOfSource?.kind === "entity") {
            const v = readEntityOrCreateCmdField(cl.asOfSource.path);
            if (v !== undefined && v !== null && v !== "") asOfVal = String(v);
          }

          const ctxTenantField =
            this.skeleton.machines[cl.modelId]?.tenantField ??
            this.skeleton.adapterPlans.persistence?.[cl.modelId]?.tenantField;

          const buildExtraFilters = (): SearchFilterPredicate[] => {
            const out: SearchFilterPredicate[] = [];
            for (const ew of cl.extraWhere ?? []) {
              const val =
                ew.sourceRoot === "literal"
                  ? ew.sourcePathOrValue
                  : ew.sourceRoot === "command"
                    ? getPathValue(cleanCommand, String(ew.sourcePathOrValue ?? ""))
                    : readEntityOrCreateCmdField(String(ew.sourcePathOrValue ?? ""));
              if (val !== undefined) {
                out.push({ field: ew.targetField, op: "eq", value: val as string | number | boolean });
              }
            }
            return out;
          };

          if (cl.many) {
            const keyField = cl.matchField ?? "id";
            const manyFilters: SearchFilterPredicate[] = [];
            if (lookupId) {
              manyFilters.push({ field: keyField, op: "eq", value: lookupId });
            }
            manyFilters.push(...buildExtraFilters());
            if (cl.temporalValidFromField) {
              manyFilters.push({
                field: cl.temporalValidFromField,
                op: "lte",
                value: asOfVal
              });
            }
            if (ctxTenantField && !binding.systemBypassAccess && principal.tenantId) {
              manyFilters.push({
                field: ctxTenantField,
                op: "eq",
                value: principal.tenantId
              });
            }
            const ctxPage = await this.caps.store.search(cl.modelId, {
              pageNumber: 0,
              pageSize: 500,
              sortBy: "id",
              sortDirection: "ASC",
              filters: manyFilters,
              asOf: asOfVal
            });
            const filteredMany = ctxPage.data
              .filter((candidate) => {
                if (!cl.temporalValidToField) return true;
                const vt = candidate.data[cl.temporalValidToField];
                return vt === null || vt === undefined || vt === "" || String(vt) > asOfVal;
              })
              .map((candidate) => structuredClone(candidate.data));
            if (cl.required && filteredMany.length === 0) {
              return {
                ok: false,
                failure: {
                  ok: false,
                  code: "INVARIANT_VIOLATION",
                  message: `Referenced context collection '${cl.alias}' (${cl.modelId}/${lookupId}) is empty`,
                  violations: [{ field: cl.idSourcePath, errorKey: `context.${cl.alias}.notFound` }]
                }
              };
            }
            contextData[cl.alias] = filteredMany;
            continue;
          }

          let loadedCtx: StoredRecord | null = null;
          if (lookupId) {
            if (cl.matchField || cl.temporalValidFromField || (cl.extraWhere?.length ?? 0) > 0) {
              const keyField = cl.matchField ?? "id";
              const ctxFilters: SearchFilterPredicate[] = [
                { field: keyField, op: "eq", value: lookupId },
                ...buildExtraFilters()
              ];
              if (cl.temporalValidFromField) {
                ctxFilters.push({
                  field: cl.temporalValidFromField,
                  op: "lte",
                  value: asOfVal
                });
              }
              if (ctxTenantField && !binding.systemBypassAccess && principal.tenantId) {
                ctxFilters.push({
                  field: ctxTenantField,
                  op: "eq",
                  value: principal.tenantId
                });
              }
              const ctxPage = await this.caps.store.search(cl.modelId, {
                pageNumber: 0,
                pageSize: 25,
                ...(cl.temporalValidFromField
                  ? { sortBy: cl.temporalValidFromField, sortDirection: "DESC" }
                  : {}),
                filters: ctxFilters,
                asOf: asOfVal
              });
              loadedCtx =
                ctxPage.data.find((candidate) => {
                  if (!cl.temporalValidToField) return true;
                  const vt = candidate.data[cl.temporalValidToField];
                  return vt === null || vt === undefined || vt === "" || String(vt) > asOfVal;
                }) ?? null;
            } else {
              loadedCtx = await this.caps.store.load(cl.modelId, lookupId, { asOf: asOfVal });
            }
          }

          const tenantAllowed =
            !ctxTenantField ||
            binding.systemBypassAccess ||
            (loadedCtx !== null && loadedCtx.data[ctxTenantField] === principal.tenantId);
          const validCtx = loadedCtx && tenantAllowed ? loadedCtx : null;

          if (!validCtx && cl.required) {
            return {
              ok: false,
              failure: {
                ok: false,
                code: "INVARIANT_VIOLATION",
                message: `Referenced context '${cl.alias}' (${cl.modelId}/${lookupId}${cl.temporalValidFromField ? ` @ ${asOfVal}` : ""}) not found`,
                violations: [{ field: cl.idSourcePath, errorKey: `context.${cl.alias}.notFound` }]
              }
            };
          }
          contextData[cl.alias] = validCtx ? structuredClone(validCtx.data) : null;
        }

        const stepScope: JsonObj = {
          ...preScope,
          command: cleanCommand,
          context: contextData
        };

        // Stroke 4b: State-Guard (with full entity + command + context visibility!)
        if (!evalPredicate(transition.guardAst, stepScope, this.caps.extensions)) {
          return {
            ok: false,
            failure: {
              ok: false,
              code: "STATE_CONFLICT",
              message: `Guard rejected transition '${transition.intent}' in state '${String(currentState)}'`,
              currentState: currentState ?? undefined
            }
          };
        }

        // Stroke 5c: Transition Domain Invariants
        const invariantViolations = transition.invariants
          .filter((inv) => !evalPredicate(inv.assertAst, stepScope, this.caps.extensions))
          .map((inv) => ({ field: inv.field, errorKey: inv.errorKey }));

        if (invariantViolations.length > 0) {
          return {
            ok: false,
            failure: {
              ok: false,
              code: "INVARIANT_VIOLATION",
              message: "Domain invariant violation",
              violations: invariantViolations
            }
          };
        }

        return {
          ok: true,
          loaded,
          currentState,
          transition,
          expectedVersion,
          cleanCommand,
          contextData,
          stepScope
        };
      };

      // Two-Phase Lock-Free OCC Split when synchronous external HTTP calls (outboundCalls) are present:
      // Phase 1 runs pre-validation & external HTTP calls OUTSIDE uow.executeAtomically (0 DB connections/locks held!),
      // Phase 2 opens uow.executeAtomically, re-verifies optimistic version, and commits state + outbox + timers atomically.
      let preValidatedOutsideTx:
        | Extract<Awaited<ReturnType<typeof prepareAndValidatePreState>>, { readonly ok: true }>
        | undefined;
      let preFetchedOutboundSeedData: JsonObj | undefined;

      if (mayInvokeExternalOutbound) {
        const pre = await prepareAndValidatePreState();
        if (!pre.ok) return pre.failure;

        if ((pre.transition.outboundCalls?.length ?? 0) > 0 && !pre.transition.customHandler) {
          const commandPatch = projectDelta(
            pre.cleanCommand,
            pre.transition.patchDelta,
            this.caps.extensions
          );
          let stagedData: JsonObj = {
            ...pre.loaded.data,
            ...commandPatch,
            id,
            ...(isCreate && machine.tenantField ? { [machine.tenantField]: principal.tenantId } : {}),
            [machine.stateField]: pre.transition.targetState
          };

          // Early frozenFields check BEFORE firing external side-effect calls
          if (!isCreate && pre.currentState) {
            const frozenList = machine.states[pre.currentState]?.frozenFields ?? [];
            const earlyFrozenViolations = frozenList
              .filter((fName) => !deepEqual(pre.loaded.data[fName], stagedData[fName]))
              .map((fName) => ({
                field: fName,
                errorKey: `state.${pre.currentState}.frozenField.${fName}`
              }));
            if (earlyFrozenViolations.length > 0) {
              return {
                ok: false,
                code: "INVARIANT_VIOLATION",
                message: `Cannot modify frozen field(s) in state '${pre.currentState}'`,
                violations: earlyFrozenViolations,
                currentState: pre.currentState
              };
            }
          }

          for (const extCall of pre.transition.outboundCalls ?? []) {
            const extReq = projectDelta(
              { ...stagedData, ...pre.cleanCommand },
              extCall.requestDelta,
              this.caps.extensions
            );
            const rawExtResp = await this.caps.effects.emit(extCall.operationRef, extReq, {
              moduleId: this.skeleton.moduleId,
              modelId: binding.modelId,
              aggregateId: id,
              version: pre.loaded.version + 1,
              principalSubject: principal.subject,
              timestamp: now
            });
            if (rawExtResp && typeof rawExtResp === "object") {
              const extPatch = projectDelta(
                rawExtResp as JsonObj,
                extCall.responseDelta,
                this.caps.extensions
              );
              stagedData = { ...stagedData, ...extPatch };
            }
          }
          preValidatedOutsideTx = pre;
          preFetchedOutboundSeedData = stagedData;
        }
      }

      return await this.caps.uow.executeAtomically(async () => {
        let loaded: { readonly id: string; readonly data: JsonObj; readonly version: number };
        let currentState: string | null;
        let transition: NonNullable<typeof machine.createTransition>;
        let expectedVersion: number | null;
        let cleanCommand: JsonObj;
        let contextData: JsonObj;
        let stepScope: JsonObj;

        if (preValidatedOutsideTx) {
          // Strict OCC Re-Verification inside the atomic transaction after external I/O completes
          if (!isCreate) {
            const freshInTx = await this.caps.store.load(binding.modelId, id);
            if (!freshInTx) {
              return { ok: false, code: "NOT_FOUND", message: `${binding.modelId}/${id} not found` };
            }
            if (freshInTx.version !== preValidatedOutsideTx.loaded.version) {
              return {
                ok: false,
                code: "VERSION_CONFLICT",
                message: `Concurrent modification detected on ${binding.modelId}/${id} during external call: expected version ${String(preValidatedOutsideTx.loaded.version)}, actual ${String(freshInTx.version)}`,
                currentState: String(freshInTx.data[machine.stateField] ?? "")
              };
            }
          }
          loaded = preValidatedOutsideTx.loaded;
          currentState = preValidatedOutsideTx.currentState;
          transition = preValidatedOutsideTx.transition;
          expectedVersion = isCreate ? null : preValidatedOutsideTx.loaded.version;
          cleanCommand = preValidatedOutsideTx.cleanCommand;
          contextData = preValidatedOutsideTx.contextData;
          stepScope = preValidatedOutsideTx.stepScope;
        } else {
          const pre = await prepareAndValidatePreState();
          if (!pre.ok) return pre.failure;
          loaded = pre.loaded;
          currentState = pre.currentState;
          transition = pre.transition;
          expectedVersion = pre.expectedVersion;
          cleanCommand = pre.cleanCommand;
          contextData = pre.contextData;
          stepScope = pre.stepScope;
        }

        // Stroke 6: Compute Next State, Computed Fields, Derivations & Exact Diff
        let nextData: JsonObj;
        if (transition.customHandler) {
          const customOut = await this.caps.extensions.callHandler(transition.customHandler, stepScope);
          nextData = { ...loaded.data, ...customOut, id, [machine.stateField]: transition.targetState };
        } else {
          if (preFetchedOutboundSeedData) {
            nextData = { ...preFetchedOutboundSeedData };
          } else {
            const commandPatch = projectDelta(cleanCommand, transition.patchDelta, this.caps.extensions);
            nextData = {
              ...loaded.data,
              ...commandPatch,
              id,
              ...(isCreate && machine.tenantField ? { [machine.tenantField]: principal.tenantId } : {}),
              [machine.stateField]: transition.targetState
            };
          }

          for (const compField of transition.computedOrder) {
            const ast = transition.computed[compField];
            if (ast !== undefined) {
              const compScope: JsonObj = {
                entity: nextData,
                [binding.modelId]: nextData,
                state: String(nextData[machine.stateField] ?? ""),
                command: cleanCommand,
                context: contextData,
                principal,
                now
              };
              nextData[compField] = evalJsonLogic(ast, compScope, this.caps.extensions);
            }
          }
        }
        if (isCreate && machine.tenantField && principal.tenantId) {
          nextData[machine.tenantField] = principal.tenantId;
        }

        nextData = applyModelDerivations(
          this.skeleton.models[binding.modelId],
          nextData,
          { principal, now, state: String(nextData[machine.stateField] ?? ""), context: contextData },
          this.caps.extensions
        );

        // Stroke 6b: Rule-Driven Dynamic Decision Branching (post-outbound & post-derivation!)
        let effectiveTargetState = transition.targetState;
        let effectiveEffects: readonly CompiledEffectPlan[] = transition.effects;
        let effectiveDocGenerations: readonly CompiledDocumentGenerationPlan[] =
          transition.documentGenerations ?? [];
        let decisionTrace: DecisionExecutionTrace | undefined;

        if (transition.decide) {
          const decScope: JsonObj = {
            entity: nextData,
            [binding.modelId]: nextData,
            state: currentState ?? effectiveTargetState,
            command: cleanCommand,
            context: contextData,
            principal,
            now
          };
          let outcomeVal: unknown;
          if (transition.decide.decisionTableId) {
            const tablePlan = this.skeleton.decisionTables?.[transition.decide.decisionTableId];
            if (!tablePlan) {
              throw new Error(`Compiled decisionTable '${transition.decide.decisionTableId}' missing in skeleton`);
            }
            decisionTrace = evaluateDecisionTable(tablePlan, decScope, this.caps.extensions);
            outcomeVal = decisionTrace.outcome;
          } else {
            outcomeVal = evalJsonLogic(transition.decide.expressionAst ?? null, decScope, this.caps.extensions);
            decisionTrace = {
              tableId: `${transition.intent}.expr`,
              hitPolicy: "FIRST",
              outcome: outcomeVal,
              matchedRuleIds: []
            };
          }

          const outcomeKey = String(outcomeVal ?? "");
          const branch = transition.decide.branches[outcomeKey];
          if (!branch) {
            return {
              ok: false,
              code: "STATE_CONFLICT",
              message: `Decision outcome '${outcomeKey}' did not match any declared branch on '${transition.intent}'`,
              currentState: currentState ?? undefined
            };
          }

          effectiveTargetState = branch.targetState;
          nextData[machine.stateField] = effectiveTargetState;
          if (transition.decide.traceField) {
            nextData[transition.decide.traceField] = [...decisionTrace.matchedRuleIds];
          }
          if (transition.decide.outcomeField) {
            nextData[transition.decide.outcomeField] = outcomeVal;
          }
          for (const bField of branch.computedOrder) {
            const bAst = branch.computed[bField];
            if (bAst !== undefined) {
              const bScope: JsonObj = {
                entity: nextData,
                [binding.modelId]: nextData,
                state: effectiveTargetState,
                command: cleanCommand,
                context: contextData,
                principal,
                now
              };
              nextData[bField] = evalJsonLogic(bAst, bScope, this.caps.extensions);
            }
          }
          nextData = applyModelDerivations(
            this.skeleton.models[binding.modelId],
            nextData,
            { principal, now, state: effectiveTargetState, context: contextData },
            this.caps.extensions
          );
          effectiveEffects = [...transition.effects, ...branch.effects];
          if (branch.documentGenerations && branch.documentGenerations.length > 0) {
            effectiveDocGenerations = [...effectiveDocGenerations, ...branch.documentGenerations];
          }
        }

        // Stroke 6c: Enforce Source-State Frozen Fields (immutability law on current state)
        if (!isCreate && currentState) {
          const frozenList = machine.states[currentState]?.frozenFields ?? [];
          const frozenViolations = frozenList
            .filter((fName) => !deepEqual(loaded.data[fName], nextData[fName]))
            .map((fName) => ({
              field: fName,
              errorKey: `state.${currentState}.frozenField.${fName}`
            }));
          if (frozenViolations.length > 0) {
            return {
              ok: false,
              code: "INVARIANT_VIOLATION",
              message: `Cannot modify frozen field(s) in state '${currentState}'`,
              violations: frozenViolations,
              currentState
            };
          }
        }

        // Stroke 6c.2: Execute Declarative Outbound Document Generations (Claim-Check DocumentRef only!)
        const docGenEmittedEffects: EmittedEffectRecord[] = [];
        if (effectiveDocGenerations.length > 0) {
          for (const docGen of effectiveDocGenerations) {
            const templateData = projectDelta(
              { ...nextData, context: contextData, command: cleanCommand },
              docGen.delta,
              this.caps.extensions
            );
            const docResult = await this.caps.effects.emit(docGen.portId, templateData, {
              moduleId: this.skeleton.moduleId,
              modelId: binding.modelId,
              aggregateId: id,
              version: (expectedVersion ?? 0) + 1,
              principalSubject: principal.subject,
              timestamp: now
            });
            if (docResult && typeof docResult === "object" && !Array.isArray(docResult)) {
              const docRef = docResult as JsonObj;
              if (docGen.isArrayTarget) {
                const prevArr = Array.isArray(nextData[docGen.targetField])
                  ? (nextData[docGen.targetField] as readonly unknown[])
                  : [];
                nextData[docGen.targetField] = [...prevArr, docRef];
              } else {
                nextData[docGen.targetField] = docRef;
              }
              docGenEmittedEffects.push({
                effectId: docGen.templateId,
                portId: docGen.portId,
                payload: templateData
              });
            }
          }
          nextData = applyModelDerivations(
            this.skeleton.models[binding.modelId],
            nextData,
            { principal, now, state: effectiveTargetState, context: contextData },
            this.caps.extensions
          );
        }

        // Stroke 6d: Settle Rule-Driven 'always' Completion Transitions (bounded by MAX_ALWAYS_HOPS)
        let alwaysHops = 0;
        while (true) {
          const alwaysCandidates = machine.states[effectiveTargetState]?.alwaysTransitions ?? [];
          if (alwaysCandidates.length === 0) break;
          const alwScope: JsonObj = {
            entity: nextData,
            [binding.modelId]: nextData,
            state: effectiveTargetState,
            command: cleanCommand,
            principal,
            now
          };
          const matchedAlw = alwaysCandidates.find((a) =>
            evalPredicate(a.guardAst, alwScope, this.caps.extensions)
          );
          if (!matchedAlw) break;

          alwaysHops += 1;
          if (alwaysHops > MAX_ALWAYS_HOPS) {
            return {
              ok: false,
              code: "STATE_CONFLICT",
              message: `Exceeded maximum 'always' auto-transition depth (${MAX_ALWAYS_HOPS}) in '${binding.modelId}'`,
              currentState: effectiveTargetState
            };
          }

          effectiveTargetState = matchedAlw.targetState;
          nextData[machine.stateField] = effectiveTargetState;
          for (const cField of matchedAlw.computedOrder) {
            const cAst = matchedAlw.computed[cField];
            if (cAst !== undefined) {
              nextData[cField] = evalJsonLogic(
                cAst,
                {
                  entity: nextData,
                  [binding.modelId]: nextData,
                  state: effectiveTargetState,
                  command: cleanCommand,
                  principal,
                  now
                },
                this.caps.extensions
              );
            }
          }
          nextData = applyModelDerivations(
            this.skeleton.models[binding.modelId],
            nextData,
            { principal, now, state: effectiveTargetState },
            this.caps.extensions
          );
          effectiveEffects = [...effectiveEffects, ...matchedAlw.effects];
        }

        // Stroke 6d.2: Automatic WORM Legal-Hold Freeze on Target-State Frozen DocumentRefs
        const targetFrozenFields = machine.states[effectiveTargetState]?.frozenFields ?? [];
        const wormBlobIdsToLock: string[] = [];
        const isDocRefLike = (v: unknown): v is JsonObj =>
          Boolean(
            v &&
              typeof v === "object" &&
              !Array.isArray(v) &&
              typeof (v as JsonObj)["blobId"] === "string" &&
              typeof (v as JsonObj)["sha256"] === "string"
          );

        for (const fName of targetFrozenFields) {
          const val = nextData[fName];
          if (isDocRefLike(val)) {
            if (!val["wormLocked"]) {
              nextData[fName] = { ...val, wormLocked: true };
              wormBlobIdsToLock.push(String(val["blobId"]));
            }
          } else if (Array.isArray(val)) {
            let changed = false;
            const lockedArr = val.map((entry) => {
              if (isDocRefLike(entry) && !entry["wormLocked"]) {
                changed = true;
                wormBlobIdsToLock.push(String(entry["blobId"]));
                return { ...entry, wormLocked: true };
              }
              return entry;
            });
            if (changed) {
              nextData[fName] = lockedArr;
            }
          }
        }
        if (wormBlobIdsToLock.length > 0) {
          await this.caps.effects.emit(
            "blob.wormLock",
            { blobIds: wormBlobIdsToLock },
            {
              moduleId: this.skeleton.moduleId,
              modelId: binding.modelId,
              aggregateId: id,
              version: (expectedVersion ?? 0) + 1,
              principalSubject: principal.subject,
              timestamp: now
            }
          );
        }

        // Stroke 6e: Enforce Target-State Post-Condition Invariants (regardless of how target state was reached!)
        const targetStateInvariants = machine.states[effectiveTargetState]?.stateInvariants ?? [];
        if (targetStateInvariants.length > 0) {
          const postScope: JsonObj = {
            entity: nextData,
            [binding.modelId]: nextData,
            state: effectiveTargetState,
            command: cleanCommand,
            principal,
            now
          };
          const postViolations = targetStateInvariants
            .filter((inv) => !evalPredicate(inv.assertAst, postScope, this.caps.extensions))
            .map((inv) => ({ field: inv.field, errorKey: inv.errorKey }));
          if (postViolations.length > 0) {
            return {
              ok: false,
              code: "INVARIANT_VIOLATION",
              message: `Target state '${effectiveTargetState}' invariant violation`,
              violations: postViolations,
              currentState: currentState ?? undefined
            };
          }
        }

        const diff = computeFieldDiff(isCreate ? {} : loaded.data, nextData);
        const redactedDiff = redactSensitiveDiff(
          diff,
          this.skeleton.models[binding.modelId]?.sensitiveFields
        );

        // Stroke 7a & 7b: Save Atomically (incl. Audit Log + Regulatory Decision Trace + DSG/GDPR PII Redaction) & Emit Outbox + SLA Timers
        const savedVersion = await this.caps.store.save(
          binding.modelId,
          id,
          expectedVersion,
          nextData,
          diff,
          {
            intent: transition.intent,
            state: effectiveTargetState,
            principalSubject: principal.subject,
            timestamp: now,
            redactedDiff,
            ...(decisionTrace ? { decisionTrace } : {})
          }
        );

        // Enforce post-save Row-Level Security on create when enforceOnCreate is enabled (rolls back UoW atomically!)
        if (isCreate && this.skeleton.rowPolicies?.[binding.modelId]?.enforceOnCreate) {
          const createRlsDeny = await this.verifyRecordPassesRowPolicy(
            binding.modelId,
            id,
            principal,
            now,
            binding.systemBypassAccess
          );
          if (createRlsDeny) {
            throw new RowPolicyCreateDeniedError(createRlsDeny.code, createRlsDeny.message);
          }
        }

        const emittedEffects = [
          ...docGenEmittedEffects,
          ...(await this.emitEffects(
            effectiveEffects,
            binding.modelId,
            id,
            savedVersion,
            nextData,
            diff,
            principal.subject,
            now
          ))
        ];

        // Cancel previous state's SLA timers on state exit
        if (!isCreate && currentState && currentState !== effectiveTargetState) {
          const prevTimers = machine.states[currentState]?.timers;
          if (prevTimers && prevTimers.length > 0) {
            const cancelPayload: JsonObj = { state: currentState, targetId: id };
            await this.caps.effects.emit("timer.cancel", cancelPayload, {
              moduleId: this.skeleton.moduleId,
              modelId: binding.modelId,
              aggregateId: id,
              version: savedVersion,
              principalSubject: principal.subject,
              timestamp: now
            });
            emittedEffects.push({
              effectId: `timer.cancel::${currentState}`,
              portId: "timer.cancel",
              payload: cancelPayload
            });
          }
        }

        // Arm new state's SLA timers on state entry
        if (isCreate || currentState !== effectiveTargetState) {
          const nextTimers = machine.states[effectiveTargetState]?.timers;
          for (const tmr of nextTimers ?? []) {
            const baseMs = Number.isFinite(Date.parse(now)) ? Date.parse(now) : Date.now();
            const dueAt = new Date(baseMs + tmr.delayMs).toISOString();
            const schedulePayload: JsonObj = {
              timerId: tmr.id,
              state: tmr.state,
              delayMs: tmr.delayMs,
              dueAt,
              bindingId: tmr.bindingId,
              targetId: id
            };
            await this.caps.effects.emit("timer.schedule", schedulePayload, {
              moduleId: this.skeleton.moduleId,
              modelId: binding.modelId,
              aggregateId: id,
              version: savedVersion,
              principalSubject: principal.subject,
              timestamp: now
            });
            emittedEffects.push({
              effectId: `timer.schedule::${tmr.id}`,
              portId: "timer.schedule",
              payload: schedulePayload
            });
          }
        }

        // Stroke 7c: Re-hydrate joined relation fields if configured & Project Response
        const tablePlan = this.skeleton.adapterPlans.persistence?.[binding.modelId];
        let responseEntitySource = nextData;
        if ((tablePlan?.relations?.length ?? 0) > 0) {
          const reloadedWithJoins = await this.caps.store.load(binding.modelId, id, { asOf: now });
          if (reloadedWithJoins) {
            responseEntitySource = { ...nextData, ...reloadedWithJoins.data };
          }
        }

        const responseData = this.decorateAndProjectResponse(
          binding.modelId,
          machine.id,
          responseEntitySource,
          savedVersion,
          binding.responseDelta,
          binding.affordanceField,
          binding.versionField,
          { principal, now }
        );

        return {
          ok: true,
          status: isCreate ? "CREATED" : "OK",
          id,
          version: savedVersion,
          state: effectiveTargetState,
          data: responseData,
          diff,
          emittedEffects,
          ...(decisionTrace ? { decisionTrace } : {})
        };
      });
    } catch (err) {
      if (err instanceof RowPolicyCreateDeniedError) {
        return {
          ok: false,
          code: err.code,
          message: err.message
        };
      }
      if (err instanceof OptimisticLockConflictError) {
        return {
          ok: false,
          code: "VERSION_CONFLICT",
          message: err.message
        };
      }
      if (err instanceof DecisionEvaluationError) {
        return {
          ok: false,
          code: "INVARIANT_VIOLATION",
          message: err.message,
          violations: [{ errorKey: err.errorKey }]
        };
      }
      throw err;
    }
  }

  async read(envelope: { readonly bindingId: string; readonly targetId: string }): Promise<QueryResult> {
    const binding = this.skeleton.bindings[envelope.bindingId];
    if (!binding) {
      return { ok: false, code: "NOT_FOUND", message: `Unknown binding '${envelope.bindingId}'` };
    }
    const machine = this.skeleton.machines[binding.machineId];
    const effectiveTenantField =
      machine?.tenantField ??
      this.skeleton.adapterPlans.persistence?.[binding.modelId]?.tenantField;
    const principal = this.caps.context.principal();
    const now = this.caps.context.now();
    if (effectiveTenantField && !principal.tenantId) {
      return { ok: false, code: "FORBIDDEN", message: "Tenant claim required" };
    }
    const loaded = await this.caps.store.load(binding.modelId, envelope.targetId, { asOf: now });
    if (
      !loaded ||
      (effectiveTenantField && loaded.data[effectiveTenantField] !== principal.tenantId)
    ) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `${binding.modelId}/${envelope.targetId} not found`
      };
    }
    const rlsReadDeny = await this.verifyRecordPassesRowPolicy(
      binding.modelId,
      envelope.targetId,
      principal,
      now,
      binding.systemBypassAccess
    );
    if (rlsReadDeny) {
      return { ok: false, code: rlsReadDeny.code, message: rlsReadDeny.message };
    }
    const modelPlan = this.skeleton.models[binding.modelId];
    const readContext = await this.loadReadModelContext(
      modelPlan?.contextLoads,
      loaded.data,
      principal,
      now,
      binding.systemBypassAccess
    );
    const loadedState = String(loaded.data[machine?.stateField ?? "status"] ?? "");
    const enriched = applyModelDerivations(
      modelPlan,
      loaded.data,
      { principal, now, state: loadedState, context: readContext },
      this.caps.extensions
    );
    const projected = this.decorateAndProjectResponse(
      binding.modelId,
      binding.machineId,
      enriched,
      loaded.version,
      binding.responseDelta,
      binding.affordanceField,
      binding.versionField,
      { principal, now }
    );
    return { ok: true, id: loaded.id, version: loaded.version, data: projected };
  }

  async search(envelope: {
    readonly bindingId: string;
    readonly criteria?: SearchCriteria;
  }): Promise<SearchResult> {
    const binding = this.skeleton.bindings[envelope.bindingId];
    if (!binding) {
      return { ok: false, code: "NOT_FOUND", message: `Unknown binding '${envelope.bindingId}'` };
    }
    const machine = this.skeleton.machines[binding.machineId];
    const effectiveTenantField =
      machine?.tenantField ??
      this.skeleton.adapterPlans.persistence?.[binding.modelId]?.tenantField;
    const principal = this.caps.context.principal();
    const now = this.caps.context.now();
    if (effectiveTenantField && !principal.tenantId) {
      return { ok: false, code: "FORBIDDEN", message: "Tenant claim required" };
    }
    const baseCriteria: SearchCriteria = envelope.criteria ?? { pageNumber: 0, pageSize: 20 };
    const rlsResolved = this.resolveRowPolicyBranches(
      binding.modelId,
      principal,
      binding.systemBypassAccess
    );
    const criteria: SearchCriteria = {
      ...baseCriteria,
      asOf: baseCriteria.asOf ?? now,
      ...(effectiveTenantField
        ? {
            filters: [
              ...(baseCriteria.filters ?? []),
              { field: effectiveTenantField, op: "eq", value: principal.tenantId }
            ]
          }
        : {}),
      ...(rlsResolved.kind === "enforced" ? { anyOfFilters: rlsResolved.anyOfFilters } : {})
    };
    const page = await this.caps.store.search(binding.modelId, criteria);

    const modelPlan = this.skeleton.models[binding.modelId];
    const projectedItems = await Promise.all(
      page.data.map(async (record) => {
        const readContext = await this.loadReadModelContext(
          modelPlan?.contextLoads,
          record.data,
          principal,
          criteria.asOf ?? now,
          binding.systemBypassAccess
        );
        const recState = String(record.data[machine?.stateField ?? "status"] ?? "");
        const enriched = applyModelDerivations(
          modelPlan,
          record.data,
          { principal, now, state: recState, context: readContext },
          this.caps.extensions
        );
        return this.decorateAndProjectResponse(
          binding.modelId,
          binding.machineId,
          enriched,
          record.version,
          binding.responseDelta,
          binding.affordanceField,
          binding.versionField,
          { principal, now }
        );
      })
    );

    return {
      ok: true,
      page: {
        pageNumber: page.pageNumber,
        pageSize: page.pageSize,
        totalCount: page.totalCount,
        data: projectedItems
      }
    };
  }

  async history(envelope: {
    readonly bindingId: string;
    readonly targetId: string;
  }): Promise<HistoryResult> {
    const binding = this.skeleton.bindings[envelope.bindingId];
    if (!binding) {
      return { ok: false, code: "NOT_FOUND", message: `Unknown binding '${envelope.bindingId}'` };
    }
    const machine = this.skeleton.machines[binding.machineId];
    const principal = this.caps.context.principal();
    const now = this.caps.context.now();
    if (machine?.tenantField && !principal.tenantId) {
      return { ok: false, code: "FORBIDDEN", message: "Tenant claim required" };
    }
    const loaded = await this.caps.store.load(binding.modelId, envelope.targetId, { asOf: now });
    if (
      !loaded ||
      (machine?.tenantField && loaded.data[machine.tenantField] !== principal.tenantId)
    ) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `${binding.modelId}/${envelope.targetId} not found`
      };
    }
    const rlsHistDeny = await this.verifyRecordPassesRowPolicy(
      binding.modelId,
      envelope.targetId,
      principal,
      now,
      binding.systemBypassAccess
    );
    if (rlsHistDeny) {
      return { ok: false, code: rlsHistDeny.code, message: rlsHistDeny.message };
    }

    const rawHistory: readonly AuditHistoryEntry[] = this.caps.store.loadHistory
      ? await this.caps.store.loadHistory(binding.modelId, envelope.targetId)
      : [];

    const sanitizedEntries: AuditHistoryEntry[] = rawHistory.map((entry) => {
      const whitelistedDiff = projectDelta(entry.diff, binding.responseDelta, this.caps.extensions);
      const maskedDiff = this.applyReadPolicies(
        binding.modelId,
        loaded.data,
        whitelistedDiff,
        { principal, now }
      );
      return {
        ...entry,
        diff: maskedDiff
      };
    });

    return {
      ok: true,
      id: envelope.targetId,
      entries: sanitizedEntries
    };
  }

  private async loadReadModelContext(
    plans: readonly NonNullable<CompiledModelPlan["contextLoads"]>[number][] | undefined,
    entityData: JsonObj,
    principal: PrincipalContext,
    now: string,
    systemBypassAccess?: boolean
  ): Promise<JsonObj> {
    if (!plans || plans.length === 0) return {};
    const contextData: JsonObj = {};
    for (const cl of plans) {
      if (cl.idSourceRoot !== "entity") continue;
      const rawLookupId = getPathValue(entityData, cl.idSourcePath);
      const lookupId = rawLookupId !== undefined && rawLookupId !== null ? String(rawLookupId) : "";
      let asOfVal = now;
      if (cl.asOfSource?.kind === "entity") {
        const v = getPathValue(entityData, cl.asOfSource.path);
        if (v !== undefined && v !== null && v !== "") asOfVal = String(v);
      }
      const ctxTenantField =
        this.skeleton.machines[cl.modelId]?.tenantField ??
        this.skeleton.adapterPlans.persistence?.[cl.modelId]?.tenantField;
      const extraFilters: SearchFilterPredicate[] = [];
      for (const ew of cl.extraWhere ?? []) {
        if (ew.sourceRoot === "command") continue;
        const val =
          ew.sourceRoot === "literal"
            ? ew.sourcePathOrValue
            : getPathValue(entityData, String(ew.sourcePathOrValue ?? ""));
        if (val !== undefined) {
          extraFilters.push({ field: ew.targetField, op: "eq", value: val as string | number | boolean });
        }
      }
      if (cl.many) {
        const manyFilters: SearchFilterPredicate[] = [];
        if (lookupId) {
          manyFilters.push({ field: cl.matchField ?? "id", op: "eq", value: lookupId });
        }
        manyFilters.push(...extraFilters);
        if (cl.temporalValidFromField) {
          manyFilters.push({ field: cl.temporalValidFromField, op: "lte", value: asOfVal });
        }
        if (ctxTenantField && !systemBypassAccess && principal.tenantId) {
          manyFilters.push({ field: ctxTenantField, op: "eq", value: principal.tenantId });
        }
        const ctxPage = await this.caps.store.search(cl.modelId, {
          pageNumber: 0,
          pageSize: 500,
          sortBy: "id",
          sortDirection: "ASC",
          filters: manyFilters,
          asOf: asOfVal
        });
        contextData[cl.alias] = ctxPage.data
          .filter((candidate) => {
            if (!cl.temporalValidToField) return true;
            const vt = candidate.data[cl.temporalValidToField];
            return vt === null || vt === undefined || vt === "" || String(vt) > asOfVal;
          })
          .map((candidate) => structuredClone(candidate.data));
      } else {
        let loadedCtx: StoredRecord | null = null;
        if (lookupId) {
          if (cl.matchField || cl.temporalValidFromField || extraFilters.length > 0) {
            const ctxFilters: SearchFilterPredicate[] = [
              { field: cl.matchField ?? "id", op: "eq", value: lookupId },
              ...extraFilters
            ];
            if (cl.temporalValidFromField) {
              ctxFilters.push({ field: cl.temporalValidFromField, op: "lte", value: asOfVal });
            }
            if (ctxTenantField && !systemBypassAccess && principal.tenantId) {
              ctxFilters.push({ field: ctxTenantField, op: "eq", value: principal.tenantId });
            }
            const ctxPage = await this.caps.store.search(cl.modelId, {
              pageNumber: 0,
              pageSize: 25,
              ...(cl.temporalValidFromField
                ? { sortBy: cl.temporalValidFromField, sortDirection: "DESC" }
                : {}),
              filters: ctxFilters,
              asOf: asOfVal
            });
            loadedCtx =
              ctxPage.data.find((candidate) => {
                if (!cl.temporalValidToField) return true;
                const vt = candidate.data[cl.temporalValidToField];
                return vt === null || vt === undefined || vt === "" || String(vt) > asOfVal;
              }) ?? null;
          } else {
            loadedCtx = await this.caps.store.load(cl.modelId, lookupId, { asOf: asOfVal });
          }
        }
        contextData[cl.alias] = loadedCtx ? structuredClone(loadedCtx.data) : null;
      }
    }
    return contextData;
  }

  // --- Declarative Context-Driven Row-Level Security (SQL Pushdown + Single-Record Guard) ---

  private resolveRowPolicyBranches(
    modelId: string,
    principal: PrincipalContext,
    systemBypass?: boolean
  ):
    | { readonly kind: "bypass" }
    | {
        readonly kind: "enforced";
        readonly policy: CompiledRowPolicyPlan;
        readonly anyOfFilters: readonly (readonly SearchFilterPredicate[])[];
      } {
    const policy = this.skeleton.rowPolicies?.[modelId];
    if (!policy || systemBypass) {
      return { kind: "bypass" };
    }
    if (policy.bypassRoles.some((r) => principal.roles.includes(r))) {
      return { kind: "bypass" };
    }

    const activeBranches: SearchFilterPredicate[][] = [];
    for (const branch of policy.branches) {
      if (
        branch.whenRoles &&
        branch.whenRoles.length > 0 &&
        !branch.whenRoles.some((r) => principal.roles.includes(r))
      ) {
        continue;
      }
      const preds: SearchFilterPredicate[] = [];
      let branchValid = true;
      for (const p of branch.predicates) {
        let val: unknown;
        if (p.hasStaticValue) {
          val = p.staticValue;
        } else if (p.principalFrom === "subject") {
          val = principal.subject;
        } else if (p.principalFrom === "tenantId") {
          val = principal.tenantId;
        } else if (p.principalFrom?.startsWith("claims.")) {
          val = getPathValue(principal.claims, p.principalFrom.slice("claims.".length));
        }

        if (
          val === undefined ||
          val === null ||
          val === "" ||
          (p.op === "in" && (!Array.isArray(val) || val.length === 0))
        ) {
          branchValid = false;
          break;
        }
        preds.push({ field: p.field, op: p.op, value: val });
      }
      if (branchValid) {
        activeBranches.push(preds);
      }
    }

    return { kind: "enforced", policy, anyOfFilters: activeBranches };
  }

  private async verifyRecordPassesRowPolicy(
    modelId: string,
    recordId: string,
    principal: PrincipalContext,
    now: string,
    systemBypass?: boolean
  ): Promise<{ readonly code: ErrorCode; readonly message: string } | null> {
    const resolved = this.resolveRowPolicyBranches(modelId, principal, systemBypass);
    if (resolved.kind === "bypass") return null;

    const denyResponse = {
      code: resolved.policy.onDeny,
      message:
        resolved.policy.onDeny === "NOT_FOUND"
          ? `${modelId}/${recordId} not found`
          : `Row-level security policy denied access to ${modelId}/${recordId}`
    };

    if (resolved.anyOfFilters.length === 0) {
      return denyResponse;
    }

    const checkPage = await this.caps.store.search(modelId, {
      pageNumber: 0,
      pageSize: 1,
      filters: [{ field: "id", op: "eq", value: recordId }],
      anyOfFilters: resolved.anyOfFilters,
      asOf: now
    });
    return checkPage.totalCount > 0 ? null : denyResponse;
  }

  // --- Frontend Singleton Statechart Execution (same 7-stroke cycle over UIModels bundle) ---

  private async dispatchSingletonUiStep(
    envelope: DispatchEnvelope,
    intent: string,
    machineId: string
  ): Promise<ExecutionResult> {
    const machine = this.skeleton.machines[machineId]!;
    const singletonKey = machine.singletonId!;
    const principal = this.caps.context.principal();
    const now = this.caps.context.now();

    return this.caps.uow.executeAtomically(async () => {
      const loaded =
        (await this.caps.store.load(machineId, singletonKey)) ??
        this.createInitialUiBundle(machineId);

      const currentState = String(loaded.data[machine.stateField] ?? machine.initialState);

      // Direct navigation / synchronization intent (from URL router adapter)
      if (intent === "__NAVIGATE__" && typeof envelope.payload?.["targetState"] === "string") {
        const targetState = envelope.payload["targetState"];
        if (!machine.states[targetState]) {
          return { ok: false, code: "NOT_FOUND", message: `Unknown UI state '${targetState}'` };
        }
        let nextBundle: JsonObj = structuredClone(loaded.data);
        const bindings = (envelope.payload["bindings"] as JsonObj | undefined) ?? {};
        for (const [dottedTarget, val] of Object.entries(bindings)) {
          setPathValue(nextBundle, dottedTarget, val);
        }
        this.applyUiLcaExitResets(machine, currentState, targetState, nextBundle);
        nextBundle[machine.stateField] = targetState;
        nextBundle = this.recomputeAllUiDerivations(nextBundle, { principal, now });
        const settledNav = this.settleUiAlwaysTransitions(machine, nextBundle, { principal, now });
        if (!settledNav.ok) return settledNav.error;
        nextBundle = settledNav.bundle;
        const settledTarget = String(nextBundle[machine.stateField]);
        const diff = computeFieldDiff(loaded.data, nextBundle);
        const ver = await this.caps.store.save(machineId, singletonKey, null, nextBundle, diff);
        const entryEmitted = await this.runUiEffects(
          machine.states[settledTarget]!.entryEffects,
          machineId,
          singletonKey,
          ver,
          nextBundle,
          principal.subject,
          now
        );
        const finalStored = (await this.caps.store.load(machineId, singletonKey))!;
        return {
          ok: true,
          status: "OK",
          id: singletonKey,
          version: finalStored.version,
          state: String(finalStored.data[machine.stateField]),
          data: finalStored.data,
          diff,
          emittedEffects: entryEmitted
        };
      }

      // Direct model field edit intent (live typing in Forms)
      if (intent === "__PATCH_MODEL__" && typeof envelope.payload?.["model"] === "string") {
        const modelName = envelope.payload["model"];
        const patchObj = (envelope.payload["patch"] as JsonObj | undefined) ?? {};
        const modelPlan = this.skeleton.models[modelName];
        if (!modelPlan) {
          return { ok: false, code: "NOT_FOUND", message: `Unknown UI model '${modelName}'` };
        }
        let nextBundle: JsonObj = structuredClone(loaded.data);
        const currentModel = (nextBundle[modelName] as JsonObj | undefined) ?? {};
        const updatedModel: JsonObj = { ...currentModel };
        const changedFields = new Set<string>();
        for (const [field, val] of Object.entries(patchObj)) {
          if (Object.hasOwn(modelPlan.fields, field) && !modelPlan.fields[field]!.readOnly) {
            if (!deepEqual(currentModel[field], val)) {
              changedFields.add(field);
            }
            updatedModel[field] = structuredClone(val);
          }
        }
        // Cascading lookup/autocomplete reset: when a parent field changes, transitively clear dependent child selections
        if (changedFields.size > 0) {
          const resetQueue = [...changedFields];
          const visitedResets = new Set<string>(changedFields);
          while (resetQueue.length > 0) {
            const parentField = resetQueue.shift()!;
            for (const [candName, candDesc] of Object.entries(modelPlan.fields)) {
              if (candDesc.readOnly || Object.hasOwn(patchObj, candName)) continue;
              const deps = candDesc.semantics?.dependsOn;
              if (!deps) continue;
              if (Object.values(deps).includes(parentField)) {
                if (updatedModel[candName] !== "" && updatedModel[candName] !== undefined) {
                  updatedModel[candName] = "";
                }
                if (!visitedResets.has(candName)) {
                  visitedResets.add(candName);
                  resetQueue.push(candName);
                }
              }
            }
          }
        }
        nextBundle[modelName] = updatedModel;
        nextBundle = this.recomputeAllUiDerivations(nextBundle, { principal, now });
        const settledPatch = this.settleUiAlwaysTransitions(machine, nextBundle, { principal, now });
        if (!settledPatch.ok) return settledPatch.error;
        nextBundle = settledPatch.bundle;
        const nextSt = String(nextBundle[machine.stateField]);
        const diff = computeFieldDiff(loaded.data, nextBundle);
        const ver = await this.caps.store.save(machineId, singletonKey, null, nextBundle, diff);
        return {
          ok: true,
          status: "OK",
          id: singletonKey,
          version: ver,
          state: nextSt,
          data: nextBundle,
          diff,
          emittedEffects: []
        };
      }

      const stateNode = machine.states[currentState];
      const transition: CompiledTransitionPlan | undefined = stateNode?.transitions[intent];
      if (!transition) {
        return {
          ok: false,
          code: "STATE_CONFLICT",
          message: `UI intent '${intent}' is not handled in state '${currentState}'`,
          currentState
        };
      }

      // Guards evaluate against current snapshot (including first-class 'state'):
      const guardCheck = checkFrontendTransitionAllowed(
        transition,
        { ...loaded.data, state: currentState },
        { principal, now },
        this.caps.extensions
      );
      if (!guardCheck.allowed) {
        return {
          ok: false,
          code: guardCheck.reason === "FORBIDDEN" ? "FORBIDDEN" : "STATE_CONFLICT",
          message: `UI transition '${intent}' blocked (${String(guardCheck.reason)})`,
          currentState
        };
      }

      let nextBundle: JsonObj = structuredClone(loaded.data);
      for (const resetId of transition.resetModels) {
        nextBundle[resetId] = this.buildModelDefaults(this.skeleton.models[resetId]);
      }
      if (transition.patchPath && envelope.payload) {
        const valueToPatch = Object.hasOwn(envelope.payload, "value")
          ? envelope.payload["value"]
          : envelope.payload;
        const existingAtPath = getPathValue(nextBundle, transition.patchPath);
        if (
          existingAtPath &&
          typeof existingAtPath === "object" &&
          !Array.isArray(existingAtPath) &&
          valueToPatch &&
          typeof valueToPatch === "object" &&
          !Array.isArray(valueToPatch)
        ) {
          setPathValue(nextBundle, transition.patchPath, {
            ...(existingAtPath as JsonObj),
            ...(valueToPatch as JsonObj)
          });
        } else {
          setPathValue(nextBundle, transition.patchPath, structuredClone(valueToPatch));
        }
      }
      if (transition.computedOrder.length > 0) {
        for (const compTarget of transition.computedOrder) {
          const ast = transition.computed[compTarget];
          if (ast !== undefined) {
            const val = evalJsonLogic(
              ast,
              { ...nextBundle, state: currentState, principal, now },
              this.caps.extensions
            );
            setPathValue(nextBundle, compTarget, structuredClone(val));
          }
        }
      }

      nextBundle = this.recomputeAllUiDerivations(nextBundle, { principal, now });

      // Check fieldPolicies validWhen / requiredWhen if invoking an outbound command model
      for (const eff of transition.effects) {
        if (eff.kind === "http" && eff.inputModel) {
          const callPlan = this.skeleton.adapterPlans.openapiCalls?.[eff.portId];
          if (callPlan && this.skeleton.models[eff.inputModel]?.fields[callPlan.versionField]) {
            const existingCmd = (nextBundle[eff.inputModel] as JsonObj | undefined) ?? {};
            if (existingCmd[callPlan.versionField] === undefined) {
              for (const modelVal of Object.values(nextBundle)) {
                if (
                  modelVal &&
                  typeof modelVal === "object" &&
                  typeof (modelVal as JsonObj)[callPlan.versionField] === "number"
                ) {
                  nextBundle = {
                    ...nextBundle,
                    [eff.inputModel]: {
                      ...existingCmd,
                      [callPlan.versionField]: (modelVal as JsonObj)[callPlan.versionField]
                    }
                  };
                  break;
                }
              }
            }
          }
          const violations = this.validateUiModelBeforeInvoke(
            eff.inputModel,
            nextBundle,
            { principal, now }
          );
          if (violations.length > 0) {
            return {
              ok: false,
              code: "INVARIANT_VIOLATION",
              message: `Validation failed on '${eff.inputModel}'`,
              violations,
              currentState
            };
          }
        }
      }

      // Symmetric UI Decision Branching (decide.table / $useDecision / expr)
      let uiDecisionTrace: DecisionExecutionTrace | undefined;
      let chosenUiTarget = transition.targetState;
      if (transition.decide) {
        const uiDec = this.evaluateUiDecide(transition.decide, nextBundle, currentState, { principal, now });
        if (!uiDec.ok) {
          return uiDec.error;
        }
        chosenUiTarget = uiDec.targetState;
        uiDecisionTrace = uiDec.decisionTrace;
      }

      this.applyUiLcaExitResets(machine, currentState, chosenUiTarget, nextBundle);
      nextBundle[machine.stateField] = chosenUiTarget;
      nextBundle = this.recomputeAllUiDerivations(nextBundle, { principal, now });

      const settledDirect = this.settleUiAlwaysTransitions(machine, nextBundle, { principal, now });
      if (!settledDirect.ok) return settledDirect.error;
      nextBundle = settledDirect.bundle;
      chosenUiTarget = String(nextBundle[machine.stateField]);
      const enteredNewState = chosenUiTarget !== currentState;

      const diff = computeFieldDiff(loaded.data, nextBundle);
      let ver = await this.caps.store.save(machineId, singletonKey, null, nextBundle, diff);

      const emitted = await this.runUiEffects(
        transition.effects,
        machineId,
        singletonKey,
        ver,
        nextBundle,
        principal.subject,
        now
      );

      // Re-load bundle in case runUiEffects updated outputTo or transitioned via onSuccessTargetState / onSuccessDecide
      const afterEffects = (await this.caps.store.load(machineId, singletonKey))!;
      const effectiveState = String(afterEffects.data[machine.stateField]);
      ver = afterEffects.version;

      // Harel Statechart LCA rule: when entering effectiveState from stateBeforeEffects,
      // only run entryEffects whose ownerState was NOT already active before entering effectiveState.
      const stateBeforeTargetEntry =
        effectiveState !== chosenUiTarget ? chosenUiTarget : currentState;

      if (enteredNewState || effectiveState !== chosenUiTarget) {
        const targetNode = machine.states[effectiveState];
        const newlyEnteredEffects = (targetNode?.entryEffects ?? []).filter((eff) => {
          if (!eff.ownerState) return true;
          return (
            stateBeforeTargetEntry !== eff.ownerState &&
            !stateBeforeTargetEntry.startsWith(`${eff.ownerState}.`)
          );
        });
        if (newlyEnteredEffects.length > 0) {
          const entryEmitted = await this.runUiEffects(
            newlyEnteredEffects,
            machineId,
            singletonKey,
            ver,
            afterEffects.data,
            principal.subject,
            now
          );
          emitted.push(...entryEmitted);
        }
      }

      const finalRecord = (await this.caps.store.load(machineId, singletonKey))!;
      return {
        ok: true,
        status: "OK",
        id: singletonKey,
        version: finalRecord.version,
        state: String(finalRecord.data[machine.stateField]),
        data: finalRecord.data,
        diff: computeFieldDiff(loaded.data, finalRecord.data),
        emittedEffects: emitted,
        ...(uiDecisionTrace ? { decisionTrace: uiDecisionTrace } : {})
      };
    });
  }

  private async runUiEffects(
    effects: readonly CompiledEffectPlan[],
    machineId: string,
    singletonKey: string,
    currentVer: number,
    bundleSnapshot: JsonObj,
    principalSubject: string,
    now: string
  ): Promise<EmittedEffectRecord[]> {
    const machine = this.skeleton.machines[machineId]!;
    const principal = this.caps.context.principal();
    const records: EmittedEffectRecord[] = [];
    let workingBundle: JsonObj = structuredClone(bundleSnapshot);
    let ver = currentVer;

    for (const eff of effects) {
      const rawInput = eff.inputModel
        ? ((workingBundle[eff.inputModel] as JsonObj | undefined) ?? {})
        : {};
      const projected = projectDelta(rawInput, eff.delta, this.caps.extensions);

      const resolvedParams: Record<string, string> = {};
      if (eff.paramBindings) {
        for (const [paramName, modelPath] of Object.entries(eff.paramBindings)) {
          const resolved = getPathValue(workingBundle, modelPath);
          if (resolved !== undefined && resolved !== null) {
            resolvedParams[paramName] = String(resolved);
          }
        }
      }

      // Automatically inject optimistic locking _version if input schema expects it and OrderView carries it
      const callPlan = this.skeleton.adapterPlans.openapiCalls?.[eff.portId];
      if (
        callPlan &&
        eff.inputModel &&
        this.skeleton.models[eff.inputModel]?.fields[callPlan.versionField] &&
        projected[callPlan.versionField] === undefined
      ) {
        for (const modelVal of Object.values(workingBundle)) {
          if (
            modelVal &&
            typeof modelVal === "object" &&
            typeof (modelVal as JsonObj)[callPlan.versionField] === "number"
          ) {
            projected[callPlan.versionField] = (modelVal as JsonObj)[callPlan.versionField];
            break;
          }
        }
      }

      const response = await this.caps.effects.emit(eff.portId, projected, {
        moduleId: this.skeleton.moduleId,
        modelId: eff.inputModel ?? machineId,
        aggregateId: resolvedParams["id"] ?? singletonKey,
        version: ver,
        principalSubject,
        timestamp: now,
        params: resolvedParams
      });

      records.push({ effectId: eff.effectId, portId: eff.portId, payload: projected });

      let bundleChanged = false;
      if (eff.outputModel && response && typeof response === "object") {
        workingBundle[eff.outputModel] = structuredClone(response);
        bundleChanged = true;
      } else if (callPlan && !eff.outputModel && response && typeof response === "object") {
        // Default output collection store under __collections[portId] for Collection surfaces
        const colls = ((workingBundle["__collections"] as JsonObj | undefined) ?? {});
        workingBundle["__collections"] = { ...colls, [eff.portId]: structuredClone(response) };
        bundleChanged = true;
      }

      if (eff.onSuccessNotify) {
        await this.caps.effects.emit(
          "system.notify",
          { level: eff.onSuccessNotify.level, key: eff.onSuccessNotify.key },
          {
            moduleId: this.skeleton.moduleId,
            modelId: machineId,
            aggregateId: singletonKey,
            version: ver,
            principalSubject,
            timestamp: now
          }
        );
      }

      if (eff.onSuccessDecide) {
        workingBundle = this.recomputeAllUiDerivations(workingBundle, { principal, now });
        const preEffectState = String(workingBundle[machine.stateField] ?? machine.initialState);
        const decRes = this.evaluateUiDecide(eff.onSuccessDecide, workingBundle, preEffectState, {
          principal,
          now
        });
        if (decRes.ok) {
          this.applyUiLcaExitResets(machine, preEffectState, decRes.targetState, workingBundle);
          workingBundle[machine.stateField] = decRes.targetState;
          bundleChanged = true;
        }
      } else if (eff.onSuccessTargetState) {
        const preEffectState = String(workingBundle[machine.stateField] ?? machine.initialState);
        this.applyUiLcaExitResets(machine, preEffectState, eff.onSuccessTargetState, workingBundle);
        workingBundle[machine.stateField] = eff.onSuccessTargetState;
        bundleChanged = true;
      }

      if (bundleChanged) {
        workingBundle = this.recomputeAllUiDerivations(workingBundle, { principal, now });
        const settledEff = this.settleUiAlwaysTransitions(machine, workingBundle, { principal, now });
        if (settledEff.ok) {
          workingBundle = settledEff.bundle;
        }
        const diff = computeFieldDiff(bundleSnapshot, workingBundle);
        ver = await this.caps.store.save(machineId, singletonKey, null, workingBundle, diff);
      }
    }

    return records;
  }

  private createInitialUiBundle(machineId: string): { id: string; data: JsonObj; version: number } {
    const machine = this.skeleton.machines[machineId]!;
    const bundle: JsonObj = {
      [machine.stateField]: machine.initialState,
      __collections: {}
    };
    for (const [modelId, modelPlan] of Object.entries(this.skeleton.models)) {
      bundle[modelId] = this.buildModelDefaults(modelPlan);
    }
    return { id: machine.singletonId!, data: bundle, version: 0 };
  }

  private evaluateUiDecide(
    decidePlan: CompiledTransitionDecidePlan,
    bundle: JsonObj,
    currentState: string,
    ctx: { readonly principal: ReturnType<CapabilityBundle["context"]["principal"]>; readonly now: string }
  ):
    | { readonly ok: true; readonly targetState: string; readonly decisionTrace: DecisionExecutionTrace }
    | { readonly ok: false; readonly error: ExecutionResult } {
    const scope: JsonObj = {
      ...bundle,
      state: currentState,
      principal: ctx.principal,
      now: ctx.now
    };
    let decisionTrace: DecisionExecutionTrace;
    if (decidePlan.decisionTableId) {
      const tablePlan = this.skeleton.decisionTables?.[decidePlan.decisionTableId];
      if (!tablePlan) {
        throw new Error(`Compiled UI decisionTable '${decidePlan.decisionTableId}' missing in skeleton`);
      }
      decisionTrace = evaluateDecisionTable(tablePlan, scope, this.caps.extensions);
    } else {
      const outcome = evalJsonLogic(decidePlan.expressionAst ?? null, scope, this.caps.extensions);
      decisionTrace = {
        tableId: "ui.decide.expr",
        hitPolicy: "FIRST",
        outcome,
        matchedRuleIds: []
      };
    }

    const outcomeKey = String(decisionTrace.outcome ?? "");
    const branch = decidePlan.branches[outcomeKey];
    if (!branch) {
      return {
        ok: false,
        error: {
          ok: false,
          code: "STATE_CONFLICT",
          message: `UI decision outcome '${outcomeKey}' did not match any declared branch`,
          currentState
        }
      };
    }
    return {
      ok: true,
      targetState: branch.targetState,
      decisionTrace
    };
  }

  private applyUiLcaExitResets(
    machine: CompiledMachinePlan,
    fromState: string,
    toState: string,
    bundleOut: JsonObj
  ): void {
    if (fromState === toState) return;
    const exits = machine.states[fromState]?.exitResetModels ?? [];
    for (const ex of exits) {
      const stillInsideOwner = toState === ex.ownerState || toState.startsWith(`${ex.ownerState}.`);
      if (!stillInsideOwner) {
        bundleOut[ex.modelId] = this.buildModelDefaults(this.skeleton.models[ex.modelId]);
      }
    }
  }

  private settleUiAlwaysTransitions(
    machine: CompiledMachinePlan,
    initialBundle: JsonObj,
    ctx: { readonly principal: ReturnType<CapabilityBundle["context"]["principal"]>; readonly now: string }
  ):
    | { readonly ok: true; readonly bundle: JsonObj }
    | { readonly ok: false; readonly error: ExecutionResult } {
    let working = initialBundle;
    let hops = 0;
    while (true) {
      const curState = String(working[machine.stateField] ?? machine.initialState);
      const candidates = machine.states[curState]?.alwaysTransitions ?? [];
      if (candidates.length === 0) break;
      const scope: JsonObj = {
        ...working,
        state: curState,
        principal: ctx.principal,
        now: ctx.now
      };
      const matched = candidates.find((a) => evalPredicate(a.guardAst, scope, this.caps.extensions));
      if (!matched) break;

      hops += 1;
      if (hops > MAX_ALWAYS_HOPS) {
        return {
          ok: false,
          error: {
            ok: false,
            code: "STATE_CONFLICT",
            message: `Exceeded maximum UI 'always' auto-transition depth (${MAX_ALWAYS_HOPS})`,
            currentState: curState
          }
        };
      }
      working = structuredClone(working);
      this.applyUiLcaExitResets(machine, curState, matched.targetState, working);
      working[machine.stateField] = matched.targetState;
      working = this.recomputeAllUiDerivations(working, ctx);
    }
    return { ok: true, bundle: working };
  }

  private recomputeAllUiDerivations(
    bundle: JsonObj,
    ctx: { readonly principal: ReturnType<CapabilityBundle["context"]["principal"]>; readonly now: string }
  ): JsonObj {
    const next: JsonObj = { ...bundle };
    const uiMachine = this.skeleton.machines["__ui__"];
    const curState = uiMachine ? String(next[uiMachine.stateField] ?? uiMachine.initialState) : "";
    for (const [modelId, modelPlan] of Object.entries(this.skeleton.models)) {
      const currentModel = (next[modelId] as JsonObj | undefined) ?? {};
      next[modelId] = applyModelDerivations(
        modelPlan,
        currentModel,
        { ...next, state: curState, principal: ctx.principal, now: ctx.now },
        this.caps.extensions
      );
    }
    return next;
  }

  private validateUiModelBeforeInvoke(
    modelId: string,
    bundle: JsonObj,
    ctx: { readonly principal: ReturnType<CapabilityBundle["context"]["principal"]>; readonly now: string }
  ): { field?: string; errorKey: string }[] {
    const modelPlan = this.skeleton.models[modelId];
    const modelData = (bundle[modelId] as JsonObj | undefined) ?? {};
    const violations = this.validateAgainstModel(modelData, modelPlan);
    const uiMachine = this.skeleton.machines["__ui__"];
    const curState = uiMachine ? String(bundle[uiMachine.stateField] ?? uiMachine.initialState) : "";
    const scope: JsonObj = { ...bundle, state: curState, principal: ctx.principal, now: ctx.now };

    for (const policy of Object.values(this.skeleton.fieldPolicies)) {
      if (policy.modelId !== modelId) continue;
      const val = modelData[policy.fieldName];
      if (policy.requiredWhen && evalPredicate(policy.requiredWhen, scope, this.caps.extensions)) {
        if (val === undefined || val === null || val === "") {
          violations.push({
            field: policy.fieldName,
            errorKey: policy.errorKey ?? `${modelId}.${policy.fieldName}.required`
          });
          continue;
        }
      }
      if (policy.validWhen && !evalPredicate(policy.validWhen, scope, this.caps.extensions)) {
        violations.push({
          field: policy.fieldName,
          errorKey: policy.errorKey ?? `${modelId}.${policy.fieldName}.invalid`
        });
      }
    }
    return violations;
  }

  private buildModelDefaults(model: CompiledModelPlan | undefined, id?: string): JsonObj {
    const data: JsonObj = id ? { id } : {};
    if (!model) return data;
    for (const [fieldName, desc] of Object.entries(model.fields)) {
      if (desc.defaultValue !== undefined) {
        data[fieldName] = structuredClone(desc.defaultValue);
      }
    }
    return data;
  }

  private validateAgainstModel(
    data: JsonObj,
    model: CompiledModelPlan | undefined
  ): { field?: string; errorKey: string }[] {
    if (!model) return [];
    const violations: { field?: string; errorKey: string }[] = [];
    for (const [fieldName, field] of Object.entries(model.fields)) {
      if (field.readOnly) continue;
      const val = data[fieldName];
      if (field.required && (val === undefined || val === null || val === "")) {
        violations.push({ field: fieldName, errorKey: `schema.${fieldName}.required` });
        continue;
      }
      if (val === undefined || val === null) continue;
      if (typeof val === "string") {
        if (field.minLength !== undefined && val.length < field.minLength) {
          violations.push({ field: fieldName, errorKey: `schema.${fieldName}.minLength` });
        }
        if (field.maxLength !== undefined && val.length > field.maxLength) {
          violations.push({ field: fieldName, errorKey: `schema.${fieldName}.maxLength` });
        }
        if (field.pattern !== undefined && !new RegExp(field.pattern).test(val)) {
          violations.push({ field: fieldName, errorKey: `schema.${fieldName}.pattern` });
        }
      }
      if (field.type === "integer" && (typeof val !== "number" || !Number.isInteger(val))) {
        violations.push({ field: fieldName, errorKey: `schema.${fieldName}.integer` });
      }
      if (typeof val === "number") {
        if (field.minimum !== undefined && val < field.minimum) {
          violations.push({ field: fieldName, errorKey: `schema.${fieldName}.minimum` });
        }
        if (field.maximum !== undefined && val > field.maximum) {
          violations.push({ field: fieldName, errorKey: `schema.${fieldName}.maximum` });
        }
      }
      if (field.enumValues && !field.enumValues.includes(val as string | number)) {
        violations.push({ field: fieldName, errorKey: `schema.${fieldName}.enum` });
      }
    }
    return violations;
  }

  private async emitEffects(
    effects: readonly CompiledEffectPlan[],
    modelId: string,
    id: string,
    version: number,
    nextData: JsonObj,
    diff: JsonObj,
    principalSubject: string,
    now: string
  ): Promise<EmittedEffectRecord[]> {
    const emitted: EmittedEffectRecord[] = [];
    for (const eff of effects) {
      const rawSource =
        eff.payloadFrom !== undefined
          ? ((getPathValue(nextData, eff.payloadFrom) as JsonObj | undefined) ?? {})
          : nextData;
      const entitySlice = projectDelta(rawSource, eff.delta, this.caps.extensions);
      const diffSlice = eff.includeDiff ? projectDelta(diff, eff.delta, this.caps.extensions) : undefined;
      const payload: JsonObj = eff.includeDiff
        ? { entity: entitySlice, diff: diffSlice }
        : entitySlice;

      if (eff.outputModel && !eff.includeDiff) {
        const msgViolations = this.validateAgainstModel(
          payload,
          this.skeleton.models[eff.outputModel]
        );
        if (msgViolations.length > 0) {
          throw new Error(
            `Outbound OpenAPI message '${eff.effectId}' violated contract schema '${eff.outputModel}': ${msgViolations
              .map((v) => v.errorKey)
              .join(", ")}`
          );
        }
      }

      await this.caps.effects.emit(eff.portId, payload, {
        moduleId: this.skeleton.moduleId,
        modelId,
        aggregateId: id,
        version,
        principalSubject,
        timestamp: now
      });
      emitted.push({ effectId: eff.effectId, portId: eff.portId, payload });
    }
    return emitted;
  }

  private decorateAndProjectResponse(
    modelId: string,
    machineId: string,
    entityData: JsonObj,
    version: number,
    responseDelta: CompiledBindingPlan["responseDelta"],
    affordanceField: string | undefined,
    versionField: string | undefined,
    ctx: {
      readonly principal: ReturnType<CapabilityBundle["context"]["principal"]>;
      readonly now: string;
    }
  ): JsonObj {
    const machine = this.skeleton.machines[machineId];
    const projectedRaw = projectDelta(entityData, responseDelta, this.caps.extensions);
    const projected = this.applyReadPolicies(modelId, entityData, projectedRaw, ctx);
    if (machine) {
      const currentState = String(entityData[machine.stateField] ?? "");
      if (affordanceField) {
        projected[affordanceField] = computeAllowedActions(
          machine,
          currentState,
          entityData,
          ctx,
          this.caps.extensions
        );
      }
    } else if (affordanceField) {
      projected[affordanceField] = [];
    }
    if (versionField) {
      projected[versionField] = version;
    }
    return projected;
  }

  private applyReadPolicies(
    modelId: string,
    fullEntityData: JsonObj,
    projected: JsonObj,
    ctx: {
      readonly principal: ReturnType<CapabilityBundle["context"]["principal"]>;
      readonly now: string;
    }
  ): JsonObj {
    const policies = this.skeleton.readPolicies;
    if (!policies || Object.keys(policies).length === 0) return projected;

    const out: JsonObj = { ...projected };
    const machine = this.skeleton.machines[modelId];
    const curState = machine ? String(fullEntityData[machine.stateField] ?? "") : "";
    const scope: JsonObj = {
      entity: fullEntityData,
      [modelId]: fullEntityData,
      state: curState,
      principal: ctx.principal,
      now: ctx.now
    };

    for (const policy of Object.values(policies)) {
      if (policy.modelId !== modelId) continue;
      if (!Object.hasOwn(out, policy.fieldName)) continue;
      const allowed = evalPredicate(policy.visibleWhen, scope, this.caps.extensions);
      if (!allowed) {
        if (policy.maskExpr !== undefined) {
          out[policy.fieldName] = evalJsonLogic(policy.maskExpr, scope, this.caps.extensions);
        } else if (policy.hasMask) {
          out[policy.fieldName] = structuredClone(policy.maskValue);
        } else {
          delete out[policy.fieldName];
        }
      }
    }
    return out;
  }
}

type CompiledBindingPlan = ApplicationSkeleton["bindings"][string];
