import type {
  ApplicationSkeleton,
  CompiledAlwaysTransitionPlan,
  CompiledBindingPlan,
  CompiledContextLoadPlan,
  CompiledDecisionBranchPlan,
  CompiledDecisionTablePlan,
  CompiledEffectPlan,
  CompiledEventTriggerPlan,
  CompiledExternalCallPlan,
  CompiledFieldDescriptor,
  CompiledHttpRoutePlan,
  CompiledInvariant,
  CompiledKafkaInboundPlan,
  CompiledKafkaOutboundPlan,
  CompiledMachinePlan,
  CompiledModelPlan,
  CompiledReadPolicyPlan,
  CompiledStateNodePlan,
  CompiledTimerPlan,
  CompiledTransitionDecidePlan,
  CompiledTransitionPlan,
  HttpCallPlan,
  JsonLogicAst,
  JsonObj,
  StorageColumnPlan,
  StorageRelationJoinPlan,
  StorageTablePlan
} from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";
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
  resolveOpenApiMessageSchemaFields,
  resolveSchemaRefFields,
  toHttpCallPlan,
  type ParsedOpenApiContract
} from "./schema-folder.js";
import { validateBackendModuleStructure } from "./structural-validator.js";

export function camelToSnakeCase(input: string): string {
  return input.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

const SENSITIVE_SEMANTIC_KINDS = new Set(["pii", "secret", "password", "credential", "token"]);

function collectSensitiveFieldPaths(
  fields: Readonly<Record<string, CompiledFieldDescriptor>>,
  prefix = ""
): string[] {
  const out: string[] = [];
  for (const [fName, desc] of Object.entries(fields)) {
    const path = prefix ? `${prefix}.${fName}` : fName;
    if (
      desc.writeOnly ||
      (desc.semantics?.kind && SENSITIVE_SEMANTIC_KINDS.has(desc.semantics.kind.toLowerCase()))
    ) {
      out.push(path);
      continue;
    }
    if (desc.type === "object" && desc.properties) {
      out.push(...collectSensitiveFieldPaths(desc.properties, path));
    }
  }
  return out;
}

export function compileBackendModule(
  raw: JsonObj,
  contracts: Readonly<Record<string, ParsedOpenApiContract>>,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  sourceHash: string
): ApplicationSkeleton {
  const moduleId = String(raw["module"] ?? "");
  if (raw["usmVersion"] !== "1.0" || raw["kind"] !== "BackendModule" || !moduleId) {
    throw new SkeletonCompileError("INVALID_MODULE_HEADER", "Invalid BackendModule header");
  }
  validateBackendModuleStructure(raw);

  const requiredExtensions = new Set<string>();
  const requiredEffectPorts = new Set<string>();
  const models: Record<string, CompiledModelPlan> = {};
  const machines: Record<string, CompiledMachinePlan> = {};
  const bindings: Record<string, CompiledBindingPlan> = {};
  const readPolicies: Record<string, CompiledReadPolicyPlan> = {};
  const httpRoutes: CompiledHttpRoutePlan[] = [];
  const eventTriggers: CompiledEventTriggerPlan[] = [];
  const kafkaProducers: Record<string, CompiledKafkaOutboundPlan> = {};
  const kafkaConsumers: CompiledKafkaInboundPlan[] = [];
  const openapiCalls: Record<string, HttpCallPlan> = {};
  const persistencePlans: Record<string, StorageTablePlan> = {};

  const domain = (raw["domain"] as JsonObj | undefined) ?? {};
  const rawReferenceModels = (raw["referenceModels"] as JsonObj | undefined) ?? {};
  const rawAggregates = (domain["aggregates"] as JsonObj | undefined) ?? {};
  const rawRules = (raw["rules"] as JsonObj | undefined) ?? {};
  const rawAccessPolicies = (rawRules["accessPolicies"] as JsonObj | undefined) ?? {};
  const rawGuards = (rawRules["guards"] as JsonObj | undefined) ?? {};
  const rawInvariants = (rawRules["invariants"] as JsonObj | undefined) ?? {};
  const rawDerivations = (rawRules["derivations"] as JsonObj | undefined) ?? {};
  const rawReadPolicies = (rawRules["readPolicies"] as JsonObj | undefined) ?? {};
  const rawDecisionTables = (rawRules["decisionTables"] as JsonObj | undefined) ?? {};
  const compiledDecisionTables: Record<string, CompiledDecisionTablePlan> = {};
  const rawInboundSection = (raw["inbound"] as JsonObj | undefined) ?? {};
  const rawInbound = (rawInboundSection["openapiBindings"] as JsonObj | undefined) ?? {};
  const rawEventBindings = (rawInboundSection["eventBindings"] as JsonObj | undefined) ?? {};
  const rawMessageBindings = (rawInboundSection["messageBindings"] as JsonObj | undefined) ?? {};
  const rawOutbound = (raw["outbound"] as JsonObj | undefined) ?? {};
  const rawPersistence = (rawOutbound["persistence"] as JsonObj | undefined) ?? {};
  const rawOutbox = (rawOutbound["outboxEvents"] as JsonObj | undefined) ?? {};
  const rawExtPorts = (rawOutbound["externalPorts"] as JsonObj | undefined) ?? {};

  // Pre-resolve outbound OpenAPI Message contracts on outboxEvents (Kafka Out)
  const outboxMessageModels = new Map<string, CompiledModelPlan>();
  for (const [evId, evRawVal] of Object.entries(rawOutbox)) {
    const evSpec = evRawVal as JsonObj;
    const loc = `outbound.outboxEvents.${evId}`;
    const msgFields = resolveOpenApiMessageSchemaFields(contracts, evSpec, loc);
    let messageModelId: string | undefined;
    if (msgFields) {
      messageModelId = `msg.out::${evId}`;
      const msgModel: CompiledModelPlan = {
        id: messageModelId,
        ephemeral: true,
        fields: msgFields,
        derivations: {},
        derivationOrder: []
      };
      models[messageModelId] = msgModel;
      outboxMessageModels.set(evId, msgModel);
    }

    const includeDiff =
      typeof evSpec["includeDiff"] === "boolean"
        ? evSpec["includeDiff"]
        : msgFields
          ? false
          : true;

    if (typeof evSpec["topic"] === "string" && evSpec["topic"].trim().length > 0) {
      const rawHdrs = (evSpec["headers"] as JsonObj | undefined) ?? {};
      const staticHeaders: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(rawHdrs)) {
        staticHeaders[hk] = String(hv);
      }
      kafkaProducers[evId] = {
        eventId: evId,
        portId: `outbox.${evId}`,
        topic: evSpec["topic"].trim(),
        ...(messageModelId ? { messageModelId } : {}),
        keyPath: typeof evSpec["keyFrom"] === "string" ? evSpec["keyFrom"] : "id",
        staticHeaders,
        includeDiff
      };
    }
  }

  // Pre-resolve externalPorts declarations
  const extPortDefs = new Map<
    string,
    {
      readonly opRef: string;
      readonly reqFields: readonly string[];
      readonly rawReqDelta?: JsonObj;
      readonly rawRespDelta?: JsonObj;
    }
  >();
  for (const [extName, extRawVal] of Object.entries(rawExtPorts)) {
    const extRaw = extRawVal as JsonObj;
    const opRef = String(extRaw["operation"] ?? "");
    const { contract, operation } = resolveContractOperation(
      contracts,
      opRef,
      `outbound.externalPorts.${extName}`
    );
    openapiCalls[opRef] = toHttpCallPlan(contract, operation);
    requiredEffectPorts.add(opRef);
    const reqFields = operation.requestSchema
      ? Object.keys(operation.requestSchema)
      : Object.keys({ ...operation.queryParams, ...operation.pathParams });
    extPortDefs.set(extName, {
      opRef,
      reqFields,
      rawReqDelta: extRaw["requestDelta"] as JsonObj | undefined,
      rawRespDelta: extRaw["responseDelta"] as JsonObj | undefined
    });
  }

  // Map transitionIntent -> operationId from inbound bindings for HATEOAS-light _actions
  const transitionOpIdMap = new Map<string, string>();
  for (const [portRef, bindRaw] of Object.entries(rawInbound)) {
    const b = bindRaw as JsonObj;
    const { operation } = resolveContractOperation(contracts, portRef, `inbound.openapiBindings.${portRef}`);
    if (b["kind"] === "transition" && typeof b["transitionIntent"] === "string") {
      transitionOpIdMap.set(`${String(b["aggregate"])}::${b["transitionIntent"]}`, operation.operationId);
    }
  }

  // Pre-fold all referenceModels (Kafka master-data read replicas) & aggregate field schemas first
  const preFoldedAggFields: Record<string, Record<string, CompiledFieldDescriptor>> = {};
  const virtualHydratedFieldsByAgg = new Map<string, Set<string>>();

  for (const [refName, refRawVal] of Object.entries(rawReferenceModels)) {
    const refRaw = refRawVal as JsonObj;
    const refLoc = `referenceModels.${refName}`;
    const openApiRefFields = resolveOpenApiMessageSchemaFields(contracts, refRaw, refLoc);
    const baseRefFields =
      openApiRefFields ??
      (buildFieldFromSchemaNode({}, refName, refRaw, false).properties ?? {});

    let wireMessageModelId: string | undefined;
    if (openApiRefFields) {
      wireMessageModelId = `msg.in.ref::${refName}`;
      models[wireMessageModelId] = {
        id: wireMessageModelId,
        ephemeral: true,
        fields: openApiRefFields,
        derivations: {},
        derivationOrder: []
      };
    }

    const foldedRefFields = foldModelFields(
      refLoc,
      baseRefFields,
      refRaw["delta"] as JsonObj | undefined,
      contracts
    );
    if (!foldedRefFields["id"]) {
      foldedRefFields["id"] = {
        name: "id",
        type: "string",
        required: true,
        readOnly: false,
        writeOnly: false
      };
    }

    const kr = refRaw["kafkaReplica"] as JsonObj | undefined;
    const refTenantField =
      typeof kr?.["tenantField"] === "string" ? kr["tenantField"] : undefined;
    if (refTenantField && !foldedRefFields[refTenantField]) {
      foldedRefFields[refTenantField] = {
        name: refTenantField,
        type: "string",
        required: true,
        readOnly: false,
        writeOnly: false
      };
    }

    preFoldedAggFields[refName] = foldedRefFields;
    const refSensitive = collectSensitiveFieldPaths(foldedRefFields);
    models[refName] = {
      id: refName,
      ephemeral: false,
      fields: foldedRefFields,
      derivations: {},
      derivationOrder: [],
      ...(refSensitive.length > 0 ? { sensitiveFields: refSensitive } : {})
    };

    if (kr) {
      const krLoc = `${refLoc}.kafkaReplica`;
      const topic = String(kr["topic"] ?? "").trim();
      if (!topic) {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `${krLoc}.topic is required for kafkaReplica`,
          `${krLoc}.topic`
        );
      }

      const replicaPersistSpec: JsonObj = {
        table: typeof kr["table"] === "string" ? kr["table"] : `ref_${camelToSnakeCase(refName)}`,
        idStrategy: "assigned",
        camelToSnake: kr["camelToSnake"] !== false,
        optimisticLockColumn:
          typeof kr["optimisticLockColumn"] === "string" ? kr["optimisticLockColumn"] : "version",
        auditColumns: false,
        auditTrail: false,
        ...(refTenantField ? { tenantField: refTenantField } : {})
      };

      const baseReplicaPlan = compileStorageTablePlan(
        refName,
        foldedRefFields,
        replicaPersistSpec,
        requiredExtensions
      );

      const rawIndexes = (kr["indexes"] as readonly string[] | undefined) ?? [];
      const indexCols: string[] = [];
      for (const idxField of rawIndexes) {
        const colPlan = baseReplicaPlan.columnByDomainField[idxField];
        if (!colPlan) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${krLoc}.indexes references unknown field '${idxField}' on referenceModel '${refName}'`,
            `${krLoc}.indexes`
          );
        }
        if (!indexCols.includes(colPlan.columnName)) {
          indexCols.push(colPlan.columnName);
        }
      }

      persistencePlans[refName] = {
        ...baseReplicaPlan,
        isReadOnlyReplica: true,
        ...(indexCols.length > 0 ? { indexes: indexCols } : {})
      };

      const upsertBindingId = `replica.upsert::${refName}`;
      const deleteBindingId = `replica.delete::${refName}`;
      const replicaReqDelta = compilePortDeltaPlan(
        Object.keys(foldedRefFields),
        kr["requestDelta"] as JsonObj | undefined,
        requiredExtensions
      );
      const replicaRespDelta = compilePortDeltaPlan(
        Object.keys(foldedRefFields),
        undefined,
        requiredExtensions
      );

      bindings[upsertBindingId] = {
        bindingId: upsertBindingId,
        machineId: refName,
        modelId: refName,
        kind: "upsert",
        systemBypassAccess: true,
        requestDelta: replicaReqDelta,
        responseDelta: replicaRespDelta
      };
      bindings[deleteBindingId] = {
        bindingId: deleteBindingId,
        machineId: refName,
        modelId: refName,
        kind: "delete",
        systemBypassAccess: true,
        requestDelta: compilePortDeltaPlan([], undefined, requiredExtensions),
        responseDelta: compilePortDeltaPlan([], undefined, requiredExtensions)
      };

      const keyFrom = typeof kr["keyFrom"] === "string" ? kr["keyFrom"] : "id";
      if (openApiRefFields && keyFrom !== "$key") {
        const kRoot = keyFrom.split(".")[0]!;
        if (!Object.hasOwn(openApiRefFields, kRoot)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${krLoc}.keyFrom '${keyFrom}' does not exist on OpenAPI schema for '${refName}'`,
            `${krLoc}.keyFrom`
          );
        }
      }

      kafkaConsumers.push({
        subscriptionId: `replica.${refName}`,
        topic,
        ...(typeof kr["consumerGroup"] === "string" ? { consumerGroup: kr["consumerGroup"] } : {}),
        bindingId: upsertBindingId,
        tombstoneBindingId: deleteBindingId,
        ...(wireMessageModelId ? { messageModelId: wireMessageModelId } : {}),
        targetIdPath: keyFrom,
        deadLetterTopic:
          typeof kr["deadLetterTopic"] === "string" ? kr["deadLetterTopic"] : `${topic}.DLT`
      });
    }
  }

  for (const [aggName, aggRawVal] of Object.entries(rawAggregates)) {
    const aggRaw = aggRawVal as JsonObj;
    const schemaSpec = (aggRaw["schema"] as JsonObj | undefined) ?? {};
    let baseFields: Readonly<Record<string, CompiledFieldDescriptor>>;
    if (typeof schemaSpec["$fromSchema"] === "string") {
      baseFields = resolveSchemaRefFields(
        schemaSpec["$fromSchema"],
        contracts,
        `domain.aggregates.${aggName}.schema`
      );
    } else {
      const built = buildFieldFromSchemaNode({}, aggName, schemaSpec, false);
      baseFields = built.properties ?? {};
    }
    const folded = foldModelFields(
      `domain.aggregates.${aggName}`,
      baseFields,
      schemaSpec["delta"] as JsonObj | undefined,
      contracts
    );
    if (!folded["id"]) {
      folded["id"] = {
        name: "id",
        type: "string",
        format: "uuid",
        required: true,
        readOnly: true,
        writeOnly: false
      };
    }
    const pRaw = rawPersistence[aggName] as JsonObj | undefined;
    const tField = typeof pRaw?.["tenantField"] === "string" ? pRaw["tenantField"] : undefined;
    if (tField && !folded[tField]) {
      folded[tField] = {
        name: tField,
        type: "string",
        required: true,
        readOnly: true,
        writeOnly: false
      };
    }
    preFoldedAggFields[aggName] = folded;
  }

  // Validate aggregate relations & synthesize read-only hydrated projection fields onto aggregates
  for (const [aggName, aggRawVal] of Object.entries(rawAggregates)) {
    const aggRaw = aggRawVal as JsonObj;
    const aggFields = preFoldedAggFields[aggName]!;
    const rawRelations = (aggRaw["relations"] as JsonObj | undefined) ?? {};
    const virtualSet = new Set<string>();

    for (const [relName, relVal] of Object.entries(rawRelations)) {
      const relObj = relVal as JsonObj;
      const relLoc = `domain.aggregates.${aggName}.relations.${relName}`;
      const localField = String(relObj["localField"] ?? "");
      if (!Object.hasOwn(aggFields, localField)) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${relLoc}.localField '${localField}' does not exist on aggregate '${aggName}'`,
          `${relLoc}.localField`
        );
      }
      const targetModelId = String(relObj["targetModel"] ?? "");
      const targetFields = preFoldedAggFields[targetModelId];
      if (!targetFields) {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `${relLoc}.targetModel '${targetModelId}' is neither a referenceModel nor a domain aggregate`,
          `${relLoc}.targetModel`
        );
      }
      const rawHydrate = (relObj["hydrateFields"] as JsonObj | undefined) ?? {};
      for (const [srcField, dstAliasVal] of Object.entries(rawHydrate)) {
        const srcDesc = targetFields[srcField];
        if (!srcDesc) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${relLoc}.hydrateFields references unknown field '${srcField}' on '${targetModelId}'`,
            `${relLoc}.hydrateFields.${srcField}`
          );
        }
        const dstAlias = String(dstAliasVal);
        virtualSet.add(dstAlias);
        aggFields[dstAlias] = {
          ...srcDesc,
          name: dstAlias,
          required: false,
          readOnly: true,
          writeOnly: false
        };
      }
    }
    if (virtualSet.size > 0) {
      virtualHydratedFieldsByAgg.set(aggName, virtualSet);
    }
  }

  // Pass 2 & 3 & 4 per Aggregate
  for (const [aggName, aggRawVal] of Object.entries(rawAggregates)) {
    const aggRaw = aggRawVal as JsonObj;
    const aggFields = preFoldedAggFields[aggName]!;

    // Fold Command models for this aggregate
    const rawCommands = (aggRaw["commands"] as JsonObj | undefined) ?? {};
    const commandModels: Record<string, CompiledModelPlan> = {};
    for (const [cmdName, cmdRawVal] of Object.entries(rawCommands)) {
      const cmdRaw = cmdRawVal as JsonObj;
      const cmdId = `${aggName}.${cmdName}`;
      let cmdBase: Readonly<Record<string, CompiledFieldDescriptor>> = {};
      if (typeof cmdRaw["$fromOperation"] === "string") {
        const { operation } = resolveContractOperation(
          contracts,
          cmdRaw["$fromOperation"],
          `domain.aggregates.${aggName}.commands.${cmdName}`
        );
        cmdBase = operation.requestSchema ?? {};
      } else if (cmdRaw["schema"] && typeof cmdRaw["schema"] === "object") {
        cmdBase = buildFieldFromSchemaNode({}, cmdName, cmdRaw["schema"] as JsonObj, false).properties ?? {};
      }
      const foldedCmdFields = foldModelFields(
        `domain.aggregates.${aggName}.commands.${cmdName}`,
        cmdBase,
        cmdRaw["delta"] as JsonObj | undefined,
        contracts
      );
      commandModels[cmdName] = {
        id: cmdId,
        ephemeral: true,
        fields: foldedCmdFields,
        derivations: {},
        derivationOrder: []
      };
      models[cmdId] = commandModels[cmdName]!;
    }

    // Pre-collect all loadContext aliases declared on this aggregate's stateMachine so module-level decisionTables can reference context.<alias>.*
    const aggLevelContextScope: Record<string, CompiledFieldDescriptor> = {};
    const collectLoadCtxPreview = (rawLc: JsonObj | undefined, previewLoc: string): void => {
      if (!rawLc) return;
      for (const [cAlias, cSpecVal] of Object.entries(rawLc)) {
        const cModelId = String((cSpecVal as JsonObj)?.["model"] ?? "");
        const targetF = preFoldedAggFields[cModelId];
        if (!targetF) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `loadContext.${cAlias} references unknown domain model '${cModelId}'`,
            `${previewLoc}.loadContext.${cAlias}`
          );
        }
        aggLevelContextScope[cAlias] = {
          name: cAlias,
          type: "object",
          required: (cSpecVal as JsonObj)?.["required"] !== false,
          readOnly: true,
          writeOnly: false,
          properties: targetF
        };
      }
    };
    const previewSm = aggRaw["stateMachine"] as JsonObj | undefined;
    if (previewSm) {
      collectLoadCtxPreview(
        (previewSm["createCommand"] as JsonObj | undefined)?.["loadContext"] as JsonObj | undefined,
        `domain.aggregates.${aggName}.stateMachine.createCommand`
      );
      for (const [pStName, stVal] of Object.entries((previewSm["states"] as JsonObj | undefined) ?? {})) {
        for (const [pIntent, trVal] of Object.entries(((stVal as JsonObj | undefined)?.["on"] as JsonObj | undefined) ?? {})) {
          collectLoadCtxPreview(
            (trVal as JsonObj | undefined)?.["loadContext"] as JsonObj | undefined,
            `domain.aggregates.${aggName}.stateMachine.states.${pStName}.on.${pIntent}`
          );
        }
      }
    }

    // Compile module-level decisionTables scoped to this aggregate (plus command & loadContext fields)
    const baseScope: ScopeModelsMap = {
      entity: aggFields,
      [aggName]: aggFields,
      ...Object.fromEntries(Object.entries(commandModels).map(([k, v]) => [k, v.fields])),
      ...(Object.keys(aggLevelContextScope).length > 0 ? { context: aggLevelContextScope } : {})
    };
    if (Object.keys(rawDecisionTables).length > 0 && Object.keys(compiledDecisionTables).length === 0) {
      Object.assign(
        compiledDecisionTables,
        compileModuleDecisionTables(
          rawDecisionTables,
          libraries,
          baseScope,
          requiredExtensions,
          "rules.decisionTables"
        )
      );
    }

    // Aggregate-level derivations (e.g. "Order.someField" or unqualified)
    const aggDerivations: Record<string, JsonLogicAst> = {};
    for (const [derivKey, derivExpr] of Object.entries(rawDerivations)) {
      const targetField = derivKey.startsWith(`${aggName}.`)
        ? derivKey.slice(aggName.length + 1)
        : !derivKey.includes(".")
          ? derivKey
          : undefined;
      if (!targetField) continue;
      aggDerivations[targetField] = inlineAndTypecheckRule(
        derivExpr,
        libraries,
        baseScope,
        requiredExtensions,
        `rules.derivations.${derivKey}`,
        compiledDecisionTables
      ).ast;
    }
    const derivationOrder = sortDerivationsTopologically(
      ["entity", aggName],
      aggDerivations,
      `domain.aggregates.${aggName}.derivations`
    );

    const sensitiveFields = collectSensitiveFieldPaths(aggFields);

    models[aggName] = {
      id: aggName,
      ephemeral: false,
      fields: aggFields,
      derivations: aggDerivations,
      derivationOrder,
      ...(sensitiveFields.length > 0 ? { sensitiveFields } : {})
    };

    const persistRaw = (rawPersistence[aggName] as JsonObj | undefined);
    const tenantField =
      typeof persistRaw?.["tenantField"] === "string" ? persistRaw["tenantField"] : undefined;
    if (tenantField && !aggFields[tenantField]) {
      aggFields[tenantField] = {
        name: tenantField,
        type: "string",
        required: true,
        readOnly: true,
        writeOnly: false
      };
    }
    const idStrategy =
      (persistRaw?.["idStrategy"] as "uuidv7" | "uuidv4" | "assigned" | undefined) ?? "uuidv7";

    const compileOutboundCalls = (
      portNames: readonly string[] | undefined,
      loc: string
    ): CompiledExternalCallPlan[] => {
      if (!portNames || portNames.length === 0) return [];
      return portNames.map((pName) => {
        const def = extPortDefs.get(pName);
        if (!def) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `External port '${pName}' is not declared under outbound.externalPorts`,
            loc
          );
        }
        return {
          portName: pName,
          operationRef: def.opRef,
          requestDelta: compilePortDeltaPlan(def.reqFields, def.rawReqDelta, requiredExtensions),
          responseDelta: compilePortDeltaPlan(
            Object.keys(aggFields).filter((f) => f !== "id" && f !== tenantField),
            def.rawRespDelta,
            requiredExtensions
          )
        };
      });
    };

    const compileContextLoads = (
      rawLoadCtx: JsonObj | undefined,
      cmdFieldsMap: Readonly<Record<string, CompiledFieldDescriptor>> | undefined,
      loc: string
    ): {
      readonly plans: readonly CompiledContextLoadPlan[];
      readonly contextScopeFields: Readonly<Record<string, CompiledFieldDescriptor>>;
    } => {
      if (!rawLoadCtx) {
        return { plans: [], contextScopeFields: {} };
      }
      const plans: CompiledContextLoadPlan[] = [];
      const contextScopeFields: Record<string, CompiledFieldDescriptor> = {};

      for (const [alias, rawEntryVal] of Object.entries(rawLoadCtx)) {
        const entry = rawEntryVal as JsonObj;
        const entryLoc = `${loc}.loadContext.${alias}`;
        const targetModelId = String(entry["model"] ?? "");
        const targetFields = preFoldedAggFields[targetModelId];
        if (!targetFields) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `loadContext.${alias} references unknown domain model '${targetModelId}'`,
            entryLoc
          );
        }
        const idFrom = String(entry["idFrom"] ?? "");
        let idSourceRoot: "command" | "entity";
        let idSourcePath: string;
        if (idFrom.startsWith("command.")) {
          idSourceRoot = "command";
          idSourcePath = idFrom.slice("command.".length);
          const rootKey = idSourcePath.split(".")[0]!;
          if (!cmdFieldsMap || !Object.hasOwn(cmdFieldsMap, rootKey)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `loadContext.${alias}.idFrom '${idFrom}' does not exist on command model`,
              `${entryLoc}.idFrom`
            );
          }
        } else if (idFrom.startsWith("entity.")) {
          idSourceRoot = "entity";
          idSourcePath = idFrom.slice("entity.".length);
          const rootKey = idSourcePath.split(".")[0]!;
          if (!Object.hasOwn(aggFields, rootKey)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `loadContext.${alias}.idFrom '${idFrom}' does not exist on aggregate '${aggName}'`,
              `${entryLoc}.idFrom`
            );
          }
        } else if (idFrom.startsWith(`${aggName}.`)) {
          idSourceRoot = "entity";
          idSourcePath = idFrom.slice(aggName.length + 1);
          const rootKey = idSourcePath.split(".")[0]!;
          if (!Object.hasOwn(aggFields, rootKey)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `loadContext.${alias}.idFrom '${idFrom}' does not exist on aggregate '${aggName}'`,
              `${entryLoc}.idFrom`
            );
          }
        } else {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `loadContext.${alias}.idFrom '${idFrom}' must start with 'command.' or 'entity.'`,
            `${entryLoc}.idFrom`
          );
        }

        const required = entry["required"] !== false;
        plans.push({
          alias,
          modelId: targetModelId,
          idSourceRoot,
          idSourcePath,
          required
        });
        contextScopeFields[alias] = {
          name: alias,
          type: "object",
          required,
          readOnly: true,
          writeOnly: false,
          properties: targetFields
        };
      }
      return { plans, contextScopeFields };
    };

    // Pass 4: Compile StateMachine (or Delta = 0 single-state ACTIVE CRUD machine!)
    const rawSm = aggRaw["stateMachine"] as JsonObj | undefined;
    if (!rawSm) {
      if (!aggFields["status"]) {
        aggFields["status"] = {
          name: "status",
          type: "string",
          required: true,
          readOnly: true,
          writeOnly: false
        };
      }
      const writableFields = Object.keys(aggFields).filter((f) => f !== "id" && f !== "status");
      const defaultDelta = compilePortDeltaPlan(writableFields, undefined, requiredExtensions);
      const createTrans: CompiledTransitionPlan = {
        intent: "CREATE",
        sourceState: null,
        targetState: "ACTIVE",
        invariants: [],
        resetModels: [],
        commandDelta: defaultDelta,
        patchDelta: defaultDelta,
        computed: {},
        computedOrder: [],
        effects: []
      };
      const updateTrans: CompiledTransitionPlan = {
        intent: "UPDATE",
        sourceState: "ACTIVE",
        targetState: "ACTIVE",
        advertisedOperationId: transitionOpIdMap.get(`${aggName}::UPDATE`),
        invariants: [],
        resetModels: [],
        commandDelta: defaultDelta,
        patchDelta: defaultDelta,
        computed: {},
        computedOrder: [],
        effects: []
      };
      machines[aggName] = {
        id: aggName,
        stateField: "status",
        tenantField,
        initialState: "ACTIVE",
        idStrategy,
        createTransition: createTrans,
        states: {
          ACTIVE: {
            id: "ACTIVE",
            final: false,
            entryEffects: [],
            transitions: { UPDATE: updateTrans }
          }
        }
      };
    } else {
      const stateField = typeof rawSm["stateField"] === "string" ? rawSm["stateField"] : "status";
      const initialState = String(rawSm["initial"] ?? "");
      const rawStates = (rawSm["states"] as JsonObj | undefined) ?? {};
      if (!initialState || !Object.hasOwn(rawStates, initialState)) {
        throw new SkeletonCompileError(
          "UNKNOWN_STATE_TARGET",
          `Initial state '${initialState}' is not defined in states of '${aggName}'`,
          `domain.aggregates.${aggName}.stateMachine`
        );
      }

      const compileEffect = (emitEventName: string | undefined, loc: string): CompiledEffectPlan[] => {
        if (!emitEventName) return [];
        const obxSpec = rawOutbox[emitEventName] as JsonObj | undefined;
        if (!obxSpec) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `Outbox event '${emitEventName}' is not declared under outbound.outboxEvents`,
            loc
          );
        }
        const portId = `outbox.${emitEventName}`;
        requiredEffectPorts.add(portId);

        const msgModel = outboxMessageModels.get(emitEventName);
        const includeDiff =
          typeof obxSpec["includeDiff"] === "boolean"
            ? obxSpec["includeDiff"]
            : msgModel
              ? false
              : true;

        const targetFieldNames = msgModel ? Object.keys(msgModel.fields) : Object.keys(aggFields);
        const delta = compilePortDeltaPlan(
          targetFieldNames,
          obxSpec["delta"] as JsonObj | undefined,
          requiredExtensions
        );

        // Compile-time OpenAPI Message Producer Contract Proof!
        if (msgModel && !includeDiff && !delta.customMapper) {
          const reverseRenamedTargets = new Set<string>();
          for (const [srcPath, dstPath] of Object.entries(delta.renames)) {
            const srcRoot = srcPath.split(".")[0]!;
            const dstRoot = dstPath.split(".")[0]!;
            if (!Object.hasOwn(aggFields, srcRoot)) {
              throw new SkeletonCompileError(
                "UNKNOWN_VAR_PATH",
                `outboxEvents.${emitEventName}.delta.rename source '${srcPath}' does not exist on aggregate '${aggName}'`,
                loc
              );
            }
            reverseRenamedTargets.add(dstRoot);
          }

          const whitelistSet = new Set(delta.targetWhitelist);
          for (const [reqName, reqField] of Object.entries(msgModel.fields)) {
            if (!reqField.required || reqField.readOnly) continue;
            const provided =
              whitelistSet.has(reqName) &&
              (Object.hasOwn(aggFields, reqName) ||
                reverseRenamedTargets.has(reqName) ||
                Object.hasOwn(delta.defaults, reqName) ||
                Object.hasOwn(delta.constants, reqName));
            if (!provided) {
              throw new SkeletonCompileError(
                "PORT_CONTRACT_MISMATCH",
                `Outbound OpenAPI message '${emitEventName}' requires field '${reqName}', which is not supplied by aggregate '${aggName}' or delta (rename/defaults/constants)`,
                loc
              );
            }
          }
        }

        return [
          {
            effectId: emitEventName,
            portId,
            kind: "outbox",
            includeDiff,
            ...(msgModel ? { outputModel: msgModel.id } : {}),
            delta
          }
        ];
      };

      const compileDecideBlock = (
        rawDecide: JsonObj,
        stepScope: ScopeModelsMap,
        loc: string
      ): { readonly decidePlan: CompiledTransitionDecidePlan; readonly fallbackTargetState: string } => {
        let decisionTableId: string | undefined;
        let referencedTable: CompiledDecisionTablePlan | undefined;
        let expressionAst: JsonLogicAst | undefined;

        if (typeof rawDecide["table"] === "string") {
          const tName = rawDecide["table"];
          const existing = compiledDecisionTables[tName];
          if (!existing) {
            throw new SkeletonCompileError(
              "UNKNOWN_RULE_REFERENCE",
              `Unknown decisionTable '${tName}' in decide.table`,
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
            stepScope,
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
            stepScope,
            requiredExtensions,
            `${loc}.expr`,
            compiledDecisionTables
          ).ast;
        } else {
          throw new SkeletonCompileError(
            "INVALID_DECISION_CELL",
            `decide block must specify 'table', '$useDecision', or 'expr'`,
            loc
          );
        }

        const traceField = typeof rawDecide["traceField"] === "string" ? rawDecide["traceField"] : undefined;
        if (traceField && !Object.hasOwn(aggFields, traceField)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `decide.traceField '${traceField}' does not exist on aggregate '${aggName}'`,
            `${loc}.traceField`
          );
        }
        const outcomeField =
          typeof rawDecide["outcomeField"] === "string" ? rawDecide["outcomeField"] : undefined;
        if (outcomeField && !Object.hasOwn(aggFields, outcomeField)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `decide.outcomeField '${outcomeField}' does not exist on aggregate '${aggName}'`,
            `${loc}.outcomeField`
          );
        }

        const rawBranches = (rawDecide["branches"] as JsonObj | undefined) ?? {};
        const branchEntries = Object.entries(rawBranches);
        if (branchEntries.length === 0) {
          throw new SkeletonCompileError(
            "DECISION_BRANCH_MISMATCH",
            `decide block at '${loc}' must declare at least one branch in 'branches'`,
            `${loc}.branches`
          );
        }

        const branches: Record<string, CompiledDecisionBranchPlan> = {};
        let firstBranchTarget = initialState;

        for (const [outcomeKey, brRawVal] of branchEntries) {
          const brRaw = brRawVal as JsonObj;
          const bTarget = String(brRaw["target"] ?? "");
          if (!Object.hasOwn(rawStates, bTarget)) {
            throw new SkeletonCompileError(
              "UNKNOWN_STATE_TARGET",
              `Decision branch '${outcomeKey}' targets unknown state '${bTarget}'`,
              `${loc}.branches.${outcomeKey}`
            );
          }
          if (Object.keys(branches).length === 0) {
            firstBranchTarget = bTarget;
          }

          const brComputed: Record<string, JsonLogicAst> = {};
          for (const [cField, cExpr] of Object.entries((brRaw["computed"] as JsonObj | undefined) ?? {})) {
            if (!Object.hasOwn(aggFields, cField)) {
              throw new SkeletonCompileError(
                "UNKNOWN_VAR_PATH",
                `Branch computed field '${cField}' does not exist on aggregate '${aggName}'`,
                `${loc}.branches.${outcomeKey}.computed`
              );
            }
            brComputed[cField] = inlineAndTypecheckRule(
              cExpr,
              libraries,
              stepScope,
              requiredExtensions,
              `${loc}.branches.${outcomeKey}.computed.${cField}`,
              compiledDecisionTables
            ).ast;
          }

          branches[outcomeKey] = {
            outcomeKey,
            targetState: bTarget,
            computed: brComputed,
            computedOrder: sortDerivationsTopologically(
              ["entity", aggName],
              brComputed,
              `${loc}.branches.${outcomeKey}.computed`,
              true
            ),
            effects: compileEffect(
              typeof brRaw["emitEvent"] === "string" ? brRaw["emitEvent"] : undefined,
              `${loc}.branches.${outcomeKey}`
            )
          };
        }

        // Static Exhaustiveness Proof: every literal outcome produced by the Decision Table MUST have a branch!
        if (referencedTable?.staticLiteralOutcomes) {
          for (const possibleOutcome of referencedTable.staticLiteralOutcomes) {
            if (!Object.hasOwn(branches, possibleOutcome)) {
              throw new SkeletonCompileError(
                "DECISION_BRANCH_MISMATCH",
                `Decision table '${referencedTable.id}' can return outcome '${possibleOutcome}', which has no matching branch in '${loc}.branches'`,
                `${loc}.branches`
              );
            }
          }
        }

        return {
          decidePlan: {
            decisionTableId,
            expressionAst,
            traceField,
            outcomeField,
            branches
          },
          fallbackTargetState: firstBranchTarget
        };
      };

      let createTransition: CompiledTransitionPlan | undefined;
      if (rawSm["createCommand"] && typeof rawSm["createCommand"] === "object") {
        const cc = rawSm["createCommand"] as JsonObj;
        const cmdName = String(cc["command"] ?? "");
        const cmdModel = commandModels[cmdName];
        if (!cmdModel) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `Unknown create command '${cmdName}' on '${aggName}'`,
            `domain.aggregates.${aggName}.stateMachine.createCommand`
          );
        }
        const compiledCreateCtx = compileContextLoads(
          cc["loadContext"] as JsonObj | undefined,
          cmdModel.fields,
          `domain.aggregates.${aggName}.stateMachine.createCommand`
        );
        const stepScope: ScopeModelsMap = {
          entity: aggFields,
          [aggName]: aggFields,
          command: cmdModel.fields,
          ...(compiledCreateCtx.plans.length > 0
            ? { context: compiledCreateCtx.contextScopeFields }
            : {})
        };
        const accessAst = typeof cc["accessPolicy"] === "string"
          ? compileNamedRule(cc["accessPolicy"], rawAccessPolicies, libraries, { entity: aggFields, [aggName]: aggFields }, requiredExtensions, "rules.accessPolicies", compiledDecisionTables)
          : undefined;
        const invariants = compileInvariantRefs(
          (cc["invariants"] as readonly string[] | undefined) ?? [],
          rawInvariants,
          libraries,
          stepScope,
          requiredExtensions,
          compiledDecisionTables
        );
        const computed: Record<string, JsonLogicAst> = {};
        for (const [compField, compExpr] of Object.entries((cc["computed"] as JsonObj | undefined) ?? {})) {
          if (!Object.hasOwn(aggFields, compField)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `Computed field '${compField}' does not exist on aggregate '${aggName}'`,
              `domain.aggregates.${aggName}.stateMachine.createCommand.computed`
            );
          }
          computed[compField] = inlineAndTypecheckRule(
            compExpr,
            libraries,
            stepScope,
            requiredExtensions,
            `createCommand.computed.${compField}`,
            compiledDecisionTables
          ).ast;
        }
        const computedOrder = sortDerivationsTopologically(["entity", aggName], computed, `${aggName}.createCommand.computed`, true);
        const cmdDelta = compilePortDeltaPlan(Object.keys(cmdModel.fields), undefined, requiredExtensions);
        const patchDelta = compilePortDeltaPlan(Object.keys(aggFields), cc["patchDelta"] as JsonObj | undefined, requiredExtensions);
        const compiledCreateDecide =
          cc["decide"] && typeof cc["decide"] === "object"
            ? compileDecideBlock(cc["decide"] as JsonObj, stepScope, `${aggName}.createCommand.decide`)
            : undefined;

        createTransition = {
          intent: "CREATE",
          sourceState: null,
          targetState: compiledCreateDecide ? compiledCreateDecide.fallbackTargetState : initialState,
          decide: compiledCreateDecide?.decidePlan,
          accessAst,
          invariants,
          commandModelId: cmdModel.id,
          ...(compiledCreateCtx.plans.length > 0 ? { contextLoads: compiledCreateCtx.plans } : {}),
          resetModels: [],
          commandDelta: cmdDelta,
          patchDelta,
          outboundCalls: compileOutboundCalls(
            cc["invokeOutbound"] as readonly string[] | undefined,
            `${aggName}.createCommand.invokeOutbound`
          ),
          computed,
          computedOrder,
          effects: compileEffect(
            typeof cc["emitEvent"] === "string" ? cc["emitEvent"] : undefined,
            `${aggName}.createCommand`
          )
        };
      }

      const compiledStates: Record<string, CompiledStateNodePlan> = {};
      for (const [stateName, stateRawVal] of Object.entries(rawStates)) {
        const stateRaw = (stateRawVal as JsonObj | undefined) ?? {};
        const rawOn = (stateRaw["on"] as JsonObj | undefined) ?? {};
        const transitions: Record<string, CompiledTransitionPlan> = {};

        for (const [intent, transRawVal] of Object.entries(rawOn)) {
          const tRaw = transRawVal as JsonObj;
          const hasDecide = Boolean(tRaw["decide"] && typeof tRaw["decide"] === "object");
          const rawTarget = typeof tRaw["target"] === "string" ? tRaw["target"] : "";
          if (!hasDecide && !Object.hasOwn(rawStates, rawTarget)) {
            throw new SkeletonCompileError(
              "UNKNOWN_STATE_TARGET",
              `Transition '${stateName} -> ${intent}' targets unknown state '${rawTarget}'`,
              `domain.aggregates.${aggName}.stateMachine.states.${stateName}.on.${intent}`
            );
          }

          const cmdName = typeof tRaw["command"] === "string" ? tRaw["command"] : undefined;
          const cmdModel = cmdName ? commandModels[cmdName] : undefined;
          if (cmdName && !cmdModel) {
            throw new SkeletonCompileError(
              "PORT_CONTRACT_MISMATCH",
              `Unknown command '${cmdName}' referenced by transition '${intent}'`,
              `domain.aggregates.${aggName}.stateMachine.states.${stateName}.on.${intent}`
            );
          }

          const compiledTransCtx = compileContextLoads(
            tRaw["loadContext"] as JsonObj | undefined,
            cmdModel?.fields,
            `domain.aggregates.${aggName}.stateMachine.states.${stateName}.on.${intent}`
          );
          const preScope: ScopeModelsMap = { entity: aggFields, [aggName]: aggFields };
          const stepScope: ScopeModelsMap = {
            entity: aggFields,
            [aggName]: aggFields,
            command: cmdModel?.fields ?? {},
            ...(compiledTransCtx.plans.length > 0
              ? { context: compiledTransCtx.contextScopeFields }
              : {})
          };

          const accessAst = typeof tRaw["accessPolicy"] === "string"
            ? compileNamedRule(tRaw["accessPolicy"], rawAccessPolicies, libraries, preScope, requiredExtensions, "rules.accessPolicies", compiledDecisionTables)
            : undefined;
          const guardAst = typeof tRaw["guard"] === "string"
            ? compileNamedRule(tRaw["guard"], rawGuards, libraries, stepScope, requiredExtensions, "rules.guards", compiledDecisionTables)
            : undefined;
          const invariants = compileInvariantRefs(
            (tRaw["invariants"] as readonly string[] | undefined) ?? [],
            rawInvariants,
            libraries,
            stepScope,
            requiredExtensions,
            compiledDecisionTables
          );

          const computed: Record<string, JsonLogicAst> = {};
          for (const [compField, compExpr] of Object.entries((tRaw["computed"] as JsonObj | undefined) ?? {})) {
            if (!Object.hasOwn(aggFields, compField)) {
              throw new SkeletonCompileError(
                "UNKNOWN_VAR_PATH",
                `Computed field '${compField}' does not exist on aggregate '${aggName}'`,
                `states.${stateName}.on.${intent}.computed`
              );
            }
            computed[compField] = inlineAndTypecheckRule(
              compExpr,
              libraries,
              stepScope,
              requiredExtensions,
              `states.${stateName}.on.${intent}.computed.${compField}`,
              compiledDecisionTables
            ).ast;
          }
          const computedOrder = sortDerivationsTopologically(["entity", aggName], computed, `${aggName}.${intent}.computed`, true);

          const compiledDecide = hasDecide
            ? compileDecideBlock(
                tRaw["decide"] as JsonObj,
                stepScope,
                `domain.aggregates.${aggName}.stateMachine.states.${stateName}.on.${intent}.decide`
              )
            : undefined;
          const target = compiledDecide ? compiledDecide.fallbackTargetState : rawTarget;

          const rawPatchDelta = tRaw["patchDelta"] as JsonObj | undefined;
          if (rawPatchDelta?.["rename"] && cmdModel) {
            for (const [src, dst] of Object.entries(rawPatchDelta["rename"] as JsonObj)) {
              const srcRoot = src.split(".")[0]!;
              const dstRoot = String(dst).split(".")[0]!;
              if (!Object.hasOwn(cmdModel.fields, srcRoot)) {
                throw new SkeletonCompileError(
                  "UNKNOWN_VAR_PATH",
                  `patchDelta.rename source '${src}' does not exist on command '${cmdName}'`,
                  `states.${stateName}.on.${intent}.patchDelta`
                );
              }
              if (!Object.hasOwn(aggFields, dstRoot)) {
                throw new SkeletonCompileError(
                  "UNKNOWN_VAR_PATH",
                  `patchDelta.rename target '${String(dst)}' does not exist on aggregate '${aggName}'`,
                  `states.${stateName}.on.${intent}.patchDelta`
                );
              }
            }
          }

          if (typeof tRaw["customHandler"] === "string") {
            requiredExtensions.add(tRaw["customHandler"]);
          }

          transitions[intent] = {
            intent,
            sourceState: stateName,
            targetState: target,
            decide: compiledDecide?.decidePlan,
            advertisedOperationId: transitionOpIdMap.get(`${aggName}::${intent}`),
            accessAst,
            guardAst,
            invariants,
            commandModelId: cmdModel?.id,
            ...(compiledTransCtx.plans.length > 0 ? { contextLoads: compiledTransCtx.plans } : {}),
            resetModels: [],
            commandDelta: compilePortDeltaPlan(
              cmdModel ? Object.keys(cmdModel.fields) : [],
              undefined,
              requiredExtensions
            ),
            patchDelta: compilePortDeltaPlan(Object.keys(aggFields), rawPatchDelta, requiredExtensions),
            outboundCalls: compileOutboundCalls(
              tRaw["invokeOutbound"] as readonly string[] | undefined,
              `${aggName}.${stateName}.${intent}.invokeOutbound`
            ),
            computed,
            computedOrder,
            effects: compileEffect(
              typeof tRaw["emitEvent"] === "string" ? tRaw["emitEvent"] : undefined,
              `${aggName}.${stateName}.${intent}`
            ),
            customHandler: typeof tRaw["customHandler"] === "string" ? tRaw["customHandler"] : undefined
          };
        }

        const rawTimers = (stateRaw["timers"] as readonly JsonObj[] | undefined) ?? [];
        const timers: CompiledTimerPlan[] = rawTimers.map((tmrRaw, idx) => {
          const timerId = String(tmrRaw["id"] ?? `timer_${idx}`);
          const afterIso = String(tmrRaw["after"] ?? "");
          const intent = String(tmrRaw["intent"] ?? "");
          const loc = `domain.aggregates.${aggName}.stateMachine.states.${stateName}.timers[${idx}]`;
          const delayMs = parseIsoDurationToMs(afterIso, loc);
          if (!Object.hasOwn(transitions, intent)) {
            throw new SkeletonCompileError(
              "UNKNOWN_STATE_TARGET",
              `Timer '${timerId}' references intent '${intent}' which is not defined on state '${stateName}'`,
              loc
            );
          }
          const bindingId = `timer::${aggName}::${stateName}::${timerId}`;
          const emptyDelta = compilePortDeltaPlan(Object.keys(aggFields), undefined, requiredExtensions);
          bindings[bindingId] = {
            bindingId,
            machineId: aggName,
            modelId: aggName,
            kind: "transition",
            transitionIntent: intent,
            systemBypassAccess: true,
            requestDelta: emptyDelta,
            responseDelta: emptyDelta
          };
          requiredEffectPorts.add("timer.schedule");
          requiredEffectPorts.add("timer.cancel");
          return {
            id: timerId,
            state: stateName,
            afterIso,
            delayMs,
            intent,
            bindingId
          };
        });

        // State-level frozenFields, post-condition stateInvariants, and rule-driven always auto-transitions
        const rawFrozen = (stateRaw["frozenFields"] as readonly string[] | undefined) ?? [];
        for (const fName of rawFrozen) {
          if (!Object.hasOwn(aggFields, fName)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `frozenFields in state '${stateName}' references unknown field '${aggName}.${fName}'`,
              `domain.aggregates.${aggName}.stateMachine.states.${stateName}.frozenFields`
            );
          }
        }

        const stateInvariants = compileInvariantRefs(
          (stateRaw["invariants"] as readonly string[] | undefined) ?? [],
          rawInvariants,
          libraries,
          { entity: aggFields, [aggName]: aggFields },
          requiredExtensions,
          compiledDecisionTables
        );

        const rawAlways = (stateRaw["always"] as readonly JsonObj[] | undefined) ?? [];
        const alwaysTransitions: CompiledAlwaysTransitionPlan[] = rawAlways.map((alwRaw, idx) => {
          const alwLoc = `domain.aggregates.${aggName}.stateMachine.states.${stateName}.always[${idx}]`;
          const alwTarget = String(alwRaw["target"] ?? "");
          if (!Object.hasOwn(rawStates, alwTarget)) {
            throw new SkeletonCompileError(
              "UNKNOWN_STATE_TARGET",
              `always transition in '${stateName}' targets unknown state '${alwTarget}'`,
              alwLoc
            );
          }
          if (alwTarget === stateName) {
            throw new SkeletonCompileError(
              "INVALID_DECISION_CELL",
              `always transition in '${stateName}' cannot self-loop to '${stateName}'`,
              alwLoc
            );
          }
          const alwScope: ScopeModelsMap = { entity: aggFields, [aggName]: aggFields };
          let alwGuardAst: JsonLogicAst;
          if (typeof alwRaw["guard"] === "string") {
            alwGuardAst = compileNamedRule(
              alwRaw["guard"],
              rawGuards,
              libraries,
              alwScope,
              requiredExtensions,
              "rules.guards",
              compiledDecisionTables
            );
          } else if (alwRaw["when"] !== undefined) {
            alwGuardAst = inlineAndTypecheckRule(
              alwRaw["when"],
              libraries,
              alwScope,
              requiredExtensions,
              `${alwLoc}.when`,
              compiledDecisionTables
            ).ast;
          } else {
            throw new SkeletonCompileError(
              "INVALID_DECISION_CELL",
              `always transition in '${stateName}' requires a 'guard' or 'when' predicate`,
              alwLoc
            );
          }

          const alwComputed: Record<string, JsonLogicAst> = {};
          for (const [cField, cExpr] of Object.entries((alwRaw["computed"] as JsonObj | undefined) ?? {})) {
            if (!Object.hasOwn(aggFields, cField)) {
              throw new SkeletonCompileError(
                "UNKNOWN_VAR_PATH",
                `always computed field '${cField}' does not exist on aggregate '${aggName}'`,
                `${alwLoc}.computed`
              );
            }
            alwComputed[cField] = inlineAndTypecheckRule(
              cExpr,
              libraries,
              alwScope,
              requiredExtensions,
              `${alwLoc}.computed.${cField}`,
              compiledDecisionTables
            ).ast;
          }

          return {
            guardAst: alwGuardAst,
            targetState: alwTarget,
            computed: alwComputed,
            computedOrder: sortDerivationsTopologically(["entity", aggName], alwComputed, `${alwLoc}.computed`, true),
            effects: compileEffect(
              typeof alwRaw["emitEvent"] === "string" ? alwRaw["emitEvent"] : undefined,
              alwLoc
            )
          };
        });

        compiledStates[stateName] = {
          id: stateName,
          final: Boolean(stateRaw["final"]),
          entryEffects: [],
          stateInvariants: stateInvariants.length > 0 ? stateInvariants : undefined,
          frozenFields: rawFrozen.length > 0 ? [...rawFrozen] : undefined,
          alwaysTransitions: alwaysTransitions.length > 0 ? alwaysTransitions : undefined,
          timers: timers.length > 0 ? timers : undefined,
          transitions
        };
      }

      const knownAggStates = new Set(Object.keys(compiledStates));
      for (const [dKey, dAst] of Object.entries(aggDerivations)) {
        verifyStateLiteralsInAst(dAst, knownAggStates, `rules.derivations.${dKey}`);
      }
      for (const stNode of Object.values(compiledStates)) {
        for (const inv of stNode.stateInvariants ?? []) {
          verifyStateLiteralsInAst(inv.assertAst, knownAggStates, `states.${stNode.id}.invariants.${inv.id}`);
        }
        for (const alw of stNode.alwaysTransitions ?? []) {
          verifyStateLiteralsInAst(alw.guardAst, knownAggStates, `states.${stNode.id}.always`);
        }
        for (const tr of Object.values(stNode.transitions)) {
          if (tr.guardAst) verifyStateLiteralsInAst(tr.guardAst, knownAggStates, `states.${stNode.id}.on.${tr.intent}.guard`);
          if (tr.accessAst) verifyStateLiteralsInAst(tr.accessAst, knownAggStates, `states.${stNode.id}.on.${tr.intent}.accessPolicy`);
        }
      }

      verifyBackendStateReachability(aggName, initialState, compiledStates, createTransition);

      machines[aggName] = {
        id: aggName,
        stateField,
        tenantField,
        initialState,
        idStrategy,
        createTransition,
        states: compiledStates
      };
    }

    // Pass 5a: Compile StorageTablePlan
    if (persistRaw) {
      persistencePlans[aggName] = compileStorageTablePlan(
        aggName,
        aggFields,
        persistRaw,
        requiredExtensions,
        virtualHydratedFieldsByAgg.get(aggName)
      );
    }
  }

  // Pass 5b: Attach compiled StorageRelationJoinPlan & automatic FK SQL indexes onto aggregate StorageTablePlans
  for (const [aggName, aggRawVal] of Object.entries(rawAggregates)) {
    const aggPlan = persistencePlans[aggName];
    if (!aggPlan) continue;
    const rawRelations = ((aggRawVal as JsonObj)["relations"] as JsonObj | undefined) ?? {};
    const relationEntries = Object.entries(rawRelations);
    if (relationEntries.length === 0) continue;

    const compiledRels: StorageRelationJoinPlan[] = [];
    const fkIndexes = [...(aggPlan.indexes ?? [])];

    for (const [relName, relVal] of relationEntries) {
      const relObj = relVal as JsonObj;
      const relLoc = `domain.aggregates.${aggName}.relations.${relName}`;
      const localField = String(relObj["localField"]);
      const targetModelId = String(relObj["targetModel"]);
      const targetPlan = persistencePlans[targetModelId];
      if (!targetPlan) {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `${relLoc}.targetModel '${targetModelId}' has no persistence or kafkaReplica storage table configured`,
          relLoc
        );
      }
      const localColPlan = aggPlan.columnByDomainField[localField];
      if (!localColPlan) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${relLoc}.localField '${localField}' is not persisted as a column on '${aggName}'`,
          `${relLoc}.localField`
        );
      }
      if (!fkIndexes.includes(localColPlan.columnName)) {
        fkIndexes.push(localColPlan.columnName);
      }

      const hydrateFields: Record<string, string> = {};
      for (const [srcField, dstAliasVal] of Object.entries(
        (relObj["hydrateFields"] as JsonObj | undefined) ?? {}
      )) {
        hydrateFields[srcField] = String(dstAliasVal);
      }

      compiledRels.push({
        relationName: relName,
        localField,
        localColumn: localColPlan.columnName,
        targetModelId,
        targetTable: targetPlan.table,
        targetIdColumn: targetPlan.idColumn,
        hydrateFields
      });
    }

    persistencePlans[aggName] = {
      ...aggPlan,
      relations: compiledRels,
      ...(fkIndexes.length > 0 ? { indexes: fkIndexes } : {})
    };
  }

  // Pass 3b: Compile Backend RBAC / PII readPolicies
  for (const [policyKey, pRawVal] of Object.entries(rawReadPolicies)) {
    const dotIdx = policyKey.indexOf(".");
    if (dotIdx <= 0) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `readPolicy key '${policyKey}' must have format '<Aggregate>.<field>'`,
        `rules.readPolicies.${policyKey}`
      );
    }
    const modelId = policyKey.slice(0, dotIdx);
    const fieldName = policyKey.slice(dotIdx + 1);
    const aggModel = models[modelId];
    if (!aggModel || !aggModel.fields[fieldName]) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `readPolicy '${policyKey}' references unknown aggregate field`,
        `rules.readPolicies.${policyKey}`
      );
    }
    const pRaw = pRawVal as JsonObj;
    const scope: ScopeModelsMap = { entity: aggModel.fields, [modelId]: aggModel.fields };
    const visibleWhen = inlineAndTypecheckRule(
      pRaw["visibleWhen"],
      libraries,
      scope,
      requiredExtensions,
      `rules.readPolicies.${policyKey}.visibleWhen`,
      compiledDecisionTables
    ).ast;
    const aggStatesSet = new Set(Object.keys(machines[modelId]?.states ?? {}));
    verifyStateLiteralsInAst(visibleWhen, aggStatesSet, `rules.readPolicies.${policyKey}.visibleWhen`);
    readPolicies[policyKey] = {
      modelId,
      fieldName,
      visibleWhen,
      hasMask: Object.hasOwn(pRaw, "mask"),
      maskValue: pRaw["mask"]
    };
  }

  // Pass 5b: Compile Inbound OpenAPI Bindings & HTTP Route Table
  for (const [portRef, bindRawVal] of Object.entries(rawInbound)) {
    const b = bindRawVal as JsonObj;
    const { contract, operation } = resolveContractOperation(
      contracts,
      portRef,
      `inbound.openapiBindings.${portRef}`
    );
    const aggName = String(b["aggregate"] ?? "");
    const aggModel = models[aggName];
    const machine = machines[aggName];
    if (!aggModel || !machine) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Inbound binding '${portRef}' references unknown aggregate '${aggName}'`,
        `inbound.openapiBindings.${portRef}`
      );
    }

    const kind = b["kind"] as CompiledBindingPlan["kind"];
    const transitionIntent = typeof b["transitionIntent"] === "string" ? b["transitionIntent"] : undefined;

    const reqTargetFields = operation.requestSchema
      ? Object.keys(operation.requestSchema)
      : Object.keys(aggModel.fields);
    const respTargetFields =
      kind === "history"
        ? Object.keys(aggModel.fields)
        : extractEntityFieldsFromResponse(operation, aggModel, contract);

    if (typeof b["customService"] === "string") {
      requiredExtensions.add(b["customService"]);
    }

    bindings[portRef] = {
      bindingId: portRef,
      machineId: aggName,
      modelId: aggName,
      kind,
      transitionIntent,
      requestDelta: compilePortDeltaPlan(
        reqTargetFields,
        b["requestDelta"] as JsonObj | undefined,
        requiredExtensions
      ),
      responseDelta: compilePortDeltaPlan(
        respTargetFields,
        b["responseDelta"] as JsonObj | undefined,
        requiredExtensions
      ),
      affordanceField: contract.affordanceField,
      versionField: contract.versionField,
      customService: typeof b["customService"] === "string" ? b["customService"] : undefined
    };

    const pathParamKeys = Object.keys(operation.pathParams);
    httpRoutes.push({
      method: operation.method,
      pathTemplate: operation.pathTemplate,
      pathParamNames: pathParamKeys,
      queryParamNames: Object.keys(operation.queryParams),
      operationId: operation.operationId,
      bindingId: portRef,
      targetIdParam: pathParamKeys[0],
      successStatus: operation.successStatus
    });
  }

  // Pass 5c: Compile Asynchronous Inbound Event Bindings (Saga / Choreography triggers)
  const combinedInboundMessages: Array<{
    readonly subName: string;
    readonly evRaw: JsonObj;
    readonly sectionLoc: string;
    readonly isKafkaMessageSection: boolean;
  }> = [
    ...Object.entries(rawEventBindings).map(([subName, val]) => ({
      subName,
      evRaw: val as JsonObj,
      sectionLoc: `inbound.eventBindings.${subName}`,
      isKafkaMessageSection: false
    })),
    ...Object.entries(rawMessageBindings).map(([subName, val]) => ({
      subName,
      evRaw: val as JsonObj,
      sectionLoc: `inbound.messageBindings.${subName}`,
      isKafkaMessageSection: true
    }))
  ];

  for (const { subName: eventName, evRaw, sectionLoc, isKafkaMessageSection } of combinedInboundMessages) {
    const aggName = String(evRaw["aggregate"] ?? "");
    const aggModel = models[aggName];
    const machine = machines[aggName];
    if (!aggModel || !machine) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `${sectionLoc} references unknown aggregate '${aggName}'`,
        sectionLoc
      );
    }
    const kind = evRaw["kind"] as "create" | "transition" | "delete";
    const transitionIntent =
      typeof evRaw["transitionIntent"] === "string" ? evRaw["transitionIntent"] : undefined;
    const bindingId = isKafkaMessageSection ? `message::${eventName}` : `event::${eventName}`;

    // Resolve optional OpenAPI Message schema for inbound Kafka/Event contract verification
    const inMsgFields = resolveOpenApiMessageSchemaFields(contracts, evRaw, sectionLoc);
    let inMessageModelId: string | undefined;
    if (inMsgFields) {
      inMessageModelId = `msg.in::${eventName}`;
      models[inMessageModelId] = {
        id: inMessageModelId,
        ephemeral: true,
        fields: inMsgFields,
        derivations: {},
        derivationOrder: []
      };
    }

    const targetIdPath =
      typeof evRaw["targetIdFrom"] === "string" ? evRaw["targetIdFrom"] : undefined;

    if (inMsgFields && targetIdPath && targetIdPath !== "$key") {
      const idRoot = targetIdPath.split(".")[0]!;
      if (!Object.hasOwn(inMsgFields, idRoot)) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${sectionLoc}.targetIdFrom '${targetIdPath}' does not exist in the declared OpenAPI message schema`,
          `${sectionLoc}.targetIdFrom`
        );
      }
    }

    const targetTransition =
      kind === "create"
        ? machine.createTransition
        : kind === "transition"
          ? Object.values(machine.states)
              .map((s) => (transitionIntent ? s.transitions[transitionIntent] : undefined))
              .find(Boolean)
          : undefined;
    const cmdModel = targetTransition?.commandModelId
      ? models[targetTransition.commandModelId]
      : undefined;
    const cmdFields = cmdModel ? Object.keys(cmdModel.fields) : Object.keys(aggModel.fields);

    const reqDelta = compilePortDeltaPlan(
      cmdFields,
      evRaw["requestDelta"] as JsonObj | undefined,
      requiredExtensions
    );

    // Compile-time OpenAPI Message Consumer -> Domain Command Contract Proof!
    if (inMsgFields && cmdModel && !reqDelta.customMapper) {
      const renamedTargets = new Set<string>();
      for (const [srcPath, dstPath] of Object.entries(reqDelta.renames)) {
        const srcRoot = srcPath.split(".")[0]!;
        const dstRoot = dstPath.split(".")[0]!;
        if (!Object.hasOwn(inMsgFields, srcRoot)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${sectionLoc}.requestDelta.rename source '${srcPath}' does not exist on OpenAPI message schema`,
            `${sectionLoc}.requestDelta`
          );
        }
        renamedTargets.add(dstRoot);
      }

      const whitelistSet = new Set(reqDelta.targetWhitelist);
      for (const [cmdFieldName, cmdField] of Object.entries(cmdModel.fields)) {
        if (!cmdField.required || cmdField.readOnly) continue;
        const supplied =
          whitelistSet.has(cmdFieldName) &&
          (Object.hasOwn(inMsgFields, cmdFieldName) ||
            renamedTargets.has(cmdFieldName) ||
            Object.hasOwn(reqDelta.defaults, cmdFieldName) ||
            Object.hasOwn(reqDelta.constants, cmdFieldName));
        if (!supplied) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `Inbound OpenAPI message '${eventName}' does not supply required command field '${cmdFieldName}' on '${cmdModel.id}'`,
            sectionLoc
          );
        }
      }
    }

    bindings[bindingId] = {
      bindingId,
      machineId: aggName,
      modelId: aggName,
      kind,
      transitionIntent,
      systemBypassAccess: true,
      requestDelta: reqDelta,
      responseDelta: compilePortDeltaPlan(Object.keys(aggModel.fields), undefined, requiredExtensions)
    };

    eventTriggers.push({
      eventName,
      bindingId,
      targetIdPath
    });

    const explicitTopic =
      typeof evRaw["topic"] === "string" && evRaw["topic"].trim().length > 0
        ? evRaw["topic"].trim()
        : isKafkaMessageSection
          ? eventName
          : undefined;

    if (explicitTopic) {
      kafkaConsumers.push({
        subscriptionId: eventName,
        topic: explicitTopic,
        ...(typeof evRaw["consumerGroup"] === "string"
          ? { consumerGroup: evRaw["consumerGroup"] }
          : {}),
        bindingId,
        ...(inMessageModelId ? { messageModelId: inMessageModelId } : {}),
        ...(targetIdPath ? { targetIdPath } : {}),
        deadLetterTopic:
          typeof evRaw["deadLetterTopic"] === "string"
            ? evRaw["deadLetterTopic"]
            : `${explicitTopic}.DLT`
      });
    }
  }

  // External outbound ports were pre-compiled above
  return {
    skeletonVersion: "1.0",
    kind: "BackendModule",
    moduleId,
    sourceHash,
    requiredCapabilities: {
      stores: Object.keys(persistencePlans),
      effectPorts: [...requiredEffectPorts],
      extensions: [...requiredExtensions]
    },
    models,
    machines,
    bindings,
    fieldPolicies: {},
    readPolicies,
    decisionTables: compiledDecisionTables,
    adapterPlans: {
      httpRoutes,
      eventTriggers,
      ...(Object.keys(kafkaProducers).length > 0 ? { kafkaProducers } : {}),
      ...(kafkaConsumers.length > 0 ? { kafkaConsumers } : {}),
      persistence: persistencePlans,
      openapiCalls
    }
  };
}

