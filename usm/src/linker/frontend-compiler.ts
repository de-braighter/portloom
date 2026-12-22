import type {
  ApplicationSkeleton,
  CompiledAlwaysTransitionPlan,
  CompiledBindingPlan,
  CompiledDecisionBranchPlan,
  CompiledEffectPlan,
  CompiledFieldDescriptor,
  CompiledFieldPolicyPlan,
  CompiledKpiPlan,
  CompiledMachinePlan,
  CompiledModelPlan,
  CompiledShellBannerPlan,
  CompiledShellNavItemPlan,
  CompiledShellPlan,
  CompiledStateNodePlan,
  CompiledSurfaceNode,
  CompiledSurfaceTree,
  CompiledTabPlan,
  CompiledThemePlan,
  CompiledTransitionDecidePlan,
  CompiledTransitionPlan,
  CompiledTriggerPlan,
  CompiledUrlRoutePlan,
  HttpCallPlan,
  JsonLogicAst,
  JsonObj
} from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";
import { isFormulaString } from "./expr-dsl.js";
import {
  compileModuleDecisionTables,
  inlineAndTypecheckRule,
  resolveAndBindDecisionTableRef,
  sortDerivationsTopologically,
  verifyStateLiteralsInAst,
  type ScopeModelsMap
} from "./rule-inliner.js";
import type { ValidatedRuleLibrary } from "./rule-library.js";
import {
  buildFieldFromSchemaNode,
  compilePortDeltaPlan,
  foldModelFields,
  resolveContractOperation,
  resolveSchemaRefFields,
  toHttpCallPlan,
  type ParsedOpenApiContract
} from "./schema-folder.js";
import { validateFrontendModuleStructure } from "./structural-validator.js";

const UI_MACHINE_ID = "__ui__";
const UI_SINGLETON_ID = "__singleton__";

