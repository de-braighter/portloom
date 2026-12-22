export type JsonObj = Record<string, unknown>;

export type JsonLogicAst =
  | boolean
  | number
  | string
  | null
  | readonly JsonLogicAst[]
  | { readonly [operator: string]: JsonLogicAst };

export type FieldType = "string" | "number" | "integer" | "boolean" | "object" | "array";

export interface CompiledFieldSemantics {
  readonly kind: string;
  readonly currencyField?: string;
  readonly searchPort?: string;
  readonly displayField?: string;
  readonly valueField?: string;
  readonly searchParam?: string;
  readonly minChars?: number;
  readonly limit?: number;
  readonly dependsOn?: Readonly<Record<string, string>>;
  readonly uploadPort?: string;
  readonly downloadPort?: string;
  readonly allowedMimeTypes?: readonly string[];
  readonly maxBytes?: number;
}

export interface CompiledFieldDescriptor {
  readonly name: string;
  readonly type: FieldType;
  readonly format?: string;
  readonly required: boolean;
  readonly readOnly: boolean;
  readonly writeOnly: boolean;
  readonly enumValues?: readonly (string | number)[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly defaultValue?: unknown;
  readonly semantics?: CompiledFieldSemantics;
  readonly properties?: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly additionalProperties?: CompiledFieldDescriptor;
  readonly items?: CompiledFieldDescriptor;
}

export interface CompiledModelPlan {
  readonly id: string;
  readonly ephemeral: boolean;
  readonly fields: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly derivations: Readonly<Record<string, JsonLogicAst>>;
  readonly derivationOrder: readonly string[];
  readonly contextLoads?: readonly CompiledContextLoadPlan[];
  readonly sensitiveFields?: readonly string[];
}

export interface CompiledContextLoadPlan {
  readonly alias: string;
  readonly modelId: string;
  readonly idSourceRoot: "command" | "entity";
  readonly idSourcePath: string;
  readonly matchField?: string;
  readonly many?: boolean;
  readonly extraWhere?: readonly {
    readonly targetField: string;
    readonly sourceRoot: "command" | "entity" | "literal";
    readonly sourcePathOrValue: unknown;
  }[];
  readonly temporalValidFromField?: string;
  readonly temporalValidToField?: string;
  readonly asOfSource?:
    | { readonly kind: "now" }
    | { readonly kind: "command" | "entity"; readonly path: string };
  readonly required: boolean;
}

export interface CompiledDeltaPlan {
  readonly targetWhitelist: readonly string[];
  readonly renames: Readonly<Record<string, string>>;
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly constants: Readonly<Record<string, unknown>>;
  readonly enumMaps: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly customMapper?: string;
}

export interface CompiledInvariant {
  readonly id: string;
  readonly field?: string;
  readonly errorKey: string;
  readonly assertAst: JsonLogicAst;
}

export interface CompiledEffectPlan {
  readonly effectId: string;
  readonly portId: string;
  readonly kind: "outbox" | "http" | "notify";
  readonly ownerState?: string;
  readonly includeDiff: boolean;
  readonly payloadFrom?: string;
  readonly inputModel?: string;
  readonly outputModel?: string;
  readonly paramBindings?: Readonly<Record<string, string>>;
  readonly delta: CompiledDeltaPlan;
  readonly onSuccessTargetState?: string;
  readonly onSuccessDecide?: CompiledTransitionDecidePlan;
  readonly onSuccessNotify?: {
    readonly level: "info" | "success" | "warning" | "error";
    readonly key: string;
  };
}

export interface CompiledDocumentGenerationPlan {
  readonly targetField: string;
  readonly isArrayTarget: boolean;
  readonly templateId: string;
  readonly portId: string;
  readonly mimeType: string;
  readonly filenamePattern: string;
  readonly wormLock: boolean;
  readonly delta: CompiledDeltaPlan;
}

export interface CompiledWorkbookPatchPlan {
  readonly templateBase64?: string;
  readonly sheetsFrom: string;
  readonly forceCellsFrom?: string;
  readonly unlockedOnly?: boolean;
  readonly forbidFormulaOverwrite?: boolean;
  readonly fullCalcOnLoad?: boolean;
  readonly formulaSafeStrings?: boolean;
}

export interface CompiledDocumentTemplatePlan {
  readonly templateId: string;
  readonly portId: string;
  readonly mimeType: string;
  readonly filenamePattern: string;
  readonly wormLock: boolean;
  readonly format?: string;
  readonly utf8Bom?: boolean;
  readonly contentFrom?: string;
  readonly templateBody?: string;
  readonly docDefinition?: JsonObj;
  readonly docTheme?: JsonObj;
  readonly assetBaseDir?: string;
  readonly workbookPatch?: CompiledWorkbookPatchPlan;
}

export interface CompiledHttpDocumentBindingPlan {
  readonly operationId: string;
  readonly portRef: string;
  readonly kind: "upload" | "download";
  readonly method: "GET" | "POST" | "PUT";
  readonly pathTemplate: string;
  readonly pathParamNames: readonly string[];
  readonly maxBytes?: number;
  readonly allowedMimeTypes?: readonly string[];
  readonly requireScan?: boolean;
  readonly allowPendingDownload?: boolean;
  readonly aggregate?: string;
  readonly readBindingId?: string;
  readonly targetIdParam?: string;
  readonly blobIdParam?: string;
  readonly documentFields?: readonly string[];
  readonly onDownloadBindingId?: string;
  readonly onDownloadTargetIdPath?: string;
  readonly successStatus: number;
}

export interface CompiledExternalCallPlan {
  readonly portName: string;
  readonly operationRef: string;
  readonly requestDelta: CompiledDeltaPlan;
  readonly responseDelta: CompiledDeltaPlan;
}

export type DecisionHitPolicy = "FIRST" | "UNIQUE" | "COLLECT" | "SUM";

export interface CompiledDecisionRuleRow {
  readonly id: string;
  readonly annotation?: string;
  readonly conditionAst: JsonLogicAst;
  readonly resultAst: JsonLogicAst;
}

export interface CompiledDecisionTablePlan {
  readonly id: string;
  readonly hitPolicy: DecisionHitPolicy;
  readonly rows: readonly CompiledDecisionRuleRow[];
  readonly hasDefaultResult?: boolean;
  readonly defaultResultAst?: JsonLogicAst;
  readonly staticLiteralOutcomes?: readonly string[];
}

export interface CompiledDecisionBranchPlan {
  readonly outcomeKey: string;
  readonly targetState: string;
  readonly computed: Readonly<Record<string, JsonLogicAst>>;
  readonly computedOrder: readonly string[];
  readonly documentGenerations?: readonly CompiledDocumentGenerationPlan[];
  readonly effects: readonly CompiledEffectPlan[];
}

export interface CompiledTransitionDecidePlan {
  readonly decisionTableId?: string;
  readonly expressionAst?: JsonLogicAst;
  readonly traceField?: string;
  readonly outcomeField?: string;
  readonly branches: Readonly<Record<string, CompiledDecisionBranchPlan>>;
}

export interface CompiledTransitionPlan {
  readonly intent: string;
  readonly sourceState: string | null;
  readonly targetState: string;
  readonly decide?: CompiledTransitionDecidePlan;
  readonly advertisedOperationId?: string;
  readonly affordanceCheck?: {
    readonly model: string;
    readonly operationId: string;
    readonly affordanceField: string;
  };
  readonly accessAst?: JsonLogicAst;
  readonly guardAst?: JsonLogicAst;
  readonly invariants: readonly CompiledInvariant[];
  readonly commandModelId?: string;
  readonly contextLoads?: readonly CompiledContextLoadPlan[];
  readonly patchPath?: string;
  readonly resetModels: readonly string[];
  readonly commandDelta: CompiledDeltaPlan;
  readonly patchDelta: CompiledDeltaPlan;
  readonly outboundCalls?: readonly CompiledExternalCallPlan[];
  readonly documentGenerations?: readonly CompiledDocumentGenerationPlan[];
  readonly computed: Readonly<Record<string, JsonLogicAst>>;
  readonly computedOrder: readonly string[];
  readonly effects: readonly CompiledEffectPlan[];
  readonly customHandler?: string;
}

export interface CompiledTimerPlan {
  readonly id: string;
  readonly state: string;
  readonly afterIso: string;
  readonly delayMs: number;
  readonly intent: string;
  readonly bindingId: string;
}

export interface CompiledAlwaysTransitionPlan {
  readonly guardAst: JsonLogicAst;
  readonly targetState: string;
  readonly computed: Readonly<Record<string, JsonLogicAst>>;
  readonly computedOrder: readonly string[];
  readonly effects: readonly CompiledEffectPlan[];
}

export interface CompiledStateNodePlan {
  readonly id: string;
  readonly final: boolean;
  readonly entryEffects: readonly CompiledEffectPlan[];
  readonly exitResetModels?: readonly { readonly modelId: string; readonly ownerState: string }[];
  readonly stateInvariants?: readonly CompiledInvariant[];
  readonly frozenFields?: readonly string[];
  readonly alwaysTransitions?: readonly CompiledAlwaysTransitionPlan[];
  readonly timers?: readonly CompiledTimerPlan[];
  readonly transitions: Readonly<Record<string, CompiledTransitionPlan>>;
}

export interface CompiledMachinePlan {
  readonly id: string;
  readonly singletonId?: string;
  readonly stateField: string;
  readonly tenantField?: string;
  readonly initialState: string;
  readonly idStrategy: "uuidv7" | "uuidv4" | "assigned";
  readonly createTransition?: CompiledTransitionPlan;
  readonly states: Readonly<Record<string, CompiledStateNodePlan>>;
}

export interface CompiledBindingPlan {
  readonly bindingId: string;
  readonly machineId: string;
  readonly modelId: string;
  readonly kind: "create" | "read" | "search" | "transition" | "delete" | "history" | "upsert";
  readonly transitionIntent?: string;
  readonly systemBypassAccess?: boolean;
  readonly requestDelta: CompiledDeltaPlan;
  readonly responseDelta: CompiledDeltaPlan;
  readonly affordanceField?: string;
  readonly versionField?: string;
  readonly customService?: string;
}

export interface CompiledEventTriggerPlan {
  readonly eventName: string;
  readonly bindingId: string;
  readonly targetIdPath?: string;
}

export interface CompiledKafkaOutboundPlan {
  readonly eventId: string;
  readonly portId: string;
  readonly topic: string;
  readonly messageModelId?: string;
  readonly keyPath: string;
  readonly staticHeaders: Readonly<Record<string, string>>;
  readonly includeDiff: boolean;
}

export interface CompiledKafkaInboundPlan {
  readonly subscriptionId: string;
  readonly topic: string;
  readonly consumerGroup?: string;
  readonly bindingId: string;
  readonly tombstoneBindingId?: string;
  readonly isReplicaBootstrapRequired?: boolean;
  readonly messageModelId?: string;
  readonly targetIdPath?: string;
  readonly deadLetterTopic: string;
}

export interface CompiledReadPolicyPlan {
  readonly modelId: string;
  readonly fieldName: string;
  readonly visibleWhen: JsonLogicAst;
  readonly maskValue?: unknown;
  readonly maskExpr?: JsonLogicAst;
  readonly hasMask: boolean;
}

export interface CompiledRowPolicyPredicatePlan {
  readonly field: string;
  readonly op:
    | "eq"
    | "neq"
    | "in"
    | "like"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "subtreeOf";
  readonly principalFrom?: string;
  readonly staticValue?: unknown;
  readonly hasStaticValue?: boolean;
}

export interface CompiledRowPolicyBranchPlan {
  readonly whenRoles?: readonly string[];
  readonly predicates: readonly CompiledRowPolicyPredicatePlan[];
}

export interface CompiledRowPolicyPlan {
  readonly modelId: string;
  readonly bypassRoles: readonly string[];
  readonly onDeny: "FORBIDDEN" | "NOT_FOUND";
  readonly enforceOnCreate: boolean;
  readonly branches: readonly CompiledRowPolicyBranchPlan[];
}

export interface CompiledHttpRoutePlan {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly pathTemplate: string;
  readonly pathParamNames: readonly string[];
  readonly queryParamNames: readonly string[];
  readonly operationId: string;
  readonly bindingId: string;
  readonly targetIdParam?: string;
  readonly successStatus: number;
}

export interface StorageColumnPlan {
  readonly domainField: string;
  readonly columnName: string;
  readonly sqlKind: "TEXT" | "REAL" | "INTEGER" | "JSON";
  readonly sourcePath: string;
}

export interface StorageChildTablePlan {
  readonly domainField: string;
  readonly table: string;
  readonly foreignKey: string;
  readonly columns: readonly StorageColumnPlan[];
  readonly booleanFields: readonly string[];
  readonly delta: CompiledDeltaPlan;
}

export interface StorageHierarchyPlan {
  readonly parentField: string;
  readonly parentColumn: string;
}

export interface StorageTemporalPlan {
  readonly keyField: string;
  readonly keyColumn: string;
  readonly validFromField: string;
  readonly validFromColumn: string;
  readonly validToField: string;
  readonly validToColumn: string;
}

export interface StorageRelationJoinPlan {
  readonly relationName: string;
  readonly sqlAlias?: string;
  readonly sourceAlias?: string;
  readonly localField: string;
  readonly localColumn: string;
  readonly targetModelId: string;
  readonly targetTable: string;
  readonly targetField?: string;
  readonly targetIdColumn: string;
  readonly effectiveAtField?: string;
  readonly effectiveAtColumn?: string;
  readonly effectiveAtSourceAlias?: string;
  readonly hydrateFields: Readonly<Record<string, string>>;
}

export interface StorageTablePlan {
  readonly modelId: string;
  readonly table: string;
  readonly idColumn: string;
  readonly tenantField?: string;
  readonly tenantColumn?: string;
  readonly idStrategy: "uuidv7" | "uuidv4" | "assigned";
  readonly optimisticLockColumn: string;
  readonly auditColumns: boolean;
  readonly auditTrail: boolean;
  readonly isReadOnlyReplica?: boolean;
  readonly monotonicVersionField?: string;
  readonly monotonicVersionColumn?: string;
  readonly indexes?: readonly string[];
  readonly hierarchy?: StorageHierarchyPlan;
  readonly temporal?: StorageTemporalPlan;
  readonly relations?: readonly StorageRelationJoinPlan[];
  readonly columns: readonly StorageColumnPlan[];
  readonly columnByDomainField: Readonly<Record<string, StorageColumnPlan>>;
  readonly jsonColumns: readonly string[];
  readonly childTables: readonly StorageChildTablePlan[];
  readonly customAdapter?: string;
}

export interface HttpCallPlan {
  readonly portKey: string;
  readonly contractAlias: string;
  readonly operationId: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly pathTemplate: string;
  readonly pathParams: readonly string[];
  readonly queryParams: readonly string[];
  readonly hasRequestBody: boolean;
  readonly versionField: string;
  readonly affordanceField: string;
}

export interface CompiledUrlRoutePlan {
  readonly pathTemplate: string;
  readonly state: string;
  readonly paramBindings: Readonly<Record<string, string>>;
  readonly queryBindings: Readonly<Record<string, string>>;
}

export interface CompiledFieldPolicyPlan {
  readonly modelId: string;
  readonly fieldName: string;
  readonly visibleWhen?: JsonLogicAst;
  readonly editableWhen?: JsonLogicAst;
  readonly requiredWhen?: JsonLogicAst;
  readonly validWhen?: JsonLogicAst;
  readonly errorKey?: string;
}

export interface CompiledTriggerPlan {
  readonly intent: string;
  readonly role: "primary" | "destructive" | "neutral";
  readonly labelKey?: string;
  readonly hideWhenDisabled?: boolean;
}

export interface CompiledThemePlan {
  readonly preset?: "default" | "stone";
  readonly tokens?: Readonly<Record<string, string>>;
}

export interface CompiledShellBannerPlan {
  readonly id: string;
  readonly tone: "amber" | "amber-subtle" | "violet" | "sky" | "muted";
  readonly collapsible?: boolean;
  readonly defaultOpen?: boolean;
  readonly summaryKey?: string;
  readonly strongKey?: string;
  readonly textKey: string;
  readonly metaKey?: string;
  readonly metaExpr?: JsonLogicAst;
  readonly visibleWhen?: JsonLogicAst;
}

export interface CompiledShellNavItemPlan {
  readonly id: string;
  readonly intent: string;
  readonly labelKey?: string;
  readonly activeInStates?: readonly string[];
  readonly visibleWhen?: JsonLogicAst;
  readonly badgeExpr?: JsonLogicAst;
}

export interface CompiledShellPlan {
  readonly brandIcon?: string;
  readonly titleKey: string;
  readonly subtitleKey?: string;
  readonly topBanner?: {
    readonly tone: "amber" | "violet" | "sky";
    readonly strongKey?: string;
    readonly textKey: string;
  };
  readonly banners?: readonly CompiledShellBannerPlan[];
  readonly nav?: readonly CompiledShellNavItemPlan[];
}

export interface CompiledTabPlan {
  readonly id: string;
  readonly labelKey?: string;
  readonly visibleWhen?: JsonLogicAst;
  readonly dotWhen?: JsonLogicAst;
  readonly badgeExpr?: JsonLogicAst;
  readonly triggers?: readonly CompiledTriggerPlan[];
  readonly content: CompiledSurfaceNode;
}

export interface CompiledKpiPlan {
  readonly id: string;
  readonly labelKey: string;
  readonly valueFrom?: string;
  readonly valueExpr?: JsonLogicAst;
  readonly format?: "text" | "number" | "chf" | "percent" | "dateCh";
  readonly tone?: "neutral" | "good" | "warn" | "error";
  readonly toneExpr?: JsonLogicAst;
  readonly noteKey?: string;
  readonly noteExpr?: JsonLogicAst;
  readonly barShareExpr?: JsonLogicAst;
  readonly barMarker?: number;
  readonly segmentsExpr?: JsonLogicAst;
}

export interface CompiledSurfaceNode {
  readonly id?: string;
  readonly archetype:
    | "Workspace"
    | "PageHeader"
    | "KpiGrid"
    | "Stack"
    | "Banner"
    | "Dialog"
    | "Sheet"
    | "Section"
    | "Steps"
    | "Tabs"
    | "Split"
    | "Collection"
    | "ReadView"
    | "Form"
    | "ActionBar"
    | "FeedbackRegion";
  readonly activeInStates?: readonly string[];
  readonly visibleInStates?: readonly string[];
  readonly visibleWhen?: JsonLogicAst;
  readonly model?: string;
  readonly bindPort?: string;
  readonly filterModel?: string;
  readonly filterIntent?: string;
  readonly rowIntent?: string;
  readonly rowIdField?: string;
  readonly headingKey?: string;
  readonly headingFrom?: string;
  readonly headingExpr?: JsonLogicAst;
  readonly subtitleKey?: string;
  readonly subtitleExpr?: JsonLogicAst;
  readonly badgeField?: string;
  readonly descriptionKey?: string;
  readonly textKey?: string;
  readonly textExpr?: JsonLogicAst;
  readonly tone?: "amber" | "sky" | "red" | "emerald" | "violet" | "muted";
  readonly customComponent?: string;
  readonly uiDelta?: {
    readonly columns?: readonly string[];
    readonly fields?: readonly string[];
    readonly hidden?: readonly string[];
    readonly groups?: readonly { readonly id: string; readonly headingKey?: string; readonly fields: readonly string[] }[];
    readonly widgets?: Readonly<Record<string, string>>;
    readonly layout?: "split" | "stack";
    readonly formColumns?: number;
    readonly inlineFilter?: boolean;
    readonly hideLabels?: boolean;
    readonly hideDisabledTriggers?: boolean;
    readonly triggerPlacement?: "header" | "footer";
  };
  readonly triggers?: readonly CompiledTriggerPlan[];
  readonly regions?: Readonly<Record<string, CompiledSurfaceNode>>;
  readonly content?: CompiledSurfaceNode;
  readonly items?: readonly CompiledSurfaceNode[];
  readonly tabs?: readonly CompiledTabPlan[];
  readonly kpis?: readonly CompiledKpiPlan[];
  readonly steps?: readonly {
    readonly state: string;
    readonly content: CompiledSurfaceNode;
    readonly triggers?: readonly CompiledTriggerPlan[];
  }[];
}

export interface CompiledSurfaceTree {
  readonly theme?: CompiledThemePlan;
  readonly shell?: CompiledShellPlan;
  readonly root: CompiledSurfaceNode;
  readonly overlays: readonly CompiledSurfaceNode[];
}

export interface CapabilityManifest {
  readonly stores: readonly string[];
  readonly effectPorts: readonly string[];
  readonly extensions: readonly string[];
}

export interface ApplicationSkeleton {
  readonly skeletonVersion: "1.0";
  readonly kind: "BackendModule" | "FrontendModule";
  readonly moduleId: string;
  readonly sourceHash: string;
  readonly requiredCapabilities: CapabilityManifest;
  readonly models: Readonly<Record<string, CompiledModelPlan>>;
  readonly machines: Readonly<Record<string, CompiledMachinePlan>>;
  readonly bindings: Readonly<Record<string, CompiledBindingPlan>>;
  readonly fieldPolicies: Readonly<Record<string, CompiledFieldPolicyPlan>>;
  readonly readPolicies?: Readonly<Record<string, CompiledReadPolicyPlan>>;
  readonly rowPolicies?: Readonly<Record<string, CompiledRowPolicyPlan>>;
  readonly decisionTables?: Readonly<Record<string, CompiledDecisionTablePlan>>;
  readonly adapterPlans: {
    readonly httpRoutes?: readonly CompiledHttpRoutePlan[];
    readonly httpDocumentRoutes?: readonly CompiledHttpDocumentBindingPlan[];
    readonly documentTemplates?: Readonly<Record<string, CompiledDocumentTemplatePlan>>;
    readonly eventTriggers?: readonly CompiledEventTriggerPlan[];
    readonly kafkaProducers?: Readonly<Record<string, CompiledKafkaOutboundPlan>>;
    readonly kafkaConsumers?: readonly CompiledKafkaInboundPlan[];
    readonly persistence?: Readonly<Record<string, StorageTablePlan>>;
    readonly openapiCalls?: Readonly<Record<string, HttpCallPlan>>;
    readonly urlRoutes?: readonly CompiledUrlRoutePlan[];
    readonly surfaces?: CompiledSurfaceTree;
  };
}