function extractEntityFieldsFromResponse(
  operation: ReturnType<typeof resolveContractOperation>["operation"],
  aggModel: CompiledModelPlan,
  contract: ParsedOpenApiContract
): string[] {
  const resp = operation.responseSchema;
  if (!resp) return Object.keys(aggModel.fields);
  // For search responses { pageNumber, pageSize, totalCount, data: Order[] }
  if (resp["data"]?.type === "array" && resp["data"].items?.properties) {
    return Object.keys(resp["data"].items.properties).filter(
      (f) => f !== contract.affordanceField && f !== contract.versionField
    );
  }
  return Object.keys(resp).filter(
    (f) => f !== contract.affordanceField && f !== contract.versionField
  );
}

function compileNamedRule(
  ruleName: string,
  pool: JsonObj,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scope: ScopeModelsMap,
  requiredExtensions: Set<string>,
  sectionLabel: string,
  decisionTables?: Readonly<Record<string, CompiledDecisionTablePlan>>
): JsonLogicAst {
  if (!Object.hasOwn(pool, ruleName)) {
    throw new SkeletonCompileError(
      "UNKNOWN_RULE_REFERENCE",
      `Rule '${ruleName}' is not defined in ${sectionLabel}`,
      `${sectionLabel}.${ruleName}`
    );
  }
  return inlineAndTypecheckRule(
    pool[ruleName],
    libraries,
    scope,
    requiredExtensions,
    `${sectionLabel}.${ruleName}`,
    decisionTables
  ).ast;
}