export function compileFrontendModule(
  raw: JsonObj,
  contracts: Readonly<Record<string, ParsedOpenApiContract>>,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  sourceHash: string
): ApplicationSkeleton {
  const moduleId = String(raw["module"] ?? "");
  if (raw["usmVersion"] !== "1.0" || raw["kind"] !== "FrontendModule" || !moduleId) {
    throw new SkeletonCompileError("INVALID_MODULE_HEADER", "Invalid FrontendModule header");
  }
  validateFrontendModuleStructure(raw);

  const requiredExtensions = new Set<string>();
  const requiredEffectPorts = new Set<string>();
  const openapiCalls: Record<string, HttpCallPlan> = {};

  // Pass 2: Fold all Frontend UIModels
  const rawModels = (raw["models"] as JsonObj | undefined) ?? {};
  const modelFieldsMap: Record<string, Record<string, CompiledFieldDescriptor>> = {};
  const ephemeralFlags: Record<string, boolean> = {};

  for (const [modelName, modelRawVal] of Object.entries(rawModels)) {
    const mRaw = modelRawVal as JsonObj;
    ephemeralFlags[modelName] = Boolean(mRaw["ephemeral"]);
    let baseFields: Readonly<Record<string, CompiledFieldDescriptor>> = {};

    if (typeof mRaw["$fromSchema"] === "string") {
      baseFields = resolveSchemaRefFields(mRaw["$fromSchema"], contracts, `models.${modelName}`);
    } else if (typeof mRaw["$fromOperation"] === "string") {
      const { operation } = resolveContractOperation(
        contracts,
        mRaw["$fromOperation"],
        `models.${modelName}`
      );
      baseFields = operation.requestSchema ?? {};
    } else if (mRaw["properties"] && typeof mRaw["properties"] === "object") {
      const props: Record<string, CompiledFieldDescriptor> = {};
      for (const [pName, pSpecRaw] of Object.entries(mRaw["properties"] as JsonObj)) {
        const pSpec = pSpecRaw as JsonObj;
        if (typeof pSpec["$fromOperationParams"] === "string") {
          const { operation } = resolveContractOperation(
            contracts,
            pSpec["$fromOperationParams"],
            `models.${modelName}.properties.${pName}`
          );
          props[pName] = {
            name: pName,
            type: "object",
            required: false,
            readOnly: false,
            writeOnly: false,
            properties: { ...operation.queryParams, ...operation.pathParams }
          };
        } else {
          props[pName] = buildFieldFromSchemaNode({}, pName, pSpec, false);
        }
      }
      baseFields = props;
    }

    modelFieldsMap[modelName] = foldModelFields(
      `models.${modelName}`,
      baseFields,
      mRaw["delta"] as JsonObj | undefined,
      contracts
    );

    const registerSemanticSearchPorts = (
      fieldMap: Readonly<Record<string, CompiledFieldDescriptor>>
    ): void => {
      for (const desc of Object.values(fieldMap)) {
        for (const portRef of [
          desc.semantics?.searchPort,
          desc.semantics?.uploadPort,
          desc.semantics?.downloadPort
        ]) {
          if (portRef) {
            const { contract, operation } = resolveContractOperation(
              contracts,
              portRef,
              `models.${modelName}.semantics`
            );
            openapiCalls[portRef] = toHttpCallPlan(contract, operation);
            requiredEffectPorts.add(portRef);
          }
        }
        if (desc.properties) registerSemanticSearchPorts(desc.properties);
        if (desc.items?.properties) registerSemanticSearchPorts(desc.items.properties);
      }
    };
    registerSemanticSearchPorts(modelFieldsMap[modelName]!);
  }

  const scopeModels: ScopeModelsMap = modelFieldsMap;

  // Pass 3: Inline & Typecheck Rules (decisionTables, guards, fieldPolicies, derivations)
  const rawRules = (raw["rules"] as JsonObj | undefined) ?? {};
  const compiledDecisionTables = compileModuleDecisionTables(
    rawRules["decisionTables"] as JsonObj | undefined,
    libraries,
    scopeModels,
    requiredExtensions,
    "rules.decisionTables"
  );
  const rawGuards = (rawRules["guards"] as JsonObj | undefined) ?? {};
  const rawPolicies = (rawRules["fieldPolicies"] as JsonObj | undefined) ?? {};
  const rawDerivations = (rawRules["derivations"] as JsonObj | undefined) ?? {};

  const compiledGuards: Record<string, JsonLogicAst> = {};
  for (const [gName, gExpr] of Object.entries(rawGuards)) {
    compiledGuards[gName] = inlineAndTypecheckRule(
      gExpr,
      libraries,
      scopeModels,
      requiredExtensions,
      `rules.guards.${gName}`,
      compiledDecisionTables
    ).ast;
  }

  const fieldPolicies: Record<string, CompiledFieldPolicyPlan> = {};
  for (const [policyTarget, pRawVal] of Object.entries(rawPolicies)) {
    const dotIdx = policyTarget.indexOf(".");
    if (dotIdx <= 0) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `fieldPolicy target '${policyTarget}' must have format '<Model>.<field>'`,
        `rules.fieldPolicies.${policyTarget}`
      );
    }
    const modelId = policyTarget.slice(0, dotIdx);
    const fieldName = policyTarget.slice(dotIdx + 1);
    if (!modelFieldsMap[modelId]?.[fieldName]) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `fieldPolicy target '${policyTarget}' references non-existent field`,
        `rules.fieldPolicies.${policyTarget}`
      );
    }
    const pRaw = pRawVal as JsonObj;
    let inheritedErrorKey: string | undefined;

    const visibleWhen = pRaw["visibleWhen"] !== undefined
      ? inlineAndTypecheckRule(pRaw["visibleWhen"], libraries, scopeModels, requiredExtensions, `fieldPolicies.${policyTarget}.visibleWhen`, compiledDecisionTables).ast
      : undefined;
    const editableWhen = pRaw["editableWhen"] !== undefined
      ? inlineAndTypecheckRule(pRaw["editableWhen"], libraries, scopeModels, requiredExtensions, `fieldPolicies.${policyTarget}.editableWhen`, compiledDecisionTables).ast
      : undefined;
    const requiredWhen = pRaw["requiredWhen"] !== undefined
      ? inlineAndTypecheckRule(pRaw["requiredWhen"], libraries, scopeModels, requiredExtensions, `fieldPolicies.${policyTarget}.requiredWhen`, compiledDecisionTables).ast
      : undefined;
    let validWhen: JsonLogicAst | undefined;
    if (pRaw["validWhen"] !== undefined) {
      const res = inlineAndTypecheckRule(
        pRaw["validWhen"],
        libraries,
        scopeModels,
        requiredExtensions,
        `fieldPolicies.${policyTarget}.validWhen`,
        compiledDecisionTables
      );
      validWhen = res.ast;
      inheritedErrorKey = res.defaultErrorKey;
    }

    fieldPolicies[policyTarget] = {
      modelId,
      fieldName,
      visibleWhen,
      editableWhen,
      requiredWhen,
      validWhen,
      errorKey:
        typeof pRaw["errorKey"] === "string"
          ? pRaw["errorKey"]
          : (inheritedErrorKey ?? `${modelId}.${fieldName}.invalid`)
    };
  }

  const derivationsByModel: Record<string, Record<string, JsonLogicAst>> = {};
  for (const [derivTarget, dExpr] of Object.entries(rawDerivations)) {
    const dotIdx = derivTarget.indexOf(".");
    const modelId = derivTarget.slice(0, dotIdx);
    const fieldName = derivTarget.slice(dotIdx + 1);
    if (!modelFieldsMap[modelId]?.[fieldName]) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `derivation target '${derivTarget}' references non-existent field`,
        `rules.derivations.${derivTarget}`
      );
    }
    derivationsByModel[modelId] ??= {};
    derivationsByModel[modelId]![fieldName] = inlineAndTypecheckRule(
      dExpr,
      libraries,
      scopeModels,
      requiredExtensions,
      `rules.derivations.${derivTarget}`,
      compiledDecisionTables
    ).ast;
  }

  const models: Record<string, CompiledModelPlan> = {};
  for (const [modelName, fields] of Object.entries(modelFieldsMap)) {
    const derivs = derivationsByModel[modelName] ?? {};
    const derivationOrder = sortDerivationsTopologically(
      modelName,
      derivs,
      `models.${modelName}.derivations`
    );
    models[modelName] = {
      id: modelName,
      ephemeral: ephemeralFlags[modelName] ?? false,
      fields,
      derivations: derivs,
      derivationOrder
    };
  }

  // Register lookup search ports from semantics too
  for (const modelPlan of Object.values(models)) {
    for (const f of Object.values(modelPlan.fields)) {
      if (f.semantics?.searchPort) {
        const { contract, operation } = resolveContractOperation(
          contracts,
          f.semantics.searchPort,
          `models.${modelPlan.id}.${f.name}`
        );
        openapiCalls[f.semantics.searchPort] = toHttpCallPlan(contract, operation);
      }
    }
  }

  // Pass 4: Flatten Hierarchical Statechart
  const rawSm = (raw["stateMachine"] as JsonObj | undefined) ?? {};
  const rawStatesRoot = (rawSm["states"] as JsonObj | undefined) ?? {};
  const allStateMeta = collectFlattenedStateMeta(rawStatesRoot, []);

  const resolveStateTarget = (rawTarget: string, currentChain: readonly string[], loc: string): string => {
    let parts = [...currentChain];
    let targetExpr = rawTarget;

    if (targetExpr.startsWith("^.")) {
      // Relative up-navigation: each '^.' climbs one parent level from current state
      parts.pop(); // leave current node to parent scope
      while (targetExpr.startsWith("^.")) {
        targetExpr = targetExpr.slice(2);
        if (parts.length > 0 && !allStateMeta.has([...parts, targetExpr].join("."))) {
          parts.pop();
        }
      }
      const candidate = parts.length > 0 ? `${parts.join(".")}.${targetExpr}` : targetExpr;
      const canonical = canonicalizeStateId(candidate, allStateMeta);
      if (!canonical) {
        throw new SkeletonCompileError("UNKNOWN_STATE_TARGET", `Cannot resolve relative state '${rawTarget}'`, loc);
      }
      return canonical;
    }

    // Sibling lookup first, then root lookup
    if (currentChain.length > 1) {
      const siblingCandidate = [...currentChain.slice(0, -1), targetExpr].join(".");
      const sibCanonical = canonicalizeStateId(siblingCandidate, allStateMeta);
      if (sibCanonical) return sibCanonical;
    }
    const rootCanonical = canonicalizeStateId(targetExpr, allStateMeta);
    if (!rootCanonical) {
      throw new SkeletonCompileError("UNKNOWN_STATE_TARGET", `Unknown target state '${rawTarget}'`, loc);
    }
    return rootCanonical;
  };

  const compileUiDecideBlock = (
    rawDecide: JsonObj,
    currentChain: readonly string[],
    loc: string
  ): { readonly decidePlan: CompiledTransitionDecidePlan; readonly fallbackTargetState: string } => {
    let decisionTableId: string | undefined;
    let referencedTable = undefined;
    let expressionAst: JsonLogicAst | undefined;

    if (typeof rawDecide["table"] === "string") {
      const tName = rawDecide["table"];
      const existing = compiledDecisionTables[tName];
      if (!existing) {
        throw new SkeletonCompileError(
          "UNKNOWN_RULE_REFERENCE",
          `Unknown UI decisionTable '${tName}' in decide.table`,
          `${loc}.table`
        );
      }
      decisionTableId = tName;
      referencedTable = existing;
    } else if (typeof rawDecide["$useDecision"] === "string") {
      const syntheticId = `${loc}::$useDecision`;
      const bound = resolveAndBindDecisionTableRef(
        rawDecide["$useDecision"],
        (rawDecide["with"] as JsonObj | undefined) ?? {},
        libraries,
        compiledDecisionTables,
        scopeModels,
        requiredExtensions,
        loc
      );
      compiledDecisionTables[syntheticId] = { ...bound, id: rawDecide["$useDecision"] };
      decisionTableId = syntheticId;
      referencedTable = compiledDecisionTables[syntheticId];
    } else if (rawDecide["expr"] !== undefined) {
      expressionAst = inlineAndTypecheckRule(
        rawDecide["expr"],
        libraries,
        scopeModels,
        requiredExtensions,
        `${loc}.expr`,
        compiledDecisionTables
      ).ast;
    } else {
      throw new SkeletonCompileError(
        "INVALID_DECISION_CELL",
        `UI decide block must specify 'table', '$useDecision', or 'expr'`,
        loc
      );
    }

    const rawBranches = (rawDecide["branches"] as JsonObj | undefined) ?? {};
    const entries = Object.entries(rawBranches);
    if (entries.length === 0) {
      throw new SkeletonCompileError(
        "DECISION_BRANCH_MISMATCH",
        `UI decide block at '${loc}' must declare at least one branch`,
        `${loc}.branches`
      );
    }

    const branches: Record<string, CompiledDecisionBranchPlan> = {};
    let firstBranchTarget = currentChain.join(".");

    for (const [outcomeKey, brVal] of entries) {
      const brRaw = brVal as JsonObj;
      const resolvedTarget = resolveStateTarget(
        String(brRaw["target"] ?? ""),
        currentChain,
        `${loc}.branches.${outcomeKey}`
      );
      if (Object.keys(branches).length === 0) {
        firstBranchTarget = resolvedTarget;
      }
      branches[outcomeKey] = {
        outcomeKey,
        targetState: resolvedTarget,
        computed: {},
        computedOrder: [],
        effects: []
      };
    }

    if (referencedTable?.staticLiteralOutcomes) {
      for (const possible of referencedTable.staticLiteralOutcomes) {
        if (!Object.hasOwn(branches, possible)) {
          throw new SkeletonCompileError(
            "DECISION_BRANCH_MISMATCH",
            `UI DecisionTable '${referencedTable.id}' can return '${possible}', which has no matching branch in '${loc}.branches'`,
            `${loc}.branches`
          );
        }
      }
    }

    return {
      decidePlan: {
        decisionTableId,
        expressionAst,
        branches
      },
      fallbackTargetState: firstBranchTarget
    };
  };

  const compileUiInvokeEffect = (
    effRaw: JsonObj,
    currentChain: readonly string[],
    loc: string
  ): CompiledEffectPlan => {
    const portRef = String(effRaw["invoke"] ?? "");
    const { contract, operation } = resolveContractOperation(contracts, portRef, loc);
    openapiCalls[portRef] = toHttpCallPlan(contract, operation);
    requiredEffectPorts.add(portRef);

    const inputModelId = typeof effRaw["inputFrom"] === "string" ? effRaw["inputFrom"] : undefined;
    const outputModelId = typeof effRaw["outputTo"] === "string" ? effRaw["outputTo"] : undefined;

    // Out-Port Tightness Proof!
    const expectedWhitelist = operation.requestSchema
      ? Object.keys(operation.requestSchema)
      : Object.keys({ ...operation.queryParams, ...operation.pathParams });

    let inputRootFields: Readonly<Record<string, CompiledFieldDescriptor>> = {};
    if (inputModelId) {
      const rootModelName = inputModelId.split(".")[0]!;
      const rootModel = models[rootModelName];
      if (!rootModel) {
        throw new SkeletonCompileError("UNKNOWN_VAR_PATH", `Unknown inputFrom model '${inputModelId}'`, loc);
      }
      if (inputModelId.includes(".")) {
        const subField = inputModelId.split(".")[1]!;
        inputRootFields = rootModel.fields[subField]?.properties ?? {};
      } else {
        inputRootFields = rootModel.fields;
      }
    }

    const rawPortDelta = effRaw["portDelta"] as JsonObj | undefined;
    if (operation.requestSchema && inputModelId && !inputModelId.includes(".")) {
      verifyFrontendOutPortTightness(
        operation.operationId,
        operation.requestSchema,
        inputRootFields,
        rawPortDelta,
        contract.versionField,
        loc
      );
    }

    const delta = compilePortDeltaPlan(expectedWhitelist, rawPortDelta, requiredExtensions);

    const paramBindings: Record<string, string> = {};
    if (effRaw["params"] && typeof effRaw["params"] === "object") {
      for (const [pKey, pPath] of Object.entries(effRaw["params"] as JsonObj)) {
        const pathStr = String(pPath);
        // Verify referenced context path exists
        const rootName = pathStr.split(".")[0]!;
        const leafName = pathStr.split(".")[1];
        if (!models[rootName] || (leafName && !models[rootName]!.fields[leafName])) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `Param binding '${pKey}: ${pathStr}' references unknown model field`,
            loc
          );
        }
        paramBindings[pKey] = pathStr;
      }
    }

    const onSuccess = effRaw["onSuccess"] as JsonObj | undefined;
    const onSuccessDecide =
      onSuccess?.["decide"] && typeof onSuccess["decide"] === "object"
        ? compileUiDecideBlock(onSuccess["decide"] as JsonObj, currentChain, `${loc}.onSuccess.decide`)
        : undefined;
    const onSuccessTargetState =
      typeof onSuccess?.["target"] === "string"
        ? resolveStateTarget(onSuccess["target"], currentChain, `${loc}.onSuccess.target`)
        : undefined;
    const notifyRaw = onSuccess?.["notify"] as JsonObj | undefined;
    const onSuccessNotify = notifyRaw
      ? {
          level: (notifyRaw["level"] as "info" | "success" | "warning" | "error") ?? "info",
          key: String(notifyRaw["key"] ?? "")
        }
      : undefined;
    if (onSuccessNotify) {
      requiredEffectPorts.add("system.notify");
    }

    return {
      effectId: `${loc}::${portRef}`,
      portId: portRef,
      kind: "http",
      includeDiff: false,
      inputModel: inputModelId,
      outputModel: outputModelId,
      paramBindings,
      delta,
      onSuccessTargetState,
      onSuccessDecide: onSuccessDecide?.decidePlan,
      onSuccessNotify
    };
  };

  const compiledStates: Record<string, CompiledStateNodePlan> = {};
  const allIntents = new Set<string>();

  for (const [stateId, meta] of allStateMeta.entries()) {
    const entryEffects: CompiledEffectPlan[] = [];
    const exitResetModels: { readonly modelId: string; readonly ownerState: string }[] = [];
    const alwaysTransitions: CompiledAlwaysTransitionPlan[] = [];

    for (const anc of meta.chainNodes) {
      const entries = (anc.raw["entry"] as readonly JsonObj[] | undefined) ?? [];
      const ownerState = anc.chain.join(".");
      for (let i = 0; i < entries.length; i++) {
        entryEffects.push({
          ...compileUiInvokeEffect(entries[i]!, anc.chain, `stateMachine.${stateId}.entry[${i}]`),
          ownerState
        });
      }

      const rawExit = anc.raw["exit"] as JsonObj | undefined;
      const exitResets = (rawExit?.["resetModels"] as readonly string[] | undefined) ?? [];
      for (const mName of exitResets) {
        if (!models[mName]) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `exit.resetModels in '${ownerState}' references unknown UIModel '${mName}'`,
            `stateMachine.${ownerState}.exit.resetModels`
          );
        }
        exitResetModels.push({ modelId: mName, ownerState });
      }

      const rawAlways = (anc.raw["always"] as readonly JsonObj[] | undefined) ?? [];
      for (let i = 0; i < rawAlways.length; i++) {
        const alwRaw = rawAlways[i]!;
        const alwLoc = `stateMachine.${ownerState}.always[${i}]`;
        const alwTarget = resolveStateTarget(String(alwRaw["target"] ?? ""), anc.chain, alwLoc);
        if (alwTarget === stateId) {
          throw new SkeletonCompileError(
            "INVALID_DECISION_CELL",
            `UI always transition in '${stateId}' cannot self-loop to '${stateId}'`,
            alwLoc
          );
        }
        let alwGuardAst: JsonLogicAst;
        if (typeof alwRaw["guard"] === "string") {
          if (isFormulaString(alwRaw["guard"])) {
            alwGuardAst = inlineAndTypecheckRule(
              alwRaw["guard"],
              libraries,
              scopeModels,
              requiredExtensions,
              `${alwLoc}.guard`,
              compiledDecisionTables
            ).ast;
          } else {
            const gName = alwRaw["guard"];
            if (!Object.hasOwn(compiledGuards, gName)) {
              throw new SkeletonCompileError("UNKNOWN_RULE_REFERENCE", `Unknown UI guard '${gName}'`, alwLoc);
            }
            alwGuardAst = compiledGuards[gName]!;
          }
        } else if (alwRaw["when"] !== undefined) {
          alwGuardAst = inlineAndTypecheckRule(
            alwRaw["when"],
            libraries,
            scopeModels,
            requiredExtensions,
            `${alwLoc}.when`,
            compiledDecisionTables
          ).ast;
        } else {
          throw new SkeletonCompileError(
            "INVALID_DECISION_CELL",
            `UI always transition in '${ownerState}' requires 'guard' or 'when'`,
            alwLoc
          );
        }
        alwaysTransitions.push({
          guardAst: alwGuardAst,
          targetState: alwTarget,
          computed: {},
          computedOrder: [],
          effects: []
        });
      }
    }

    const transitions: Record<string, CompiledTransitionPlan> = {};
    // Inherit parent 'on' transitions first, override with deeper child 'on' transitions
    for (const anc of meta.chainNodes) {
      const rawOn = (anc.raw["on"] as JsonObj | undefined) ?? {};
      for (const [intent, tRawVal] of Object.entries(rawOn)) {
        allIntents.add(intent);
        const tRaw = tRawVal as JsonObj;
        const loc = `stateMachine.${anc.chain.join(".")}.on.${intent}`;

        const compiledDecide =
          tRaw["decide"] && typeof tRaw["decide"] === "object"
            ? compileUiDecideBlock(tRaw["decide"] as JsonObj, anc.chain, `${loc}.decide`)
            : undefined;

        const targetState = compiledDecide
          ? compiledDecide.fallbackTargetState
          : typeof tRaw["target"] === "string"
            ? resolveStateTarget(tRaw["target"], anc.chain, loc)
            : stateId;

        let guardAst: JsonLogicAst | undefined;
        if (typeof tRaw["guard"] === "string") {
          if (isFormulaString(tRaw["guard"])) {
            guardAst = inlineAndTypecheckRule(
              tRaw["guard"],
              libraries,
              scopeModels,
              requiredExtensions,
              `${loc}.guard`,
              compiledDecisionTables
            ).ast;
          } else {
            const gName = tRaw["guard"];
            if (!Object.hasOwn(compiledGuards, gName)) {
              throw new SkeletonCompileError("UNKNOWN_RULE_REFERENCE", `Unknown UI guard '${gName}'`, loc);
            }
            guardAst = compiledGuards[gName];
          }
        } else if (tRaw["guard"] && typeof tRaw["guard"] === "object") {
          guardAst = inlineAndTypecheckRule(
            tRaw["guard"],
            libraries,
            scopeModels,
            requiredExtensions,
            `${loc}.guard`,
            compiledDecisionTables
          ).ast;
        }

        let affordanceCheck: CompiledTransitionPlan["affordanceCheck"];
        if (tRaw["affordance"] && typeof tRaw["affordance"] === "object") {
          const aff = tRaw["affordance"] as JsonObj;
          const affModelName = String(aff["model"] ?? "");
          const affOpRef = String(aff["operation"] ?? "");
          const { contract, operation } = resolveContractOperation(
            contracts,
            affOpRef,
            `${loc}.affordance`
          );
          const affModel = models[affModelName];
          if (!affModel || !affModel.fields[contract.affordanceField]) {
            throw new SkeletonCompileError(
              "HATEOAS_AFFORDANCE_MISMATCH",
              `Model '${affModelName}' does not carry affordance field '${contract.affordanceField}' required by '${affOpRef}'`,
              `${loc}.affordance`
            );
          }
          affordanceCheck = {
            model: affModelName,
            operationId: operation.operationId,
            affordanceField: contract.affordanceField
          };
        }

        const resetModels: string[] = [];
        if (typeof tRaw["resetModel"] === "string") {
          if (!models[tRaw["resetModel"]]) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `resetModel references unknown model '${tRaw["resetModel"]}'`,
              loc
            );
          }
          resetModels.push(tRaw["resetModel"]);
        }

        let patchPath: string | undefined;
        if (typeof tRaw["patch"] === "string") {
          patchPath = tRaw["patch"];
          const pRoot = patchPath.split(".")[0]!;
          const pField = patchPath.split(".")[1];
          if (!models[pRoot] || (pField && !models[pRoot]!.fields[pField])) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `patch target '${patchPath}' does not exist`,
              loc
            );
          }
        }

        const effects: CompiledEffectPlan[] = [];
        if (typeof tRaw["invoke"] === "string") {
          effects.push(compileUiInvokeEffect(tRaw, anc.chain, loc));
        } else if (
          tRaw["onSuccess"] &&
          typeof tRaw["onSuccess"] === "object" &&
          (tRaw["onSuccess"] as JsonObj)["notify"] &&
          typeof (tRaw["onSuccess"] as JsonObj)["notify"] === "object"
        ) {
          const nObj = (tRaw["onSuccess"] as JsonObj)["notify"] as JsonObj;
          effects.push({
            effectId: `notify::${intent}`,
            portId: "ui.notify",
            kind: "notify",
            includeDiff: false,
            delta: compilePortDeltaPlan([], undefined, requiredExtensions),
            onSuccessNotify: {
              level: (String(nObj["level"] ?? "info") as "info" | "success" | "warning" | "error"),
              key: String(nObj["key"] ?? "")
            }
          });
        }

        const emptyDelta = compilePortDeltaPlan([], undefined, requiredExtensions);
        const computed: Record<string, JsonLogicAst> = {};
        const computedOrder: string[] = [];
        if (tRaw["computed"] && typeof tRaw["computed"] === "object") {
          for (const [compTarget, compExpr] of Object.entries(tRaw["computed"] as JsonObj)) {
            if (!compTarget.includes(".")) {
              throw new SkeletonCompileError(
                "UNKNOWN_VAR_PATH",
                `UI transition computed target '${compTarget}' must have format '<Model>.<field>'`,
                `${loc}.computed.${compTarget}`
              );
            }
            verifyDottedModelPath(compTarget, models, `${loc}.computed.${compTarget}`);
            computed[compTarget] = inlineAndTypecheckRule(
              compExpr,
              libraries,
              scopeModels,
              requiredExtensions,
              `${loc}.computed.${compTarget}`,
              compiledDecisionTables
            ).ast;
            computedOrder.push(compTarget);
          }
        }
        transitions[intent] = {
          intent,
          sourceState: stateId,
          targetState,
          decide: compiledDecide?.decidePlan,
          affordanceCheck,
          guardAst,
          invariants: [],
          patchPath,
          resetModels,
          commandDelta: emptyDelta,
          patchDelta: emptyDelta,
          computed,
          computedOrder,
          effects
        };
      }
    }

    compiledStates[stateId] = {
      id: stateId,
      final: false,
      entryEffects,
      exitResetModels: exitResetModels.length > 0 ? exitResetModels : undefined,
      alwaysTransitions: alwaysTransitions.length > 0 ? alwaysTransitions : undefined,
      transitions
    };
  }

  // Verify any { var: "state" } literal comparisons across UI guards, fieldPolicies & derivations!
  const knownUiStates = new Set(Object.keys(compiledStates));
  for (const [gName, gAst] of Object.entries(compiledGuards)) {
    verifyStateLiteralsInAst(gAst, knownUiStates, `rules.guards.${gName}`);
  }
  for (const [pKey, pol] of Object.entries(fieldPolicies)) {
    if (pol.visibleWhen) verifyStateLiteralsInAst(pol.visibleWhen, knownUiStates, `fieldPolicies.${pKey}.visibleWhen`);
    if (pol.editableWhen) verifyStateLiteralsInAst(pol.editableWhen, knownUiStates, `fieldPolicies.${pKey}.editableWhen`);
    if (pol.requiredWhen) verifyStateLiteralsInAst(pol.requiredWhen, knownUiStates, `fieldPolicies.${pKey}.requiredWhen`);
    if (pol.validWhen) verifyStateLiteralsInAst(pol.validWhen, knownUiStates, `fieldPolicies.${pKey}.validWhen`);
  }
  for (const mPlan of Object.values(models)) {
    for (const [dKey, dAst] of Object.entries(mPlan.derivations)) {
      verifyStateLiteralsInAst(dAst, knownUiStates, `rules.derivations.${mPlan.id}.${dKey}`);
    }
  }
  for (const [stKey, stPlan] of Object.entries(compiledStates)) {
    for (const [trKey, trPlan] of Object.entries(stPlan.transitions)) {
      for (const [cTarget, cAst] of Object.entries(trPlan.computed)) {
        verifyStateLiteralsInAst(cAst, knownUiStates, `stateMachine.${stKey}.on.${trKey}.computed.${cTarget}`);
      }
    }
  }

  const rawInitial = String(rawSm["initial"] ?? "");
  const initialState = canonicalizeStateId(rawInitial, allStateMeta);
  if (!initialState) {
    throw new SkeletonCompileError(
      "UNKNOWN_STATE_TARGET",
      `Initial UI state '${rawInitial}' is not defined`,
      "stateMachine.initial"
    );
  }

  // Routes
  const rawRoutes = (raw["routes"] as readonly JsonObj[] | undefined) ?? [];
  const urlRoutes: CompiledUrlRoutePlan[] = rawRoutes.map((r, idx) => {
    const rawRouteState = String(r["state"] ?? "");
    const resolvedState = canonicalizeStateId(rawRouteState, allStateMeta);
    if (!resolvedState) {
      throw new SkeletonCompileError(
        "UNKNOWN_STATE_TARGET",
        `Route '${String(r["path"])}' targets unknown state '${rawRouteState}'`,
        `routes[${idx}]`
      );
    }
    const paramBindings: Record<string, string> = {};
    for (const [k, v] of Object.entries((r["paramBindings"] as JsonObj | undefined) ?? {})) {
      verifyDottedModelPath(String(v), models, `routes[${idx}].paramBindings.${k}`);
      paramBindings[k] = String(v);
    }
    const queryBindings: Record<string, string> = {};
    for (const [k, v] of Object.entries((r["queryBindings"] as JsonObj | undefined) ?? {})) {
      verifyDottedModelPath(String(v), models, `routes[${idx}].queryBindings.${k}`);
      queryBindings[k] = String(v);
    }
    return {
      pathTemplate: String(r["path"]),
      state: resolvedState,
      paramBindings,
      queryBindings
    };
  });

  // Surfaces + Static Proofs (Reachability, Trigger coverage, Dialog exit)
  const surfaces = compileSurfaceTree(
    (raw["surfaces"] as JsonObj | undefined) ?? {},
    raw["theme"] as JsonObj | undefined,
    raw["shell"] as JsonObj | undefined,
    models,
    contracts,
    libraries,
    scopeModels,
    compiledDecisionTables,
    openapiCalls,
    requiredExtensions
  );

  verifyFrontendReachability(initialState, urlRoutes, compiledStates);
  verifySurfaceTriggersAndOverlays(surfaces, compiledStates, allStateMeta);

  // Build DispatchPort bindings for every UI intent + system intents (__NAVIGATE__, __PATCH_MODEL__)
  const emptyDelta = compilePortDeltaPlan([], undefined, requiredExtensions);
  const bindings: Record<string, CompiledBindingPlan> = {};
  for (const intent of [...allIntents, "__NAVIGATE__", "__PATCH_MODEL__"]) {
    bindings[intent] = {
      bindingId: intent,
      machineId: UI_MACHINE_ID,
      modelId: UI_MACHINE_ID,
      kind: "transition",
      transitionIntent: intent,
      requestDelta: emptyDelta,
      responseDelta: emptyDelta
    };
  }

  const uiMachine: CompiledMachinePlan = {
    id: UI_MACHINE_ID,
    singletonId: UI_SINGLETON_ID,
    stateField: "__state",
    initialState,
    idStrategy: "assigned",
    states: compiledStates
  };

  return {
    skeletonVersion: "1.0",
    kind: "FrontendModule",
    moduleId,
    sourceHash,
    requiredCapabilities: {
      stores: [UI_MACHINE_ID],
      effectPorts: [...requiredEffectPorts],
      extensions: [...requiredExtensions]
    },
    models,
    machines: { [UI_MACHINE_ID]: uiMachine },
    bindings,
    fieldPolicies,
    decisionTables: compiledDecisionTables,
    adapterPlans: {
      openapiCalls,
      urlRoutes,
      surfaces
    }
  };
}

