import type {
  ApplicationSkeleton,
  CompiledAlwaysTransitionPlan,
  CompiledBindingPlan,
  CompiledContextLoadPlan,
  CompiledDecisionBranchPlan,
  CompiledDecisionTablePlan,
  CompiledDocumentGenerationPlan,
  CompiledDocumentTemplatePlan,
  CompiledEffectPlan,
  CompiledEventTriggerPlan,
  CompiledExternalCallPlan,
  CompiledFieldDescriptor,
  CompiledHttpDocumentBindingPlan,
  CompiledHttpRoutePlan,
  CompiledInvariant,
  CompiledKafkaInboundPlan,
  CompiledKafkaOutboundPlan,
  CompiledMachinePlan,
  CompiledModelPlan,
  CompiledReadPolicyPlan,
  CompiledRowPolicyBranchPlan,
  CompiledRowPolicyPlan,
  CompiledRowPolicyPredicatePlan,
  CompiledStateNodePlan,
  CompiledTimerPlan,
  CompiledTransitionDecidePlan,
  CompiledTransitionPlan,
  HttpCallPlan,
  JsonLogicAst,
  JsonObj,
  StorageColumnPlan,
  StorageHierarchyPlan,
  StorageRelationJoinPlan,
  StorageTablePlan,
  StorageTemporalPlan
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
  const rowPolicies: Record<string, CompiledRowPolicyPlan> = {};
  const httpRoutes: CompiledHttpRoutePlan[] = [];
  const httpDocumentRoutes: CompiledHttpDocumentBindingPlan[] = [];
  const documentTemplates: Record<string, CompiledDocumentTemplatePlan> = {};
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
  const rawRowPolicies = (rawRules["rowPolicies"] as JsonObj | undefined) ?? {};
  const rawDecisionTables = (rawRules["decisionTables"] as JsonObj | undefined) ?? {};
  const compiledDecisionTables: Record<string, CompiledDecisionTablePlan> = {};
  const rawInboundSection = (raw["inbound"] as JsonObj | undefined) ?? {};
  const rawInbound = (rawInboundSection["openapiBindings"] as JsonObj | undefined) ?? {};
  const rawDocumentBindings = (rawInboundSection["documentBindings"] as JsonObj | undefined) ?? {};
  const rawEventBindings = (rawInboundSection["eventBindings"] as JsonObj | undefined) ?? {};
  const rawMessageBindings = (rawInboundSection["messageBindings"] as JsonObj | undefined) ?? {};
  const rawOutbound = (raw["outbound"] as JsonObj | undefined) ?? {};
  const rawPersistence = (rawOutbound["persistence"] as JsonObj | undefined) ?? {};
  const rawOutbox = (rawOutbound["outboxEvents"] as JsonObj | undefined) ?? {};
  const rawExtPorts = (rawOutbound["externalPorts"] as JsonObj | undefined) ?? {};
  const rawDocTemplates = (rawOutbound["documentTemplates"] as JsonObj | undefined) ?? {};

  const rawDocTemplateDeltaByTpl = new Map<string, JsonObj | undefined>();
  for (const [tplId, tplVal] of Object.entries(rawDocTemplates)) {
    const tplObj = tplVal as JsonObj;
    const mimeType = String(tplObj["mimeType"] ?? "application/pdf").trim();
    const filenamePattern = String(tplObj["filenamePattern"] ?? `${tplId}-{{id}}.pdf`).trim();
    const wormLock = tplObj["wormLock"] !== false;
    const portId = `docgen.${tplId}`;
    const rawWp =
      tplObj["workbookPatch"] && typeof tplObj["workbookPatch"] === "object" && !Array.isArray(tplObj["workbookPatch"])
        ? (tplObj["workbookPatch"] as JsonObj)
        : undefined;
    if (rawWp && (typeof rawWp["sheetsFrom"] !== "string" || !rawWp["sheetsFrom"].trim())) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `outbound.documentTemplates.${tplId}.workbookPatch requires a non-empty 'sheetsFrom' path`,
        `outbound.documentTemplates.${tplId}.workbookPatch.sheetsFrom`
      );
    }
    documentTemplates[tplId] = {
      templateId: tplId,
      portId,
      mimeType,
      filenamePattern,
      wormLock,
      ...(typeof tplObj["format"] === "string" ? { format: tplObj["format"] } : {}),
      ...(tplObj["utf8Bom"] === true ? { utf8Bom: true } : {}),
      ...(typeof tplObj["contentFrom"] === "string" ? { contentFrom: tplObj["contentFrom"].trim() } : {}),
      ...(typeof tplObj["template"] === "string" ? { templateBody: tplObj["template"] } : {}),
      ...(tplObj["doc"] && typeof tplObj["doc"] === "object" && !Array.isArray(tplObj["doc"])
        ? { docDefinition: tplObj["doc"] as JsonObj }
        : {}),
      ...(tplObj["theme"] && typeof tplObj["theme"] === "object" && !Array.isArray(tplObj["theme"])
        ? { docTheme: tplObj["theme"] as JsonObj }
        : {}),
      ...(typeof tplObj["assetBaseDir"] === "string" ? { assetBaseDir: tplObj["assetBaseDir"] } : {}),
      ...(rawWp
        ? {
            workbookPatch: {
              ...(typeof rawWp["templateBase64"] === "string"
                ? { templateBase64: rawWp["templateBase64"] }
                : {}),
              sheetsFrom: String(rawWp["sheetsFrom"]).trim(),
              ...(typeof rawWp["forceCellsFrom"] === "string"
                ? { forceCellsFrom: rawWp["forceCellsFrom"].trim() }
                : {}),
              unlockedOnly: rawWp["unlockedOnly"] === true,
              forbidFormulaOverwrite: rawWp["forbidFormulaOverwrite"] !== false,
              fullCalcOnLoad: rawWp["fullCalcOnLoad"] !== false,
              formulaSafeStrings: rawWp["formulaSafeStrings"] !== false
            }
          }
        : {})
    };
    rawDocTemplateDeltaByTpl.set(tplId, tplObj["delta"] as JsonObj | undefined);
  }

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
  const rawRelationsByModel: Record<string, JsonObj> = {};
  const rawHierarchyByModel: Record<string, { readonly parentField: string }> = {};
  const rawTemporalByModel: Record<
    string,
    {
      readonly keyField: string;
      readonly validFromField: string;
      readonly validToField: string;
    }
  > = {};
  const pendingReplicaSpecs: Array<{
    readonly refName: string;
    readonly refLoc: string;
    readonly kr: JsonObj;
    readonly openApiRefFields?: Readonly<Record<string, CompiledFieldDescriptor>>;
    readonly wireMessageModelId?: string;
    readonly refTenantField?: string;
  }> = [];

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

    if (refRaw["hierarchy"] && typeof refRaw["hierarchy"] === "object") {
      const hObj = refRaw["hierarchy"] as JsonObj;
      const parentField = String(hObj["parentField"] ?? "").trim();
      if (!parentField || !Object.hasOwn(foldedRefFields, parentField)) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${refLoc}.hierarchy.parentField '${parentField}' does not exist on referenceModel '${refName}'`,
          `${refLoc}.hierarchy.parentField`
        );
      }
      rawHierarchyByModel[refName] = { parentField };
    }

    if (refRaw["temporal"] && typeof refRaw["temporal"] === "object") {
      const tObj = refRaw["temporal"] as JsonObj;
      const keyField = String(tObj["keyField"] ?? "").trim();
      const validFromField = String(tObj["validFromField"] ?? "").trim();
      const validToField = String(tObj["validToField"] ?? "").trim();
      for (const [propName, fVal] of [
        ["keyField", keyField],
        ["validFromField", validFromField],
        ["validToField", validToField]
      ] as const) {
        if (!fVal || !Object.hasOwn(foldedRefFields, fVal)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${refLoc}.temporal.${propName} '${fVal}' does not exist on referenceModel '${refName}'`,
            `${refLoc}.temporal.${propName}`
          );
        }
      }
      rawTemporalByModel[refName] = { keyField, validFromField, validToField };
    }

    if (refRaw["relations"] && typeof refRaw["relations"] === "object") {
      rawRelationsByModel[refName] = refRaw["relations"] as JsonObj;
    }

    preFoldedAggFields[refName] = foldedRefFields;
    if (kr) {
      pendingReplicaSpecs.push({
        refName,
        refLoc,
        kr,
        openApiRefFields,
        wireMessageModelId,
        refTenantField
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
    if (aggRaw["relations"] && typeof aggRaw["relations"] === "object") {
      rawRelationsByModel[aggName] = aggRaw["relations"] as JsonObj;
    }
    preFoldedAggFields[aggName] = folded;
  }

  // Helper to resolve 1-hop or multi-hop field descriptor across relations (e.g. "displayName" or "team.orgUnit.name")
  const resolveMultiHopHydrateTargetDesc = (
    startTargetModelId: string,
    srcPath: string,
    loc: string
  ): CompiledFieldDescriptor => {
    const parts = srcPath.split(".");
    let curModelId = startTargetModelId;
    const visited = new Set<string>([startTargetModelId]);

    for (let i = 0; i < parts.length - 1; i++) {
      const hopRelName = parts[i]!;
      const curRels = rawRelationsByModel[curModelId];
      const hopRelObj = curRels?.[hopRelName] as JsonObj | undefined;
      if (!hopRelObj) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${loc} references unknown nested relation '${hopRelName}' on model '${curModelId}' (in path '${srcPath}')`,
          loc
        );
      }
      const nextModelId = String(hopRelObj["targetModel"] ?? "");
      if (!preFoldedAggFields[nextModelId]) {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `${loc} nested relation '${hopRelName}' targets unknown model '${nextModelId}'`,
          loc
        );
      }
      if (visited.has(nextModelId)) {
        throw new SkeletonCompileError(
          "DERIVATION_CYCLE",
          `Cyclic multi-hop relation detected along '${srcPath}' involving model '${nextModelId}'`,
          loc
        );
      }
      visited.add(nextModelId);
      curModelId = nextModelId;
    }

    const leafField = parts[parts.length - 1]!;
    const leafDesc = preFoldedAggFields[curModelId]?.[leafField];
    if (!leafDesc) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `${loc} references unknown field '${leafField}' on '${curModelId}' (path '${srcPath}')`,
        loc
      );
    }
    return leafDesc;
  };

  // Validate relations (1-hop & multi-hop, incl. cycle check) on both referenceModels and aggregates & synthesize read-only hydrated fields
  const verifyRelationAcyclicity = (
    currentModelId: string,
    chain: readonly string[],
    loc: string
  ): void => {
    const rels = rawRelationsByModel[currentModelId];
    if (!rels) return;
    for (const [rName, rVal] of Object.entries(rels)) {
      const nextModel = String((rVal as JsonObj)["targetModel"] ?? "");
      if (chain.includes(nextModel)) {
        throw new SkeletonCompileError(
          "DERIVATION_CYCLE",
          `Cyclic relation chain '${[...chain, nextModel].join(" -> ")}' detected via '${currentModelId}.relations.${rName}' (use 'hierarchy.parentField' for recursive self-trees)`,
          loc
        );
      }
      if (rawRelationsByModel[nextModel]) {
        verifyRelationAcyclicity(nextModel, [...chain, nextModel], loc);
      }
    }
  };

  for (const [ownerModelId, rawRelations] of Object.entries(rawRelationsByModel)) {
    const isRefModel = Object.hasOwn(rawReferenceModels, ownerModelId);
    const baseLoc = isRefModel
      ? `referenceModels.${ownerModelId}`
      : `domain.aggregates.${ownerModelId}`;
    const ownerFields = preFoldedAggFields[ownerModelId]!;
    const virtualSet = new Set<string>();

    verifyRelationAcyclicity(ownerModelId, [ownerModelId], `${baseLoc}.relations`);

    for (const [relName, relVal] of Object.entries(rawRelations)) {
      const relObj = relVal as JsonObj;
      const relLoc = `${baseLoc}.relations.${relName}`;
      const localField = String(relObj["localField"] ?? "");
      if (!Object.hasOwn(ownerFields, localField)) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${relLoc}.localField '${localField}' does not exist on '${ownerModelId}'`,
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
      if (typeof relObj["targetField"] === "string") {
        const tf = relObj["targetField"];
        if (!Object.hasOwn(targetFields, tf)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${relLoc}.targetField '${tf}' does not exist on '${targetModelId}'`,
            `${relLoc}.targetField`
          );
        }
      }
      if (typeof relObj["effectiveAtField"] === "string") {
        const effField = relObj["effectiveAtField"];
        if (!Object.hasOwn(ownerFields, effField)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${relLoc}.effectiveAtField '${effField}' does not exist on '${ownerModelId}'`,
            `${relLoc}.effectiveAtField`
          );
        }
      }
      const rawHydrate = (relObj["hydrateFields"] as JsonObj | undefined) ?? {};
      for (const [srcPath, dstAliasVal] of Object.entries(rawHydrate)) {
        const srcDesc = resolveMultiHopHydrateTargetDesc(
          targetModelId,
          srcPath,
          `${relLoc}.hydrateFields.${srcPath}`
        );
        const dstAlias = String(dstAliasVal);
        virtualSet.add(dstAlias);
        ownerFields[dstAlias] = {
          ...srcDesc,
          name: dstAlias,
          required: false,
          readOnly: true,
          writeOnly: false
        };
      }
    }
    if (virtualSet.size > 0) {
      virtualHydratedFieldsByAgg.set(ownerModelId, virtualSet);
    }
  }

  // Finalize referenceModels models, persistencePlans (with hierarchy, temporal & indexes), replica bindings & Kafka consumers
  for (const refName of Object.keys(rawReferenceModels)) {
    const foldedRefFields = preFoldedAggFields[refName]!;
    const refSensitive = collectSensitiveFieldPaths(foldedRefFields);
    models[refName] = {
      id: refName,
      ephemeral: false,
      fields: foldedRefFields,
      derivations: {},
      derivationOrder: [],
      ...(refSensitive.length > 0 ? { sensitiveFields: refSensitive } : {})
    };
  }

  for (const spec of pendingReplicaSpecs) {
    const { refName, refLoc, kr, openApiRefFields, wireMessageModelId, refTenantField } = spec;
    const foldedRefFields = preFoldedAggFields[refName]!;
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
      requiredExtensions,
      virtualHydratedFieldsByAgg.get(refName)
    );

    const rawIndexes = (kr["indexes"] as readonly string[] | undefined) ?? [];
    const indexCols: string[] = [];
    const addIndexCol = (colName: string | undefined): void => {
      if (colName && !indexCols.includes(colName)) {
        indexCols.push(colName);
      }
    };

    for (const idxField of rawIndexes) {
      const colPlan = baseReplicaPlan.columnByDomainField[idxField];
      if (!colPlan) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${krLoc}.indexes references unknown field '${idxField}' on referenceModel '${refName}'`,
          `${krLoc}.indexes`
        );
      }
      addIndexCol(colPlan.columnName);
    }

    let hierarchyPlan: StorageHierarchyPlan | undefined;
    const rawH = rawHierarchyByModel[refName];
    if (rawH) {
      const parentCol = baseReplicaPlan.columnByDomainField[rawH.parentField];
      if (!parentCol) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${refLoc}.hierarchy.parentField '${rawH.parentField}' is not persisted as a column on '${refName}'`,
          `${refLoc}.hierarchy.parentField`
        );
      }
      hierarchyPlan = {
        parentField: rawH.parentField,
        parentColumn: parentCol.columnName
      };
      addIndexCol(parentCol.columnName);
    }

    let temporalPlan: StorageTemporalPlan | undefined;
    const rawT = rawTemporalByModel[refName];
    if (rawT) {
      const keyCol = baseReplicaPlan.columnByDomainField[rawT.keyField];
      const vfCol = baseReplicaPlan.columnByDomainField[rawT.validFromField];
      const vtCol = baseReplicaPlan.columnByDomainField[rawT.validToField];
      if (!keyCol || !vfCol || !vtCol) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${refLoc}.temporal fields must be persisted columns on '${refName}'`,
          `${refLoc}.temporal`
        );
      }
      temporalPlan = {
        keyField: rawT.keyField,
        keyColumn: keyCol.columnName,
        validFromField: rawT.validFromField,
        validFromColumn: vfCol.columnName,
        validToField: rawT.validToField,
        validToColumn: vtCol.columnName
      };
      addIndexCol(keyCol.columnName);
      addIndexCol(vfCol.columnName);
    }

    let monotonicVersionField: string | undefined;
    let monotonicVersionColumn: string | undefined;
    if (typeof kr["versionField"] === "string") {
      monotonicVersionField = kr["versionField"].trim();
      const mvCol = baseReplicaPlan.columnByDomainField[monotonicVersionField];
      if (!mvCol) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${krLoc}.versionField '${monotonicVersionField}' does not exist as a persisted column on '${refName}'`,
          `${krLoc}.versionField`
        );
      }
      monotonicVersionColumn = mvCol.columnName;
    }

    persistencePlans[refName] = {
      ...baseReplicaPlan,
      isReadOnlyReplica: true,
      ...(monotonicVersionField && monotonicVersionColumn
        ? { monotonicVersionField, monotonicVersionColumn }
        : {}),
      ...(hierarchyPlan ? { hierarchy: hierarchyPlan } : {}),
      ...(temporalPlan ? { temporal: temporalPlan } : {}),
      ...(indexCols.length > 0 ? { indexes: indexCols } : {})
    };

    const physicalRefFieldNames = Object.keys(foldedRefFields).filter(
      (f) => !virtualHydratedFieldsByAgg.get(refName)?.has(f)
    );
    const upsertBindingId = `replica.upsert::${refName}`;
    const deleteBindingId = `replica.delete::${refName}`;
    const replicaReqDelta = compilePortDeltaPlan(
      physicalRefFieldNames,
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
      isReplicaBootstrapRequired: kr["readinessGate"] !== false,
      ...(wireMessageModelId ? { messageModelId: wireMessageModelId } : {}),
      targetIdPath: keyFrom,
      deadLetterTopic:
        typeof kr["deadLetterTopic"] === "string" ? kr["deadLetterTopic"] : `${topic}.DLT`
    });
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
        const cSpecObj = (cSpecVal as JsonObj | undefined) ?? {};
        const isMany = cSpecObj["many"] === true;
        const isReq = isMany ? cSpecObj["required"] === true : cSpecObj["required"] !== false;
        aggLevelContextScope[cAlias] = isMany
          ? {
              name: cAlias,
              type: "array",
              required: isReq,
              readOnly: true,
              writeOnly: false,
              items: {
                name: `${cAlias}[]`,
                type: "object",
                required: true,
                readOnly: true,
                writeOnly: false,
                properties: targetF
              }
            }
          : {
              name: cAlias,
              type: "object",
              required: isReq,
              readOnly: true,
              writeOnly: false,
              properties: targetF
            };
      }
    };
    collectLoadCtxPreview(
      aggRaw["loadContext"] as JsonObj | undefined,
      `domain.aggregates.${aggName}`
    );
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

    const compileDocumentGenerations = (
      rawGen: JsonObj | undefined,
      loc: string
    ): CompiledDocumentGenerationPlan[] => {
      if (!rawGen) return [];
      const virtualSet = virtualHydratedFieldsByAgg.get(aggName);
      const out: CompiledDocumentGenerationPlan[] = [];

      for (const [targetField, tplNameVal] of Object.entries(rawGen)) {
        const fieldDesc = aggFields[targetField];
        if (!fieldDesc) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${loc}.generateDocuments target '${targetField}' does not exist on aggregate '${aggName}'`,
            `${loc}.generateDocuments.${targetField}`
          );
        }
        if (virtualSet?.has(targetField)) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `${loc}.generateDocuments target '${targetField}' cannot be a virtual relation field`,
            `${loc}.generateDocuments.${targetField}`
          );
        }
        if (fieldDesc.type !== "object" && fieldDesc.type !== "array") {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `${loc}.generateDocuments target '${targetField}' must be an object (DocumentRef) or array (DocumentRef[]), got '${fieldDesc.type}'`,
            `${loc}.generateDocuments.${targetField}`
          );
        }
        const tplId = String(tplNameVal ?? "").trim();
        const tplPlan = documentTemplates[tplId];
        if (!tplPlan) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `${loc}.generateDocuments.${targetField} references unknown documentTemplate '${tplId}' (declare under outbound.documentTemplates)`,
            `${loc}.generateDocuments.${targetField}`
          );
        }
        requiredEffectPorts.add(tplPlan.portId);
        out.push({
          targetField,
          isArrayTarget: fieldDesc.type === "array",
          templateId: tplPlan.templateId,
          portId: tplPlan.portId,
          mimeType: tplPlan.mimeType,
          filenamePattern: tplPlan.filenamePattern,
          wormLock: tplPlan.wormLock,
          delta: compilePortDeltaPlan(
            Object.keys(aggFields),
            rawDocTemplateDeltaByTpl.get(tplId),
            requiredExtensions
          )
        });
      }
      return out;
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

      const resolveSourceExpr = (
        expr: string,
        propLoc: string
      ): { readonly root: "command" | "entity"; readonly path: string } => {
        if (expr.startsWith("command.")) {
          const p = expr.slice("command.".length);
          const rootKey = p.split(".")[0]!;
          if (!cmdFieldsMap || !Object.hasOwn(cmdFieldsMap, rootKey)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `${propLoc} '${expr}' does not exist on command model`,
              propLoc
            );
          }
          return { root: "command", path: p };
        }
        if (expr.startsWith("entity.") || expr.startsWith(`${aggName}.`)) {
          const p = expr.startsWith("entity.")
            ? expr.slice("entity.".length)
            : expr.slice(aggName.length + 1);
          const rootKey = p.split(".")[0]!;
          if (!Object.hasOwn(aggFields, rootKey)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `${propLoc} '${expr}' does not exist on aggregate '${aggName}'`,
              propLoc
            );
          }
          return { root: "entity", path: p };
        }
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${propLoc} '${expr}' must start with 'command.' or 'entity.'`,
          propLoc
        );
      };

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
        const resolvedIdSrc = resolveSourceExpr(idFrom, `${entryLoc}.idFrom`);
        const idSourceRoot = resolvedIdSrc.root;
        const idSourcePath = resolvedIdSrc.path;

        const targetTemporal = rawTemporalByModel[targetModelId];
        let matchField: string | undefined;
        if (typeof entry["keyField"] === "string") {
          matchField = entry["keyField"].trim();
          if (!Object.hasOwn(targetFields, matchField)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `loadContext.${alias}.keyField '${matchField}' does not exist on '${targetModelId}'`,
              `${entryLoc}.keyField`
            );
          }
        } else if (targetTemporal) {
          matchField = targetTemporal.keyField;
        }

        const many = entry["many"] === true;
        const extraWhere: {
          readonly targetField: string;
          readonly sourceRoot: "command" | "entity" | "literal";
          readonly sourcePathOrValue: unknown;
        }[] = [];
        if (entry["where"] && typeof entry["where"] === "object" && !Array.isArray(entry["where"])) {
          for (const [wField, wVal] of Object.entries(entry["where"] as JsonObj)) {
            if (!Object.hasOwn(targetFields, wField)) {
              throw new SkeletonCompileError(
                "UNKNOWN_VAR_PATH",
                `loadContext.${alias}.where field '${wField}' does not exist on '${targetModelId}'`,
                `${entryLoc}.where.${wField}`
              );
            }
            if (
              typeof wVal === "string" &&
              (wVal.startsWith("command.") || wVal.startsWith("entity.") || wVal.startsWith(`${aggName}.`))
            ) {
              const wSrc = resolveSourceExpr(wVal, `${entryLoc}.where.${wField}`);
              extraWhere.push({
                targetField: wField,
                sourceRoot: wSrc.root,
                sourcePathOrValue: wSrc.path
              });
            } else {
              extraWhere.push({
                targetField: wField,
                sourceRoot: "literal",
                sourcePathOrValue: wVal
              });
            }
          }
        }

        let asOfSource: CompiledContextLoadPlan["asOfSource"];
        if (typeof entry["asOfFrom"] === "string") {
          const rawAsOf = entry["asOfFrom"].trim();
          if (rawAsOf === "now") {
            asOfSource = { kind: "now" };
          } else {
            const asOfSrc = resolveSourceExpr(rawAsOf, `${entryLoc}.asOfFrom`);
            asOfSource = { kind: asOfSrc.root, path: asOfSrc.path };
          }
        } else if (targetTemporal) {
          asOfSource = { kind: "now" };
        }

        const required = many ? entry["required"] === true : entry["required"] !== false;
        plans.push({
          alias,
          modelId: targetModelId,
          idSourceRoot,
          idSourcePath,
          ...(matchField ? { matchField } : {}),
          ...(many ? { many: true } : {}),
          ...(extraWhere.length > 0 ? { extraWhere } : {}),
          ...(targetTemporal
            ? {
                temporalValidFromField: targetTemporal.validFromField,
                temporalValidToField: targetTemporal.validToField
              }
            : {}),
          ...(asOfSource ? { asOfSource } : {}),
          required
        });
        contextScopeFields[alias] = many
          ? {
              name: alias,
              type: "array",
              required,
              readOnly: true,
              writeOnly: false,
              items: {
                name: `${alias}[]`,
                type: "object",
                required: true,
                readOnly: true,
                writeOnly: false,
                properties: targetFields
              }
            }
          : {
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

    const compileCaptureSnapshot = (
      rawSnapshot: JsonObj | undefined,
      contextScopeFields: Readonly<Record<string, CompiledFieldDescriptor>>,
      loc: string
    ): Record<string, JsonLogicAst> => {
      const out: Record<string, JsonLogicAst> = {};
      if (!rawSnapshot) return out;
      const virtualSet = virtualHydratedFieldsByAgg.get(aggName);

      for (const [dstField, rawSrcVal] of Object.entries(rawSnapshot)) {
        if (!Object.hasOwn(aggFields, dstField)) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${loc}.captureSnapshot target '${dstField}' does not exist on aggregate '${aggName}'`,
            `${loc}.captureSnapshot.${dstField}`
          );
        }
        if (virtualSet?.has(dstField)) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `${loc}.captureSnapshot target '${dstField}' is a virtual relation hydrateFields alias; declare a persisted aggregate field to freeze a snapshot`,
            `${loc}.captureSnapshot.${dstField}`
          );
        }
        const rawSrc = String(rawSrcVal ?? "").trim();
        const normalized = rawSrc.startsWith("context.")
          ? rawSrc.slice("context.".length)
          : rawSrc;
        const dotIdx = normalized.indexOf(".");
        if (dotIdx <= 0) {
          if (!contextScopeFields[normalized]) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `${loc}.captureSnapshot.${dstField} references unloaded context alias '${normalized}' (declare '${normalized}' in loadContext)`,
              `${loc}.captureSnapshot.${dstField}`
            );
          }
          out[dstField] = { var: `context.${normalized}` };
          continue;
        }
        const ctxAlias = normalized.slice(0, dotIdx);
        const subPath = normalized.slice(dotIdx + 1);
        const ctxDesc = contextScopeFields[ctxAlias];
        if (!ctxDesc?.properties) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${loc}.captureSnapshot.${dstField} references unloaded context alias '${ctxAlias}' (declare '${ctxAlias}' in loadContext)`,
            `${loc}.captureSnapshot.${dstField}`
          );
        }
        const pathParts = subPath.split(".");
        let curDesc: CompiledFieldDescriptor | undefined = ctxDesc.properties[pathParts[0]!];
        for (let i = 1; i < pathParts.length; i++) {
          curDesc = curDesc?.properties?.[pathParts[i]!];
        }
        if (!curDesc) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${loc}.captureSnapshot.${dstField} references unknown field '${subPath}' on context '${ctxAlias}'`,
            `${loc}.captureSnapshot.${dstField}`
          );
        }
        out[dstField] = { var: `context.${ctxAlias}.${subPath}` };
      }
      return out;
    };

    const aggDefaultCtx = compileContextLoads(
      aggRaw["loadContext"] as JsonObj | undefined,
      undefined,
      `domain.aggregates.${aggName}`
    );
    if (aggDefaultCtx.plans.length > 0 && models[aggName]) {
      models[aggName] = {
        ...models[aggName]!,
        contextLoads: aggDefaultCtx.plans
      };
    }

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
        const payloadFrom =
          typeof obxSpec["payloadFrom"] === "string" && obxSpec["payloadFrom"].trim().length > 0
            ? obxSpec["payloadFrom"].trim()
            : undefined;
        let sourceFieldsForProof: Readonly<Record<string, CompiledFieldDescriptor>> | undefined =
          aggFields;
        if (payloadFrom) {
          const pfRoot = payloadFrom.split(".")[0]!;
          if (!Object.hasOwn(aggFields, pfRoot)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `outboxEvents.${emitEventName}.payloadFrom '${payloadFrom}' does not exist on aggregate '${aggName}'`,
              loc
            );
          }
          sourceFieldsForProof = aggFields[pfRoot]?.properties;
        }

        const targetFieldNames = msgModel ? Object.keys(msgModel.fields) : Object.keys(aggFields);
        const delta = compilePortDeltaPlan(
          targetFieldNames,
          obxSpec["delta"] as JsonObj | undefined,
          requiredExtensions
        );

        // Compile-time OpenAPI Message Producer Contract Proof!
        if (msgModel && !includeDiff && !delta.customMapper && sourceFieldsForProof) {
          const reverseRenamedTargets = new Set<string>();
          for (const [srcPath, dstPath] of Object.entries(delta.renames)) {
            const srcRoot = srcPath.split(".")[0]!;
            const dstRoot = dstPath.split(".")[0]!;
            if (!Object.hasOwn(sourceFieldsForProof, srcRoot)) {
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
              (Object.hasOwn(sourceFieldsForProof, reqName) ||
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
            ...(payloadFrom ? { payloadFrom } : {}),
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

          const brComputed: Record<string, JsonLogicAst> = {
            ...compileCaptureSnapshot(
              brRaw["captureSnapshot"] as JsonObj | undefined,
              (stepScope["context"] as Readonly<Record<string, CompiledFieldDescriptor>> | undefined) ?? {},
              `${loc}.branches.${outcomeKey}`
            )
          };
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

          const brDocGens = compileDocumentGenerations(
            brRaw["generateDocuments"] as JsonObj | undefined,
            `${loc}.branches.${outcomeKey}`
          );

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
            ...(brDocGens.length > 0 ? { documentGenerations: brDocGens } : {}),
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
        const mergedCreateLoadCtx: JsonObj | undefined =
          aggRaw["loadContext"] || cc["loadContext"]
            ? {
                ...((aggRaw["loadContext"] as JsonObj | undefined) ?? {}),
                ...((cc["loadContext"] as JsonObj | undefined) ?? {})
              }
            : undefined;
        const compiledCreateCtx = compileContextLoads(
          mergedCreateLoadCtx,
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
        const accessAst =
          typeof cc["accessPolicy"] === "string"
            ? isFormulaString(cc["accessPolicy"])
              ? inlineAndTypecheckRule(
                  cc["accessPolicy"],
                  libraries,
                  { entity: aggFields, [aggName]: aggFields },
                  requiredExtensions,
                  `${aggName}.createCommand.accessPolicy`,
                  compiledDecisionTables
                ).ast
              : compileNamedRule(cc["accessPolicy"], rawAccessPolicies, libraries, { entity: aggFields, [aggName]: aggFields }, requiredExtensions, "rules.accessPolicies", compiledDecisionTables)
            : undefined;
        const guardAst =
          typeof cc["guard"] === "string"
            ? isFormulaString(cc["guard"])
              ? inlineAndTypecheckRule(
                  cc["guard"],
                  libraries,
                  stepScope,
                  requiredExtensions,
                  `${aggName}.createCommand.guard`,
                  compiledDecisionTables
                ).ast
              : compileNamedRule(cc["guard"], rawGuards, libraries, stepScope, requiredExtensions, "rules.guards", compiledDecisionTables)
            : undefined;
        const invariants = compileInvariantRefs(
          (cc["invariants"] as readonly string[] | undefined) ?? [],
          rawInvariants,
          libraries,
          stepScope,
          requiredExtensions,
          compiledDecisionTables
        );
        const computed: Record<string, JsonLogicAst> = {
          ...compileCaptureSnapshot(
            cc["captureSnapshot"] as JsonObj | undefined,
            compiledCreateCtx.contextScopeFields,
            `domain.aggregates.${aggName}.stateMachine.createCommand`
          )
        };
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

        const createDocGens = compileDocumentGenerations(
          cc["generateDocuments"] as JsonObj | undefined,
          `domain.aggregates.${aggName}.stateMachine.createCommand`
        );

        createTransition = {
          intent: "CREATE",
          sourceState: null,
          targetState: compiledCreateDecide ? compiledCreateDecide.fallbackTargetState : initialState,
          decide: compiledCreateDecide?.decidePlan,
          accessAst,
          guardAst,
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
          ...(createDocGens.length > 0 ? { documentGenerations: createDocGens } : {}),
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

          const mergedTransLoadCtx: JsonObj | undefined =
            aggRaw["loadContext"] || tRaw["loadContext"]
              ? {
                  ...((aggRaw["loadContext"] as JsonObj | undefined) ?? {}),
                  ...((tRaw["loadContext"] as JsonObj | undefined) ?? {})
                }
              : undefined;
          const compiledTransCtx = compileContextLoads(
            mergedTransLoadCtx,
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

          const accessAst =
            typeof tRaw["accessPolicy"] === "string"
              ? isFormulaString(tRaw["accessPolicy"])
                ? inlineAndTypecheckRule(
                    tRaw["accessPolicy"],
                    libraries,
                    preScope,
                    requiredExtensions,
                    `states.${stateName}.on.${intent}.accessPolicy`,
                    compiledDecisionTables
                  ).ast
                : compileNamedRule(tRaw["accessPolicy"], rawAccessPolicies, libraries, preScope, requiredExtensions, "rules.accessPolicies", compiledDecisionTables)
              : undefined;
          const guardAst =
            typeof tRaw["guard"] === "string"
              ? isFormulaString(tRaw["guard"])
                ? inlineAndTypecheckRule(
                    tRaw["guard"],
                    libraries,
                    stepScope,
                    requiredExtensions,
                    `states.${stateName}.on.${intent}.guard`,
                    compiledDecisionTables
                  ).ast
                : compileNamedRule(tRaw["guard"], rawGuards, libraries, stepScope, requiredExtensions, "rules.guards", compiledDecisionTables)
              : undefined;
          const invariants = compileInvariantRefs(
            (tRaw["invariants"] as readonly string[] | undefined) ?? [],
            rawInvariants,
            libraries,
            stepScope,
            requiredExtensions,
            compiledDecisionTables
          );

          const computed: Record<string, JsonLogicAst> = {
            ...compileCaptureSnapshot(
              tRaw["captureSnapshot"] as JsonObj | undefined,
              compiledTransCtx.contextScopeFields,
              `domain.aggregates.${aggName}.stateMachine.states.${stateName}.on.${intent}`
            )
          };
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

          const transDocGens = compileDocumentGenerations(
            tRaw["generateDocuments"] as JsonObj | undefined,
            `domain.aggregates.${aggName}.stateMachine.states.${stateName}.on.${intent}`
          );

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
            ...(transDocGens.length > 0 ? { documentGenerations: transDocGens } : {}),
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

  // Pass 5b: Attach flattened 1-hop & multi-hop StorageRelationJoinPlan[] and automatic FK SQL indexes onto StorageTablePlans
  for (const ownerModelId of Object.keys(persistencePlans)) {
    const ownerPlan = persistencePlans[ownerModelId]!;
    const rootRelations = rawRelationsByModel[ownerModelId];
    if (!rootRelations || Object.keys(rootRelations).length === 0) continue;

    const isRefModel = Object.hasOwn(rawReferenceModels, ownerModelId);
    const baseLoc = isRefModel
      ? `referenceModels.${ownerModelId}`
      : `domain.aggregates.${ownerModelId}`;

    const compiledRels = new Map<string, StorageRelationJoinPlan>();
    const hydrateByRelationPath = new Map<string, Record<string, string>>();
    const fkIndexesByModel = new Map<string, string[]>();
    const ensureIndex = (mId: string, colName: string): void => {
      const p = persistencePlans[mId];
      if (!p) return;
      const list = fkIndexesByModel.get(mId) ?? [...(p.indexes ?? [])];
      if (!list.includes(colName) && colName !== p.idColumn) {
        list.push(colName);
      }
      fkIndexesByModel.set(mId, list);
    };

    const expandRelationChain = (
      sourceModelId: string,
      sourceAlias: string | undefined,
      prefixPath: string,
      relsObj: JsonObj,
      visitedModels: ReadonlySet<string>,
      locPrefix: string
    ): void => {
      const sourcePlan = persistencePlans[sourceModelId];
      if (!sourcePlan) return;

      for (const [relName, relVal] of Object.entries(relsObj)) {
        const relObj = relVal as JsonObj;
        const relPath = prefixPath ? `${prefixPath}.${relName}` : relName;
        const relLoc = `${locPrefix}.relations.${relName}`;
        const sqlAlias = `_rel_${relPath.replace(/\./g, "__")}`;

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
        const localColPlan = sourcePlan.columnByDomainField[localField];
        if (!localColPlan) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${relLoc}.localField '${localField}' is not persisted as a column on '${sourceModelId}'`,
            `${relLoc}.localField`
          );
        }
        ensureIndex(sourceModelId, localColPlan.columnName);

        const targetField =
          typeof relObj["targetField"] === "string"
            ? relObj["targetField"]
            : (targetPlan.temporal?.keyField ?? "id");
        const targetColPlan = targetPlan.columnByDomainField[targetField];
        if (!targetColPlan) {
          throw new SkeletonCompileError(
            "UNKNOWN_VAR_PATH",
            `${relLoc}.targetField '${targetField}' is not persisted as a column on '${targetModelId}'`,
            relLoc
          );
        }
        ensureIndex(targetModelId, targetColPlan.columnName);

        let effectiveAtField: string | undefined;
        let effectiveAtColumn: string | undefined;
        if (typeof relObj["effectiveAtField"] === "string") {
          effectiveAtField = relObj["effectiveAtField"];
          const effCol = sourcePlan.columnByDomainField[effectiveAtField];
          if (!effCol) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `${relLoc}.effectiveAtField '${effectiveAtField}' is not persisted as a column on '${sourceModelId}'`,
              `${relLoc}.effectiveAtField`
            );
          }
          effectiveAtColumn = effCol.columnName;
        }

        // Distribute root-level hydrateFields (both 1-hop "displayName" and multi-hop "team.orgUnit.name")
        if (!prefixPath) {
          for (const [srcPath, dstAliasVal] of Object.entries(
            (relObj["hydrateFields"] as JsonObj | undefined) ?? {}
          )) {
            const parts = srcPath.split(".");
            const leafField = parts[parts.length - 1]!;
            const hopSuffix = parts.slice(0, -1).join(".");
            const targetRelPath = hopSuffix ? `${relPath}.${hopSuffix}` : relPath;
            const bucket = hydrateByRelationPath.get(targetRelPath) ?? {};
            bucket[leafField] = String(dstAliasVal);
            hydrateByRelationPath.set(targetRelPath, bucket);
          }
        }

        compiledRels.set(relPath, {
          relationName: relPath,
          sqlAlias,
          ...(sourceAlias ? { sourceAlias } : {}),
          localField,
          localColumn: localColPlan.columnName,
          targetModelId,
          targetTable: targetPlan.table,
          targetField,
          targetIdColumn: targetColPlan.columnName,
          ...(effectiveAtField && effectiveAtColumn
            ? {
                effectiveAtField,
                effectiveAtColumn,
                ...(sourceAlias ? { effectiveAtSourceAlias: sourceAlias } : {})
              }
            : {}),
          hydrateFields: {}
        });

        const nextRels = rawRelationsByModel[targetModelId];
        if (nextRels && !visitedModels.has(targetModelId)) {
          const nextVisited = new Set(visitedModels);
          nextVisited.add(targetModelId);
          expandRelationChain(
            targetModelId,
            sqlAlias,
            relPath,
            nextRels,
            nextVisited,
            `referenceModels.${targetModelId}`
          );
        }
      }
    };

    expandRelationChain(
      ownerModelId,
      undefined,
      "",
      rootRelations,
      new Set([ownerModelId]),
      baseLoc
    );

    const finalizedRels: StorageRelationJoinPlan[] = [...compiledRels.values()].map((r) => ({
      ...r,
      hydrateFields: hydrateByRelationPath.get(r.relationName) ?? {}
    }));

    for (const [mId, idxList] of fkIndexesByModel.entries()) {
      const p = persistencePlans[mId];
      if (p && idxList.length > 0) {
        persistencePlans[mId] = { ...p, indexes: idxList };
      }
    }

    const updatedOwnerPlan = persistencePlans[ownerModelId]!;
    persistencePlans[ownerModelId] = {
      ...updatedOwnerPlan,
      relations: finalizedRels
    };
  }

  // Pass 3c: Compile & Statically Verify Context-Driven Row-Level Security (rules.rowPolicies)
  const ALLOWED_RLS_OPS = new Set([
    "eq",
    "neq",
    "in",
    "like",
    "gt",
    "gte",
    "lt",
    "lte",
    "subtreeOf"
  ]);

  const resolveQueryableFieldForRls = (
    plan: StorageTablePlan,
    fieldExpr: string
  ): { readonly targetModelId: string; readonly hasHierarchy: boolean } | undefined => {
    const checkColForHierarchy = (ownerModelId: string, domainField: string): boolean => {
      const ownerP = persistencePlans[ownerModelId];
      if (!ownerP) return false;
      if (
        ownerP.hierarchy &&
        (domainField === "id" || domainField === ownerP.hierarchy.parentField)
      ) {
        return true;
      }
      const ownerRels = rawRelationsByModel[ownerModelId];
      if (ownerRels) {
        for (const rVal of Object.values(ownerRels)) {
          const rObj = rVal as JsonObj;
          if (String(rObj["localField"]) === domainField) {
            const tgtP = persistencePlans[String(rObj["targetModel"])];
            if (tgtP?.hierarchy) return true;
          }
        }
      }
      return false;
    };

    if (plan.columnByDomainField[fieldExpr]) {
      return {
        targetModelId: plan.modelId,
        hasHierarchy: checkColForHierarchy(plan.modelId, fieldExpr)
      };
    }

    const rels = plan.relations ?? [];
    // Multi-hop relation path: longest matching relationName + ".<leafField>"
    const sortedRels = [...rels].sort((a, b) => b.relationName.length - a.relationName.length);
    for (const rel of sortedRels) {
      const prefix = `${rel.relationName}.`;
      if (fieldExpr.startsWith(prefix)) {
        const leaf = fieldExpr.slice(prefix.length);
        const tgtPlan = persistencePlans[rel.targetModelId];
        if (tgtPlan?.columnByDomainField[leaf]) {
          return {
            targetModelId: rel.targetModelId,
            hasHierarchy: checkColForHierarchy(rel.targetModelId, leaf)
          };
        }
      }
    }

    // Hydrated alias check
    for (const rel of rels) {
      const tgtPlan = persistencePlans[rel.targetModelId];
      if (!tgtPlan) continue;
      for (const [srcField, alias] of Object.entries(rel.hydrateFields)) {
        if (alias === fieldExpr && tgtPlan.columnByDomainField[srcField]) {
          return {
            targetModelId: rel.targetModelId,
            hasHierarchy: checkColForHierarchy(rel.targetModelId, srcField)
          };
        }
      }
    }
    return undefined;
  };

  const compileRlsPredicate = (
    plan: StorageTablePlan,
    rawPred: JsonObj,
    loc: string
  ): CompiledRowPolicyPredicatePlan => {
    const field = String(rawPred["field"] ?? "").trim();
    const resolved = field ? resolveQueryableFieldForRls(plan, field) : undefined;
    if (!resolved) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `${loc}.field '${field}' does not resolve to a persisted column or relation path on '${plan.modelId}'`,
        `${loc}.field`
      );
    }
    const opRaw = typeof rawPred["op"] === "string" ? rawPred["op"] : "eq";
    if (!ALLOWED_RLS_OPS.has(opRaw)) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `${loc}.op '${opRaw}' is not a supported rowPolicy operator`,
        `${loc}.op`
      );
    }
    if (opRaw === "subtreeOf" && !resolved.hasHierarchy) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `${loc} uses 'subtreeOf' on '${field}', which does not reference a referenceModel with 'hierarchy.parentField'`,
        `${loc}.op`
      );
    }
    const principalFrom =
      typeof rawPred["principalFrom"] === "string" ? rawPred["principalFrom"].trim() : undefined;
    const hasStaticValue = Object.hasOwn(rawPred, "value");
    if (!principalFrom && !hasStaticValue) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `${loc} must specify either 'principalFrom' (e.g. 'subject', 'claims.teamId') or 'value'`,
        loc
      );
    }
    if (
      principalFrom &&
      principalFrom !== "subject" &&
      principalFrom !== "tenantId" &&
      !principalFrom.startsWith("claims.")
    ) {
      throw new SkeletonCompileError(
        "UNKNOWN_VAR_PATH",
        `${loc}.principalFrom '${principalFrom}' must be 'subject', 'tenantId', or 'claims.<path>'`,
        `${loc}.principalFrom`
      );
    }
    return {
      field,
      op: opRaw as CompiledRowPolicyPredicatePlan["op"],
      ...(principalFrom ? { principalFrom } : {}),
      ...(hasStaticValue ? { staticValue: rawPred["value"], hasStaticValue: true } : {})
    };
  };

  for (const [polModelId, rawPolVal] of Object.entries(rawRowPolicies)) {
    const rpLoc = `rules.rowPolicies.${polModelId}`;
    const targetPlan = persistencePlans[polModelId];
    if (!targetPlan || !models[polModelId]) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `${rpLoc} targets unknown or non-persisted model '${polModelId}'`,
        rpLoc
      );
    }
    const rpObj = rawPolVal as JsonObj;
    const bypassRoles = Array.isArray(rpObj["bypassRoles"])
      ? (rpObj["bypassRoles"] as readonly unknown[]).map(String)
      : [];
    const onDeny: "FORBIDDEN" | "NOT_FOUND" =
      rpObj["onDeny"] === "NOT_FOUND" ? "NOT_FOUND" : "FORBIDDEN";
    const enforceOnCreate = rpObj["enforceOnCreate"] === true;

    const branches: CompiledRowPolicyBranchPlan[] = [];
    const rawAnyOf = rpObj["anyOf"] as readonly JsonObj[] | undefined;
    const rawTopAllOf = rpObj["allOf"] as readonly JsonObj[] | undefined;

    if (Array.isArray(rawAnyOf) && rawAnyOf.length > 0) {
      for (let i = 0; i < rawAnyOf.length; i++) {
        const clause = rawAnyOf[i]!;
        const cLoc = `${rpLoc}.anyOf[${i}]`;
        const whenRoles: string[] = [];
        if (typeof clause["whenRole"] === "string") {
          whenRoles.push(clause["whenRole"]);
        }
        if (Array.isArray(clause["whenRoles"])) {
          whenRoles.push(...(clause["whenRoles"] as readonly unknown[]).map(String));
        }

        const innerAllOf = clause["allOf"] as readonly JsonObj[] | undefined;
        const predicates = Array.isArray(innerAllOf)
          ? innerAllOf.map((p, j) => compileRlsPredicate(targetPlan, p, `${cLoc}.allOf[${j}]`))
          : [compileRlsPredicate(targetPlan, clause, cLoc)];

        branches.push({
          ...(whenRoles.length > 0 ? { whenRoles } : {}),
          predicates
        });
      }
    } else if (Array.isArray(rawTopAllOf) && rawTopAllOf.length > 0) {
      branches.push({
        predicates: rawTopAllOf.map((p, i) =>
          compileRlsPredicate(targetPlan, p, `${rpLoc}.allOf[${i}]`)
        )
      });
    } else {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `${rpLoc} must declare a non-empty 'anyOf' or 'allOf' predicate list`,
        rpLoc
      );
    }

    rowPolicies[polModelId] = {
      modelId: polModelId,
      bypassRoles,
      onDeny,
      enforceOnCreate,
      branches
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
    const hasStaticMask = Object.hasOwn(pRaw, "mask");
    const hasMaskExpr = Object.hasOwn(pRaw, "maskExpr");
    if (hasStaticMask && hasMaskExpr) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `readPolicy '${policyKey}' cannot specify both 'mask' and 'maskExpr'`,
        `rules.readPolicies.${policyKey}`
      );
    }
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
    const maskExpr = hasMaskExpr
      ? inlineAndTypecheckRule(
          pRaw["maskExpr"],
          libraries,
          scope,
          requiredExtensions,
          `rules.readPolicies.${policyKey}.maskExpr`,
          compiledDecisionTables
        ).ast
      : undefined;
    if (maskExpr !== undefined) {
      verifyStateLiteralsInAst(maskExpr, aggStatesSet, `rules.readPolicies.${policyKey}.maskExpr`);
    }
    readPolicies[policyKey] = {
      modelId,
      fieldName,
      visibleWhen,
      hasMask: hasStaticMask,
      maskValue: pRaw["mask"],
      ...(maskExpr !== undefined ? { maskExpr } : {})
    };
  }

  // Pass 5b: Compile Inbound OpenAPI Bindings & HTTP Route Table (supports both domain aggregates and read-only referenceModels!)
  for (const [portRef, bindRawVal] of Object.entries(rawInbound)) {
    const b = bindRawVal as JsonObj;
    const { contract, operation } = resolveContractOperation(
      contracts,
      portRef,
      `inbound.openapiBindings.${portRef}`
    );
    const explicitRefName =
      typeof b["referenceModel"] === "string" ? b["referenceModel"] : undefined;
    const aggName = explicitRefName ?? String(b["aggregate"] ?? "");
    const aggModel = models[aggName];
    const machine = machines[aggName];
    const isRefModel =
      Boolean(explicitRefName) || (Boolean(aggModel) && !machine && Object.hasOwn(rawReferenceModels, aggName));

    if (!aggModel || (!machine && !isRefModel)) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Inbound binding '${portRef}' references unknown aggregate or referenceModel '${aggName}'`,
        `inbound.openapiBindings.${portRef}`
      );
    }

    const kind = b["kind"] as CompiledBindingPlan["kind"];
    if (isRefModel && kind !== "read" && kind !== "search") {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `Inbound binding '${portRef}' cannot expose '${kind}' on read-only referenceModel '${aggName}' (only 'read' and 'search' are permitted)`,
        `inbound.openapiBindings.${portRef}`
      );
    }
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

  // Pass 5b.2: Compile Inbound Binary Claim-Check Document Bindings (Upload & RLS-Protected Download)
  for (const [portRef, docRawVal] of Object.entries(rawDocumentBindings)) {
    const dbSpec = docRawVal as JsonObj;
    const dLoc = `inbound.documentBindings.${portRef}`;
    const { operation } = resolveContractOperation(contracts, portRef, dLoc);
    const kindRaw = String(dbSpec["kind"] ?? "");
    if (kindRaw !== "upload" && kindRaw !== "download") {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `${dLoc}.kind must be 'upload' or 'download', got '${kindRaw}'`,
        `${dLoc}.kind`
      );
    }
    const pathParamKeys = Object.keys(operation.pathParams);

    if (kindRaw === "upload") {
      if (operation.method !== "POST" && operation.method !== "PUT") {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `${dLoc} ('upload') must bind to a POST or PUT OpenAPI operation, got '${operation.method}'`,
          dLoc
        );
      }
      httpDocumentRoutes.push({
        operationId: operation.operationId,
        portRef,
        kind: "upload",
        method: operation.method,
        pathTemplate: operation.pathTemplate,
        pathParamNames: pathParamKeys,
        ...(typeof dbSpec["maxBytes"] === "number" ? { maxBytes: dbSpec["maxBytes"] } : {}),
        ...(Array.isArray(dbSpec["allowedMimeTypes"])
          ? { allowedMimeTypes: (dbSpec["allowedMimeTypes"] as readonly unknown[]).map(String) }
          : {}),
        requireScan: dbSpec["requireScan"] === true,
        successStatus: operation.successStatus
      });
    } else {
      if (operation.method !== "GET") {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `${dLoc} ('download') must bind to a GET OpenAPI operation, got '${operation.method}'`,
          dLoc
        );
      }
      const aggName = typeof dbSpec["aggregate"] === "string" ? dbSpec["aggregate"] : undefined;
      let readBindingId: string | undefined;
      let documentFields: string[] | undefined;

      if (aggName) {
        const aggModel = models[aggName];
        if (!aggModel) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `${dLoc}.aggregate references unknown aggregate '${aggName}'`,
            `${dLoc}.aggregate`
          );
        }
        if (typeof dbSpec["documentField"] === "string") {
          const df = dbSpec["documentField"];
          if (!aggModel.fields[df]) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `${dLoc}.documentField '${df}' does not exist on '${aggName}'`,
              `${dLoc}.documentField`
            );
          }
          documentFields = [df];
        } else {
          documentFields = Object.values(aggModel.fields)
            .filter((f) => f.type === "object" || f.type === "array")
            .map((f) => f.name);
        }

        // Synthesize an internal full-field read binding so RLS + tenantField are enforced consistently
        readBindingId = `__doc_read__::${aggName}`;
        if (!bindings[readBindingId]) {
          const allFieldDelta = compilePortDeltaPlan(
            Object.keys(aggModel.fields),
            undefined,
            requiredExtensions
          );
          bindings[readBindingId] = {
            bindingId: readBindingId,
            machineId: aggName,
            modelId: aggName,
            kind: "read",
            requestDelta: allFieldDelta,
            responseDelta: allFieldDelta
          };
        }
      }

      const targetIdParam =
        typeof dbSpec["targetIdParam"] === "string"
          ? dbSpec["targetIdParam"]
          : aggName && pathParamKeys.length >= 2
            ? pathParamKeys[0]
            : undefined;
      const blobIdParam =
        typeof dbSpec["blobIdParam"] === "string"
          ? dbSpec["blobIdParam"]
          : pathParamKeys.length >= 2
            ? pathParamKeys[1]
            : pathParamKeys[0];

      if (targetIdParam && !pathParamKeys.includes(targetIdParam)) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${dLoc}.targetIdParam '${targetIdParam}' is not a path parameter on '${portRef}'`,
          `${dLoc}.targetIdParam`
        );
      }
      if (!blobIdParam || !pathParamKeys.includes(blobIdParam)) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `${dLoc}.blobIdParam '${String(blobIdParam)}' is not a path parameter on '${portRef}'`,
          `${dLoc}.blobIdParam`
        );
      }

      let onDownloadBindingId: string | undefined;
      let onDownloadTargetIdPath: string | undefined;
      if (dbSpec["onDownload"] && typeof dbSpec["onDownload"] === "object") {
        const odRaw = dbSpec["onDownload"] as JsonObj;
        const odLoc = `${dLoc}.onDownload`;
        const odAggName = String(odRaw["aggregate"] ?? "");
        const odAggModel = models[odAggName];
        const odMachine = machines[odAggName];
        if (!odAggModel || !odMachine) {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `${odLoc}.aggregate references unknown aggregate '${odAggName}'`,
            `${odLoc}.aggregate`
          );
        }
        const odKind = odRaw["kind"] as "create" | "transition";
        if (odKind !== "create" && odKind !== "transition") {
          throw new SkeletonCompileError(
            "PORT_CONTRACT_MISMATCH",
            `${odLoc}.kind must be 'create' or 'transition', got '${String(odRaw["kind"] ?? "")}'`,
            `${odLoc}.kind`
          );
        }
        const odTransitionIntent =
          typeof odRaw["transitionIntent"] === "string" ? odRaw["transitionIntent"] : undefined;
        const odTargetTransition =
          odKind === "create"
            ? odMachine.createTransition
            : Object.values(odMachine.states)
                .map((s) => (odTransitionIntent ? s.transitions[odTransitionIntent] : undefined))
                .find(Boolean);
        const odCmdModel = odTargetTransition?.commandModelId
          ? models[odTargetTransition.commandModelId]
          : undefined;
        const odCmdFields = odCmdModel ? Object.keys(odCmdModel.fields) : Object.keys(odAggModel.fields);
        const odReqDelta = compilePortDeltaPlan(
          odCmdFields,
          odRaw["requestDelta"] as JsonObj | undefined,
          requiredExtensions
        );
        onDownloadBindingId = `__doc_on_download__::${portRef}`;
        onDownloadTargetIdPath =
          typeof odRaw["targetIdFrom"] === "string" ? odRaw["targetIdFrom"] : undefined;
        bindings[onDownloadBindingId] = {
          bindingId: onDownloadBindingId,
          machineId: odAggName,
          modelId: odAggName,
          kind: odKind,
          transitionIntent: odTransitionIntent,
          systemBypassAccess: true,
          requestDelta: odReqDelta,
          responseDelta: compilePortDeltaPlan(
            Object.keys(odAggModel.fields),
            undefined,
            requiredExtensions
          )
        };
      }

      httpDocumentRoutes.push({
        operationId: operation.operationId,
        portRef,
        kind: "download",
        method: "GET",
        pathTemplate: operation.pathTemplate,
        pathParamNames: pathParamKeys,
        allowPendingDownload: dbSpec["allowPendingDownload"] === true,
        ...(aggName ? { aggregate: aggName } : {}),
        ...(readBindingId ? { readBindingId } : {}),
        ...(targetIdParam ? { targetIdParam } : {}),
        blobIdParam,
        ...(documentFields ? { documentFields } : {}),
        ...(onDownloadBindingId ? { onDownloadBindingId } : {}),
        ...(onDownloadTargetIdPath ? { onDownloadTargetIdPath } : {}),
        successStatus: operation.successStatus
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
    ...(Object.keys(rowPolicies).length > 0 ? { rowPolicies } : {}),
    decisionTables: compiledDecisionTables,
    adapterPlans: {
      httpRoutes,
      ...(httpDocumentRoutes.length > 0 ? { httpDocumentRoutes } : {}),
      ...(Object.keys(documentTemplates).length > 0 ? { documentTemplates } : {}),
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
  if (!resp || Object.keys(resp).length === 0) return Object.keys(aggModel.fields);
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