function compileInvariantRefs(
  refs: readonly string[],
  pool: JsonObj,
  libraries: Readonly<Record<string, ValidatedRuleLibrary>>,
  scope: ScopeModelsMap,
  requiredExtensions: Set<string>,
  decisionTables?: Readonly<Record<string, CompiledDecisionTablePlan>>
): CompiledInvariant[] {
  return refs.map((invId) => {
    const rawInv = pool[invId] as JsonObj | undefined;
    if (!rawInv) {
      throw new SkeletonCompileError(
        "UNKNOWN_RULE_REFERENCE",
        `Invariant '${invId}' is not defined in rules.invariants`,
        `rules.invariants.${invId}`
      );
    }
    const inlined = inlineAndTypecheckRule(
      rawInv["assert"],
      libraries,
      scope,
      requiredExtensions,
      `rules.invariants.${invId}.assert`,
      decisionTables
    );
    return {
      id: invId,
      field: typeof rawInv["field"] === "string" ? rawInv["field"] : undefined,
      errorKey:
        typeof rawInv["errorKey"] === "string"
          ? rawInv["errorKey"]
          : (inlined.defaultErrorKey ?? `invariant.${invId}.failed`),
      assertAst: inlined.ast
    };
  });
}

function verifyBackendStateReachability(
  aggName: string,
  initial: string,
  states: Readonly<Record<string, CompiledStateNodePlan>>,
  createTransition?: CompiledTransitionPlan
): void {
  const initialSeeds = [
    initial,
    ...(createTransition?.decide
      ? Object.values(createTransition.decide.branches).map((b) => b.targetState)
      : [])
  ];
  const visited = new Set<string>(initialSeeds);
  const queue = [...visited];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const node = states[cur];
    if (!node) continue;
    for (const alw of node.alwaysTransitions ?? []) {
      if (!visited.has(alw.targetState)) {
        visited.add(alw.targetState);
        queue.push(alw.targetState);
      }
    }
    for (const trans of Object.values(node.transitions)) {
      const nextTargets = trans.decide
        ? Object.values(trans.decide.branches).map((b) => b.targetState)
        : [trans.targetState];
      for (const tgt of nextTargets) {
        if (!visited.has(tgt)) {
          visited.add(tgt);
          queue.push(tgt);
        }
      }
    }
  }
  // Note: In a backend aggregate, states like APPROVED may exist in the contract enum even before all transitions are added,
  // so only check states that themselves define outgoing transitions (non-final unreachable subgraphs)
  for (const [stName, node] of Object.entries(states)) {
    if (!visited.has(stName) && !node.final && Object.keys(node.transitions).length > 0) {
      throw new SkeletonCompileError(
        "UNREACHABLE_STATE",
        `Non-final state '${stName}' in aggregate '${aggName}' is unreachable from '${initial}'`,
        `domain.aggregates.${aggName}.stateMachine.states.${stName}`
      );
    }
  }
}