interface FlattenedStateMeta {
  readonly chain: readonly string[];
  readonly chainNodes: readonly { readonly chain: readonly string[]; readonly raw: JsonObj }[];
  readonly isParentAlias: boolean;
}

function collectFlattenedStateMeta(
  statesObj: JsonObj,
  prefix: readonly string[],
  ancestors: readonly { readonly chain: readonly string[]; readonly raw: JsonObj }[] = []
): Map<string, FlattenedStateMeta> {
  const result = new Map<string, FlattenedStateMeta>();
  for (const [name, rawVal] of Object.entries(statesObj)) {
    const raw = (rawVal as JsonObj | undefined) ?? {};
    const chain = [...prefix, name];
    const chainNodes = [...ancestors, { chain, raw }];
    const subStates = raw["states"] as JsonObj | undefined;
    if (subStates && Object.keys(subStates).length > 0) {
      const children = collectFlattenedStateMeta(subStates, chain, chainNodes);
      // Register parent alias using its first child's entry/transitions merged if parent itself is targeted (e.g. 'viewing')
      const firstChildKey = Object.keys(subStates)[0]!;
      const firstChildMeta = children.get([...chain, firstChildKey].join("."))!;
      result.set(chain.join("."), {
        chain,
        chainNodes: firstChildMeta.chainNodes,
        isParentAlias: true
      });
      for (const [childId, childMeta] of children) {
        result.set(childId, childMeta);
      }
    } else {
      result.set(chain.join("."), { chain, chainNodes, isParentAlias: false });
    }
  }
  return result;
}

function canonicalizeStateId(
  candidate: string,
  metaMap: ReadonlyMap<string, FlattenedStateMeta>
): string | undefined {
  if (metaMap.has(candidate)) return candidate;
  return undefined;
}

function verifyFrontendOutPortTightness(
  operationId: string,
  requestSchema: Readonly<Record<string, CompiledFieldDescriptor>>,
  inputModelFields: Readonly<Record<string, CompiledFieldDescriptor>>,
  rawPortDelta: JsonObj | undefined,
  versionField: string,
  location: string
): void {
  const excluded = new Set(
    Array.isArray(rawPortDelta?.["exclude"]) ? (rawPortDelta["exclude"] as readonly string[]) : []
  );
  const renames = (rawPortDelta?.["rename"] as JsonObj | undefined) ?? {};
  const defaults = (rawPortDelta?.["defaults"] as JsonObj | undefined) ?? {};
  const constants = (rawPortDelta?.["constants"] as JsonObj | undefined) ?? {};

  // 1. No local UI 'extend' field that does not exist in OpenAPI requestSchema may remain un-excluded!
  for (const fieldName of Object.keys(inputModelFields)) {
    if (excluded.has(fieldName)) continue;
    const mappedName = typeof renames[fieldName] === "string" ? String(renames[fieldName]) : fieldName;
    if (!Object.hasOwn(requestSchema, mappedName)) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Local UI field '${fieldName}' is not part of OpenAPI operation '${operationId}' and must be excluded in portDelta`,
        location
      );
    }
  }

  // 2. Every required OpenAPI request field must be supplied by inputModel, rename, default, constant, or _version auto-injection
  const producedTargets = new Set<string>([
    ...Object.keys(defaults),
    ...Object.keys(constants),
    versionField
  ]);
  for (const fieldName of Object.keys(inputModelFields)) {
    if (excluded.has(fieldName)) continue;
    const mappedName = typeof renames[fieldName] === "string" ? String(renames[fieldName]) : fieldName;
    producedTargets.add(mappedName);
  }
  for (const [reqField, desc] of Object.entries(requestSchema)) {
    if (desc.required && !producedTargets.has(reqField)) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Required OpenAPI field '${reqField}' of '${operationId}' is not supplied after portDelta`,
        location
      );
    }
  }
}