function compileStorageTablePlan(
  modelId: string,
  fields: Readonly<Record<string, CompiledFieldDescriptor>>,
  persistRaw: JsonObj,
  requiredExtensions: Set<string>,
  virtualHydratedFields?: ReadonlySet<string>
): StorageTablePlan {
  const table = String(persistRaw["table"] ?? camelToSnakeCase(modelId));
  const camelToSnake = persistRaw["camelToSnake"] !== false;
  const optimisticLockColumn =
    typeof persistRaw["optimisticLockColumn"] === "string"
      ? persistRaw["optimisticLockColumn"]
      : "version";
  const auditColumns = persistRaw["auditColumns"] !== false;
  const auditTrail = persistRaw["auditTrail"] !== false;
  const idStrategy =
    (persistRaw["idStrategy"] as "uuidv7" | "uuidv4" | "assigned" | undefined) ?? "uuidv7";
  const jsonSet = new Set(
    Array.isArray(persistRaw["jsonbColumns"])
      ? (persistRaw["jsonbColumns"] as readonly string[])
      : []
  );
  const rawChildTables = (persistRaw["childTables"] as JsonObj | undefined) ?? {};
  const rawFlatten = (persistRaw["flatten"] as JsonObj | undefined) ?? {};
  const rawDelta = persistRaw["delta"] as JsonObj | undefined;
  const deltaRenames = (rawDelta?.["rename"] as JsonObj | undefined) ?? {};
  const excluded = new Set(
    Array.isArray(rawDelta?.["exclude"]) ? (rawDelta["exclude"] as readonly string[]) : []
  );

  const columns: StorageColumnPlan[] = [];
  const columnByDomainField: Record<string, StorageColumnPlan> = {};

  for (const [srcPath, colName] of Object.entries(rawFlatten)) {
    const pathParts = srcPath.split(".");
    let leafDesc: CompiledFieldDescriptor | undefined = fields[pathParts[0]!];
    for (let i = 1; i < pathParts.length; i++) {
      leafDesc = leafDesc?.properties?.[pathParts[i]!];
    }
    const flatKind: StorageColumnPlan["sqlKind"] =
      leafDesc?.type === "integer" || leafDesc?.type === "boolean"
        ? "INTEGER"
        : leafDesc?.type === "number"
          ? "REAL"
          : "TEXT";
    const col: StorageColumnPlan = {
      domainField: srcPath,
      columnName: String(colName),
      sqlKind: flatKind,
      sourcePath: srcPath
    };
    columns.push(col);
    columnByDomainField[srcPath] = col;
  }

  const flattenedRoots = new Set(
    Object.keys(rawFlatten)
      .filter((p) => p.includes("."))
      .map((p) => p.split(".")[0]!)
  );

  for (const [fieldName, desc] of Object.entries(fields)) {
    if (
      excluded.has(fieldName) ||
      Object.hasOwn(rawChildTables, fieldName) ||
      virtualHydratedFields?.has(fieldName)
    ) {
      continue;
    }
    // If all sub-properties of an object field were explicitly flattened, skip duplicate JSON column unless in jsonbColumns
    if (
      desc.type === "object" &&
      flattenedRoots.has(fieldName) &&
      !jsonSet.has(fieldName) &&
      desc.properties &&
      Object.keys(desc.properties).every((sub) => Object.hasOwn(rawFlatten, `${fieldName}.${sub}`))
    ) {
      continue;
    }
    const explicitCol = typeof deltaRenames[fieldName] === "string"
      ? (deltaRenames[fieldName] as string)
      : undefined;
    const columnName = explicitCol ?? (camelToSnake ? camelToSnakeCase(fieldName) : fieldName);
    const isJson = jsonSet.has(fieldName) || desc.type === "array" || desc.type === "object";
    const sqlKind: StorageColumnPlan["sqlKind"] = isJson
      ? "JSON"
      : desc.type === "integer" || desc.type === "boolean"
        ? "INTEGER"
        : desc.type === "number"
          ? "REAL"
          : "TEXT";

    const col: StorageColumnPlan = {
      domainField: fieldName,
      columnName,
      sqlKind,
      sourcePath: fieldName
    };
    columns.push(col);
    columnByDomainField[fieldName] = col;
  }

  const childTables = Object.entries(rawChildTables).map(([domainField, ctRawVal]) => {
    const fieldDesc = fields[domainField];
    if (!fieldDesc || fieldDesc.type !== "array") {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `childTables.${domainField} on '${modelId}' must reference an array field on the aggregate`,
        `outbound.persistence.${modelId}.childTables.${domainField}`
      );
    }
    const ctRaw = ctRawVal as JsonObj;
    const itemProps = fieldDesc.items?.properties ?? {};
    const ctDeltaRaw = ctRaw["delta"] as JsonObj | undefined;
    const ctRenames = (ctDeltaRaw?.["rename"] as JsonObj | undefined) ?? {};
    const ctExcluded = new Set(
      Array.isArray(ctDeltaRaw?.["exclude"]) ? (ctDeltaRaw["exclude"] as readonly string[]) : []
    );
    const childCols: StorageColumnPlan[] = [];
    const booleanFields: string[] = [];

    for (const [itemField, itemDesc] of Object.entries(itemProps)) {
      if (ctExcluded.has(itemField)) continue;
      if (itemDesc.type === "boolean") booleanFields.push(itemField);
      const colName =
        typeof ctRenames[itemField] === "string"
          ? String(ctRenames[itemField])
          : camelToSnake
            ? camelToSnakeCase(itemField)
            : itemField;
      const sqlKind: StorageColumnPlan["sqlKind"] =
        itemDesc.type === "array" || itemDesc.type === "object"
          ? "JSON"
          : itemDesc.type === "integer" || itemDesc.type === "boolean"
            ? "INTEGER"
            : itemDesc.type === "number"
              ? "REAL"
              : "TEXT";
      childCols.push({
        domainField: itemField,
        columnName: colName,
        sqlKind,
        sourcePath: itemField
      });
    }

    return {
      domainField,
      table: String(ctRaw["table"]),
      foreignKey: String(ctRaw["foreignKey"]),
      columns: childCols,
      booleanFields,
      delta: compilePortDeltaPlan(
        Object.keys(itemProps),
        ctDeltaRaw,
        requiredExtensions
      )
    };
  });

  const customAdapter =
    typeof persistRaw["customAdapter"] === "string" ? persistRaw["customAdapter"] : undefined;
  if (customAdapter) requiredExtensions.add(customAdapter);

  const tenantField =
    typeof persistRaw["tenantField"] === "string" ? persistRaw["tenantField"] : undefined;

  return {
    modelId,
    table,
    idColumn: columnByDomainField["id"]?.columnName ?? "id",
    tenantField,
    tenantColumn: tenantField ? columnByDomainField[tenantField]?.columnName : undefined,
    idStrategy,
    optimisticLockColumn,
    auditColumns,
    auditTrail,
    columns,
    columnByDomainField,
    jsonColumns: columns.filter((c) => c.sqlKind === "JSON").map((c) => c.domainField),
    childTables,
    customAdapter
  };
}

export function parseIsoDurationToMs(iso: string, location: string): number {
  const match =
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso.trim());
  if (!match) {
    throw new SkeletonCompileError(
      "INVALID_TIMER_DURATION",
      `Invalid ISO-8601 duration '${iso}' (expected e.g. 'PT30S', 'PT15M', 'PT24H', 'P2D')`,
      location
    );
  }
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const totalMs = Math.round(((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000);
  if (!Number.isFinite(totalMs) || totalMs <= 0) {
    throw new SkeletonCompileError(
      "INVALID_TIMER_DURATION",
      `Timer duration '${iso}' must be greater than 0ms`,
      location
    );
  }
  return totalMs;
}