function verifyDottedModelPath(
  pathStr: string,
  models: Readonly<Record<string, CompiledModelPlan>>,
  location: string
): void {
  const parts = pathStr.split(".");
  const model = models[parts[0]!];
  if (!model) {
    throw new SkeletonCompileError("UNKNOWN_VAR_PATH", `Unknown model '${parts[0]}' in '${pathStr}'`, location);
  }
  let fields: Readonly<Record<string, CompiledFieldDescriptor>> | undefined = model.fields;
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    if (!fields || !Object.hasOwn(fields, seg)) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `Field '${seg}' in '${pathStr}' does not exist`,
        location
      );
    }
    fields = fields[seg]!.properties;
  }
}

const BUILTIN_DESIGN_SYSTEM_WIDGETS = new Set([
  "status-badge",
  "finding-list",
  "checklist-matrix",
  "step-path",
  "data-table",
  "settlement-table",
  "klr-matrix",
  "conversation-thread",
  "progress-bar",
  "date-ch",
  "chf",
  "percent",
  "boolean-pill"
]);

function compileTriggerList(rawList: readonly JsonObj[] | undefined): readonly CompiledTriggerPlan[] | undefined {
  return rawList?.map((t) => ({
    intent: String(t["intent"]),
    role: ((t["role"] as "primary" | "destructive" | "neutral") ?? "neutral"),
    ...(typeof t["labelKey"] === "string" ? { labelKey: t["labelKey"] } : {}),
    ...(typeof t["hideWhenDisabled"] === "boolean" ? { hideWhenDisabled: t["hideWhenDisabled"] } : {})
  }));
}

function compileSurfaceTree(
  rawSurfaces: JsonObj,
  rawTheme: JsonObj | undefined,
  rawShell: JsonObj | undefined,
  models: Readonly<Record<string, CompiledModelPlan>>,
  contracts: Readonly<Record<string, ParsedOpenApiContract>>,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scopeModels: ScopeModelsMap,
  compiledDecisionTables: Readonly<Record<string, import("../kernel/skeleton-types.js").CompiledDecisionTablePlan>>,
  openapiCallsOut: Record<string, HttpCallPlan>,
  requiredExtensionsOut: Set<string>
): CompiledSurfaceTree {
  const compileUiExpr = (expr: unknown, loc: string): JsonLogicAst | undefined => {
    if (expr === undefined) return undefined;
    return inlineAndTypecheckRule(
      expr,
      libraries,
      scopeModels,
      requiredExtensionsOut,
      loc,
      compiledDecisionTables
    ).ast;
  };

  let theme: CompiledThemePlan | undefined;
  if (rawTheme && typeof rawTheme === "object") {
    const rawTokens = rawTheme["tokens"] as JsonObj | undefined;
    const tokens: Record<string, string> = {};
    if (rawTokens && typeof rawTokens === "object") {
      for (const [k, v] of Object.entries(rawTokens)) {
        if (typeof v === "string") tokens[k] = v;
      }
    }
    theme = {
      ...(rawTheme["preset"] === "stone" || rawTheme["preset"] === "default"
        ? { preset: rawTheme["preset"] }
        : {}),
      ...(Object.keys(tokens).length > 0 ? { tokens } : {})
    };
  }

  let shell: CompiledShellPlan | undefined;
  if (rawShell && typeof rawShell === "object") {
    const rawTop = rawShell["topBanner"] as JsonObj | undefined;
    const topBanner = rawTop
      ? {
          tone: ((rawTop["tone"] as "amber" | "violet" | "sky") ?? "amber"),
          ...(typeof rawTop["strongKey"] === "string" ? { strongKey: rawTop["strongKey"] } : {}),
          textKey: String(rawTop["textKey"] ?? "")
        }
      : undefined;

    const banners: CompiledShellBannerPlan[] | undefined = (
      rawShell["banners"] as readonly JsonObj[] | undefined
    )?.map((b, idx) => ({
      id: String(b["id"] ?? `banner-${idx}`),
      tone: ((b["tone"] as CompiledShellBannerPlan["tone"]) ?? "amber-subtle"),
      ...(typeof b["collapsible"] === "boolean" ? { collapsible: b["collapsible"] } : {}),
      ...(typeof b["defaultOpen"] === "boolean" ? { defaultOpen: b["defaultOpen"] } : {}),
      ...(typeof b["summaryKey"] === "string" ? { summaryKey: b["summaryKey"] } : {}),
      ...(typeof b["strongKey"] === "string" ? { strongKey: b["strongKey"] } : {}),
      textKey: String(b["textKey"] ?? ""),
      ...(typeof b["metaKey"] === "string" ? { metaKey: b["metaKey"] } : {}),
      ...(b["metaExpr"] !== undefined
        ? { metaExpr: compileUiExpr(b["metaExpr"], `shell.banners[${idx}].metaExpr`) }
        : {}),
      ...(b["visibleWhen"] !== undefined
        ? { visibleWhen: compileUiExpr(b["visibleWhen"], `shell.banners[${idx}].visibleWhen`) }
        : {})
    }));

    const nav: CompiledShellNavItemPlan[] | undefined = (
      rawShell["nav"] as readonly JsonObj[] | undefined
    )?.map((n, idx) => ({
      id: String(n["id"] ?? `nav-${idx}`),
      intent: String(n["intent"] ?? ""),
      ...(typeof n["labelKey"] === "string" ? { labelKey: n["labelKey"] } : {}),
      ...(Array.isArray(n["activeInStates"])
        ? { activeInStates: n["activeInStates"] as readonly string[] }
        : {}),
      ...(n["visibleWhen"] !== undefined
        ? { visibleWhen: compileUiExpr(n["visibleWhen"], `shell.nav[${idx}].visibleWhen`) }
        : {}),
      ...(n["badgeExpr"] !== undefined
        ? { badgeExpr: compileUiExpr(n["badgeExpr"], `shell.nav[${idx}].badgeExpr`) }
        : {})
    }));

    shell = {
      ...(typeof rawShell["brandIcon"] === "string" ? { brandIcon: rawShell["brandIcon"] } : {}),
      titleKey: String(rawShell["titleKey"] ?? ""),
      ...(typeof rawShell["subtitleKey"] === "string" ? { subtitleKey: rawShell["subtitleKey"] } : {}),
      ...(topBanner ? { topBanner } : {}),
      ...(banners ? { banners } : {}),
      ...(nav ? { nav } : {})
    };
  }

  const compileNode = (rawNode: JsonObj, loc: string): CompiledSurfaceNode => {
    const archetype = rawNode["archetype"] as CompiledSurfaceNode["archetype"];
    const modelName = typeof rawNode["model"] === "string" ? rawNode["model"] : undefined;
    if (modelName && !models[modelName]) {
      throw new SkeletonCompileError("UNKNOWN_VAR_PATH", `Surface references unknown model '${modelName}'`, loc);
    }
    const bindPort = typeof rawNode["bindPort"] === "string" ? rawNode["bindPort"] : undefined;
    if (bindPort) {
      const { contract, operation } = resolveContractOperation(contracts, bindPort, `${loc}.bindPort`);
      openapiCallsOut[bindPort] = toHttpCallPlan(contract, operation);
    }
    const customComponent =
      typeof rawNode["customComponent"] === "string" ? rawNode["customComponent"] : undefined;
    if (customComponent && !BUILTIN_DESIGN_SYSTEM_WIDGETS.has(customComponent)) {
      requiredExtensionsOut.add(customComponent);
    }

    const rawUiDelta = rawNode["uiDelta"] as JsonObj | undefined;
    let uiDelta: CompiledSurfaceNode["uiDelta"];
    if (rawUiDelta) {
      const widgets = rawUiDelta["widgets"] as Readonly<Record<string, string>> | undefined;
      if (widgets) {
        for (const w of Object.values(widgets)) {
          if (!BUILTIN_DESIGN_SYSTEM_WIDGETS.has(w)) {
            requiredExtensionsOut.add(w);
          }
        }
      }
      if (modelName) {
        const modelFields = models[modelName]!.fields;
        for (const f of (rawUiDelta["fields"] as readonly string[] | undefined) ?? []) {
          if (!Object.hasOwn(modelFields, f)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `uiDelta.fields references unknown field '${modelName}.${f}'`,
              loc
            );
          }
        }
        for (const grp of (rawUiDelta["groups"] as readonly JsonObj[] | undefined) ?? []) {
          for (const f of (grp["fields"] as readonly string[] | undefined) ?? []) {
            if (!Object.hasOwn(modelFields, f)) {
              throw new SkeletonCompileError(
                "UNKNOWN_VAR_PATH",
                `uiDelta.groups references unknown field '${modelName}.${f}'`,
                loc
              );
            }
          }
        }
      }
      uiDelta = {
        columns: rawUiDelta["columns"] as readonly string[] | undefined,
        fields: rawUiDelta["fields"] as readonly string[] | undefined,
        hidden: rawUiDelta["hidden"] as readonly string[] | undefined,
        groups: rawUiDelta["groups"] as
          | readonly { id: string; headingKey?: string; fields: readonly string[] }[]
          | undefined,
        widgets,
        ...(rawUiDelta["layout"] === "split" || rawUiDelta["layout"] === "stack"
          ? { layout: rawUiDelta["layout"] }
          : {}),
        ...(typeof rawUiDelta["formColumns"] === "number" ? { formColumns: rawUiDelta["formColumns"] } : {}),
        ...(typeof rawUiDelta["inlineFilter"] === "boolean"
          ? { inlineFilter: rawUiDelta["inlineFilter"] }
          : {}),
        ...(typeof rawUiDelta["hideLabels"] === "boolean" ? { hideLabels: rawUiDelta["hideLabels"] } : {}),
        ...(typeof rawUiDelta["hideDisabledTriggers"] === "boolean"
          ? { hideDisabledTriggers: rawUiDelta["hideDisabledTriggers"] }
          : {}),
        ...(rawUiDelta["triggerPlacement"] === "header" || rawUiDelta["triggerPlacement"] === "footer"
          ? { triggerPlacement: rawUiDelta["triggerPlacement"] }
          : {})
      };
    }

    const triggers = compileTriggerList(rawNode["triggers"] as readonly JsonObj[] | undefined);

    let regions: Record<string, CompiledSurfaceNode> | undefined;
    if (rawNode["regions"] && typeof rawNode["regions"] === "object") {
      regions = {};
      for (const [rKey, rVal] of Object.entries(rawNode["regions"] as JsonObj)) {
        regions[rKey] = compileNode(rVal as JsonObj, `${loc}.regions.${rKey}`);
      }
    }

    const content = rawNode["content"]
      ? compileNode(rawNode["content"] as JsonObj, `${loc}.content`)
      : undefined;

    const items = (rawNode["items"] as readonly JsonObj[] | undefined)?.map((it, idx) =>
      compileNode(it, `${loc}.items[${idx}]`)
    );

    const tabs: CompiledTabPlan[] | undefined = (
      rawNode["tabs"] as readonly JsonObj[] | undefined
    )?.map((tb, idx) => ({
      id: String(tb["id"] ?? `tab-${idx}`),
      ...(typeof tb["labelKey"] === "string" ? { labelKey: tb["labelKey"] } : {}),
      ...(tb["visibleWhen"] !== undefined
        ? { visibleWhen: compileUiExpr(tb["visibleWhen"], `${loc}.tabs[${idx}].visibleWhen`) }
        : {}),
      ...(tb["dotWhen"] !== undefined
        ? { dotWhen: compileUiExpr(tb["dotWhen"], `${loc}.tabs[${idx}].dotWhen`) }
        : {}),
      ...(tb["badgeExpr"] !== undefined
        ? { badgeExpr: compileUiExpr(tb["badgeExpr"], `${loc}.tabs[${idx}].badgeExpr`) }
        : {}),
      triggers: compileTriggerList(tb["triggers"] as readonly JsonObj[] | undefined),
      content: compileNode((tb["content"] as JsonObj | undefined) ?? { archetype: "Stack" }, `${loc}.tabs[${idx}].content`)
    }));

    const kpis: CompiledKpiPlan[] | undefined = (
      rawNode["kpis"] as readonly JsonObj[] | undefined
    )?.map((kp, idx) => ({
      id: String(kp["id"] ?? `kpi-${idx}`),
      labelKey: String(kp["labelKey"] ?? ""),
      ...(typeof kp["valueFrom"] === "string" ? { valueFrom: kp["valueFrom"] } : {}),
      ...(kp["valueExpr"] !== undefined
        ? { valueExpr: compileUiExpr(kp["valueExpr"], `${loc}.kpis[${idx}].valueExpr`) }
        : {}),
      ...(typeof kp["format"] === "string"
        ? { format: kp["format"] as CompiledKpiPlan["format"] }
        : {}),
      ...(typeof kp["tone"] === "string"
        ? { tone: kp["tone"] as CompiledKpiPlan["tone"] }
        : {}),
      ...(kp["toneExpr"] !== undefined
        ? { toneExpr: compileUiExpr(kp["toneExpr"], `${loc}.kpis[${idx}].toneExpr`) }
        : {}),
      ...(typeof kp["noteKey"] === "string" ? { noteKey: kp["noteKey"] } : {}),
      ...(kp["noteExpr"] !== undefined
        ? { noteExpr: compileUiExpr(kp["noteExpr"], `${loc}.kpis[${idx}].noteExpr`) }
        : {}),
      ...(kp["barShareExpr"] !== undefined
        ? { barShareExpr: compileUiExpr(kp["barShareExpr"], `${loc}.kpis[${idx}].barShareExpr`) }
        : {}),
      ...(typeof kp["barMarker"] === "number" ? { barMarker: kp["barMarker"] } : {}),
      ...(kp["segmentsExpr"] !== undefined
        ? { segmentsExpr: compileUiExpr(kp["segmentsExpr"], `${loc}.kpis[${idx}].segmentsExpr`) }
        : {})
    }));

    const steps = (rawNode["steps"] as readonly JsonObj[] | undefined)?.map((st, idx) => ({
      state: String(st["state"]),
      content: compileNode(st["content"] as JsonObj, `${loc}.steps[${idx}].content`),
      triggers: compileTriggerList(st["triggers"] as readonly JsonObj[] | undefined)
    }));

    return {
      id: typeof rawNode["id"] === "string" ? rawNode["id"] : undefined,
      archetype,
      activeInStates: rawNode["activeInStates"] as readonly string[] | undefined,
      visibleInStates: rawNode["visibleInStates"] as readonly string[] | undefined,
      ...(rawNode["visibleWhen"] !== undefined
        ? { visibleWhen: compileUiExpr(rawNode["visibleWhen"], `${loc}.visibleWhen`) }
        : {}),
      model: modelName,
      bindPort,
      filterModel: typeof rawNode["filterModel"] === "string" ? rawNode["filterModel"] : undefined,
      filterIntent: typeof rawNode["filterIntent"] === "string" ? rawNode["filterIntent"] : undefined,
      rowIntent: typeof rawNode["rowIntent"] === "string" ? rawNode["rowIntent"] : undefined,
      ...(typeof rawNode["rowIdField"] === "string" ? { rowIdField: rawNode["rowIdField"] } : {}),
      ...(typeof rawNode["headingKey"] === "string" ? { headingKey: rawNode["headingKey"] } : {}),
      ...(typeof rawNode["headingFrom"] === "string" ? { headingFrom: rawNode["headingFrom"] } : {}),
      ...(rawNode["headingExpr"] !== undefined
        ? { headingExpr: compileUiExpr(rawNode["headingExpr"], `${loc}.headingExpr`) }
        : {}),
      ...(typeof rawNode["subtitleKey"] === "string" ? { subtitleKey: rawNode["subtitleKey"] } : {}),
      ...(rawNode["subtitleExpr"] !== undefined
        ? { subtitleExpr: compileUiExpr(rawNode["subtitleExpr"], `${loc}.subtitleExpr`) }
        : {}),
      ...(typeof rawNode["badgeField"] === "string" ? { badgeField: rawNode["badgeField"] } : {}),
      ...(typeof rawNode["descriptionKey"] === "string" ? { descriptionKey: rawNode["descriptionKey"] } : {}),
      ...(typeof rawNode["textKey"] === "string" ? { textKey: rawNode["textKey"] } : {}),
      ...(rawNode["textExpr"] !== undefined
        ? { textExpr: compileUiExpr(rawNode["textExpr"], `${loc}.textExpr`) }
        : {}),
      ...(typeof rawNode["tone"] === "string"
        ? { tone: rawNode["tone"] as CompiledSurfaceNode["tone"] }
        : {}),
      customComponent,
      uiDelta,
      triggers,
      regions,
      content,
      ...(items ? { items } : {}),
      ...(tabs ? { tabs } : {}),
      ...(kpis ? { kpis } : {}),
      steps
    };
  };

  const root = compileNode((rawSurfaces["root"] as JsonObj | undefined) ?? { archetype: "Workspace" }, "surfaces.root");
  const overlays = ((rawSurfaces["overlays"] as readonly JsonObj[] | undefined) ?? []).map((ov, i) =>
    compileNode(ov, `surfaces.overlays[${i}]`)
  );
  return {
    ...(theme ? { theme } : {}),
    ...(shell ? { shell } : {}),
    root,
    overlays
  };
}

function verifyFrontendReachability(
  initialState: string,
  routes: readonly CompiledUrlRoutePlan[],
  states: Readonly<Record<string, CompiledStateNodePlan>>
): void {
  const visited = new Set<string>([initialState, ...routes.map((r) => r.state)]);
  const queue = [...visited];

  // If a parent alias like 'viewing' is reachable, its default child 'viewing.idle' is also reachable
  const markWithDefaultSubstate = (st: string): void => {
    for (const candidate of Object.keys(states)) {
      if (candidate.startsWith(`${st}.`) && !visited.has(candidate)) {
        // First child of parent alias
        visited.add(candidate);
        queue.push(candidate);
        break;
      }
    }
  };

  for (const s of [...visited]) markWithDefaultSubstate(s);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const node = states[cur];
    if (!node) continue;
    for (const alw of node.alwaysTransitions ?? []) {
      if (!visited.has(alw.targetState)) {
        visited.add(alw.targetState);
        queue.push(alw.targetState);
        markWithDefaultSubstate(alw.targetState);
      }
    }
    for (const tr of Object.values(node.transitions)) {
      const decideTargets = tr.decide
        ? Object.values(tr.decide.branches).map((b) => b.targetState)
        : [tr.targetState];
      const effectTargets = tr.effects.flatMap((e) => [
        ...(e.onSuccessTargetState ? [e.onSuccessTargetState] : []),
        ...(e.onSuccessDecide
          ? Object.values(e.onSuccessDecide.branches).map((b) => b.targetState)
          : [])
      ]);
      for (const next of [...decideTargets, ...effectTargets]) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
          markWithDefaultSubstate(next);
        }
      }
    }
  }

  for (const stateId of Object.keys(states)) {
    const parentPrefix = stateId.includes(".") ? stateId.slice(0, stateId.lastIndexOf(".")) : undefined;
    const hasVisitedDescendant = [...visited].some((v) => v.startsWith(`${stateId}.`));
    if (!visited.has(stateId) && !hasVisitedDescendant && (!parentPrefix || !visited.has(parentPrefix))) {
      throw new SkeletonCompileError(
        "UNREACHABLE_STATE",
        `UI state '${stateId}' is unreachable from initial state '${initialState}' or any route`,
        `stateMachine.states.${stateId}`
      );
    }
  }
}

function verifySurfaceTriggersAndOverlays(
  surfaces: CompiledSurfaceTree,
  states: Readonly<Record<string, CompiledStateNodePlan>>,
  metaMap: ReadonlyMap<string, FlattenedStateMeta>
): void {
  const handledIntents = new Set<string>();
  for (const st of Object.values(states)) {
    for (const intent of Object.keys(st.transitions)) {
      handledIntents.add(intent);
    }
  }

  const checkNodeIntents = (node: CompiledSurfaceNode, loc: string): void => {
    if (node.filterIntent && !handledIntents.has(node.filterIntent)) {
      throw new SkeletonCompileError(
        "UNHANDLED_SURFACE_INTENT",
        `Collection filterIntent '${node.filterIntent}' is not handled by any state`,
        loc
      );
    }
    if (node.rowIntent && !handledIntents.has(node.rowIntent)) {
      throw new SkeletonCompileError(
        "UNHANDLED_SURFACE_INTENT",
        `Collection rowIntent '${node.rowIntent}' is not handled by any state`,
        loc
      );
    }
    for (const tr of node.triggers ?? []) {
      if (!handledIntents.has(tr.intent)) {
        throw new SkeletonCompileError(
          "UNHANDLED_SURFACE_INTENT",
          `ActionTrigger intent '${tr.intent}' is not handled by any state`,
          loc
        );
      }
    }
    for (const [k, child] of Object.entries(node.regions ?? {})) {
      checkNodeIntents(child, `${loc}.regions.${k}`);
    }
    if (node.content) checkNodeIntents(node.content, `${loc}.content`);
    for (let i = 0; i < (node.items ?? []).length; i++) {
      checkNodeIntents(node.items![i]!, `${loc}.items[${i}]`);
    }
    for (let i = 0; i < (node.tabs ?? []).length; i++) {
      const tb = node.tabs![i]!;
      for (const tr of tb.triggers ?? []) {
        if (!handledIntents.has(tr.intent)) {
          throw new SkeletonCompileError(
            "UNHANDLED_SURFACE_INTENT",
            `Tab trigger intent '${tr.intent}' is not handled by any state`,
            `${loc}.tabs(${tb.id})`
          );
        }
      }
      checkNodeIntents(tb.content, `${loc}.tabs(${tb.id})`);
    }
    for (const st of node.steps ?? []) {
      checkNodeIntents(st.content, `${loc}.steps(${st.state})`);
      for (const tr of st.triggers ?? []) {
        if (!handledIntents.has(tr.intent)) {
          throw new SkeletonCompileError(
            "UNHANDLED_SURFACE_INTENT",
            `Step trigger intent '${tr.intent}' is not handled by any state`,
            loc
          );
        }
      }
    }
  };

  for (const nav of surfaces.shell?.nav ?? []) {
    if (!handledIntents.has(nav.intent)) {
      throw new SkeletonCompileError(
        "UNHANDLED_SURFACE_INTENT",
        `Shell nav intent '${nav.intent}' is not handled by any state`,
        `shell.nav(${nav.id})`
      );
    }
  }

  checkNodeIntents(surfaces.root, "surfaces.root");

  for (const overlay of surfaces.overlays) {
    const loc = `surfaces.overlays(${overlay.id ?? overlay.archetype})`;
    checkNodeIntents(overlay, loc);

    if (overlay.archetype === "Dialog" || overlay.archetype === "Sheet") {
      const prefixes = overlay.activeInStates ?? [];
      const matchingStates = Object.keys(states).filter(
        (s) =>
          !metaMap.get(s)?.isParentAlias &&
          prefixes.some((p) => s === p || s.startsWith(`${p}.`))
      );
      const isInsideOverlay = (s: string): boolean =>
        prefixes.some((p) => s === p || s.startsWith(`${p}.`));

      let hasExit = false;
      for (const stId of matchingStates) {
        const stNode = states[stId]!;
        for (const alw of stNode.alwaysTransitions ?? []) {
          if (!isInsideOverlay(alw.targetState)) hasExit = true;
        }
        for (const tr of Object.values(stNode.transitions)) {
          const decideTargets = tr.decide
            ? Object.values(tr.decide.branches).map((b) => b.targetState)
            : [tr.targetState];
          if (decideTargets.some((t) => !isInsideOverlay(t))) hasExit = true;
          for (const eff of tr.effects) {
            if (eff.onSuccessTargetState && !isInsideOverlay(eff.onSuccessTargetState)) {
              hasExit = true;
            }
            if (eff.onSuccessDecide) {
              for (const br of Object.values(eff.onSuccessDecide.branches)) {
                if (!isInsideOverlay(br.targetState)) hasExit = true;
              }
            }
          }
        }
      }
      if (matchingStates.length > 0 && !hasExit) {
        throw new SkeletonCompileError(
          "TRAPPED_OVERLAY_DIALOG",
          `Overlay '${overlay.id ?? overlay.archetype}' active in [${prefixes.join(", ")}] has no exit transition leaving the overlay`,
          loc
        );
      }
    }
  }
}
