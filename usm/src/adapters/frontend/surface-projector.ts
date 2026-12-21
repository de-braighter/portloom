import { checkFrontendTransitionAllowed } from "../../kernel/affordance-calc.js";
import { evalPredicate, getPathValue } from "../../kernel/json-logic.js";
import type { ExtensionPort, RuntimeContextPort } from "../../kernel/ports.js";
import type {
  ApplicationSkeleton,
  CompiledFieldDescriptor,
  CompiledFieldSemantics,
  CompiledSurfaceNode,
  CompiledTriggerPlan,
  JsonObj
} from "../../kernel/skeleton-types.js";
import type { FrontendStoreSnapshot, ReactiveSnapshotStore } from "./reactive-snapshot-store.js";

export interface ProjectedFieldNode {
  readonly name: string;
  readonly labelKey: string;
  readonly kind: string;
  readonly value: unknown;
  readonly visible: boolean;
  readonly editable: boolean;
  readonly required: boolean;
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly enumValues?: readonly (string | number)[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly semantics?: CompiledFieldSemantics;
  readonly lookupFilterParams?: Readonly<Record<string, string>>;
  readonly lookupBlockedByMissingParent?: boolean;
  readonly subFields?: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly additionalProperties?: CompiledFieldDescriptor;
  readonly itemDescriptor?: CompiledFieldDescriptor;
  readonly itemFields?: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly customWidget?: string;
}

export interface ProjectedTriggerNode {
  readonly intent: string;
  readonly labelKey: string;
  readonly role: "primary" | "destructive" | "neutral";
  readonly enabled: boolean;
  readonly busy: boolean;
}

export interface ProjectedSurfaceNode {
  readonly id?: string;
  readonly archetype: CompiledSurfaceNode["archetype"];
  readonly model?: string;
  readonly customComponent?: string;
  readonly fields?: readonly ProjectedFieldNode[];
  readonly groups?: readonly { readonly id: string; readonly fields: readonly ProjectedFieldNode[] }[];
  readonly columns?: readonly string[];
  readonly columnSemantics?: Readonly<Record<string, CompiledFieldSemantics>>;
  readonly filterModelPath?: string;
  readonly filterIntent?: string;
  readonly filterFields?: readonly ProjectedFieldNode[];
  readonly rows?: readonly JsonObj[];
  readonly totalCount?: number;
  readonly rowIntent?: string;
  readonly activeStepState?: string;
  readonly stepStates?: readonly string[];
  readonly triggers: readonly ProjectedTriggerNode[];
  readonly regions?: Readonly<Record<string, ProjectedSurfaceNode>>;
  readonly content?: ProjectedSurfaceNode;
}

export interface ProjectedViewTree {
  readonly state: string;
  readonly root: ProjectedSurfaceNode;
  readonly activeOverlays: readonly ProjectedSurfaceNode[];
  readonly notifications: FrontendStoreSnapshot["notifications"];
}

// --- The 12-Slot Design System Registry Contract ---
export interface DesignSystemRegistry<TOut> {
  Workspace(node: ProjectedSurfaceNode, regions: Readonly<Record<string, TOut>>): TOut;
  Dialog(node: ProjectedSurfaceNode, content: TOut | undefined, triggers: readonly TOut[]): TOut;
  Sheet(node: ProjectedSurfaceNode, content: TOut | undefined, triggers: readonly TOut[]): TOut;
  Section(node: ProjectedSurfaceNode, content: TOut | undefined): TOut;
  Steps(node: ProjectedSurfaceNode, activeStepContent: TOut | undefined, triggers: readonly TOut[]): TOut;
  Collection(node: ProjectedSurfaceNode): TOut;
  ReadView(node: ProjectedSurfaceNode, triggers: readonly TOut[]): TOut;
  Form(node: ProjectedSurfaceNode, fields: readonly TOut[], triggers: readonly TOut[]): TOut;
  Field(field: ProjectedFieldNode, modelId: string): TOut;
  CompositeList(field: ProjectedFieldNode, modelId: string): TOut;
  ActionBar(triggers: readonly TOut[]): TOut;
  ActionTrigger(trigger: ProjectedTriggerNode): TOut;
  FeedbackRegion(snapshot: FrontendStoreSnapshot): TOut;
}

export class SurfaceProjector {
  constructor(
    private readonly skeleton: ApplicationSkeleton,
    private readonly store: ReactiveSnapshotStore,
    private readonly contextPort: RuntimeContextPort,
    private readonly extensions?: ExtensionPort
  ) {}

  project(): ProjectedViewTree {
    const snap = this.store.getSnapshot();
    const machine = this.skeleton.machines["__ui__"]!;
    const currentState = snap.state || machine.initialState;
    const surfaces = this.skeleton.adapterPlans.surfaces;
    if (!surfaces) {
      throw new Error(`No surfaces compiled in FrontendModule '${this.skeleton.moduleId}'`);
    }

    const root = this.projectNode(surfaces.root, currentState, snap)!;
    const activeOverlays = surfaces.overlays
      .filter((ov) => matchesStateFilter(currentState, ov.activeInStates))
      .map((ov) => this.projectNode(ov, currentState, snap))
      .filter((n): n is ProjectedSurfaceNode => n !== null);

    return {
      state: currentState,
      root,
      activeOverlays,
      notifications: snap.notifications
    };
  }

  renderWithDesignSystem<TOut>(registry: DesignSystemRegistry<TOut>): {
    readonly root: TOut;
    readonly overlays: readonly TOut[];
  } {
    const projected = this.project();
    const snap = this.store.getSnapshot();
    return {
      root: this.renderNode(projected.root, registry, snap),
      overlays: projected.activeOverlays.map((ov) => this.renderNode(ov, registry, snap))
    };
  }

  private renderNode<TOut>(
    node: ProjectedSurfaceNode,
    reg: DesignSystemRegistry<TOut>,
    snap: FrontendStoreSnapshot
  ): TOut {
    const renderedTriggers = node.triggers.map((t) => reg.ActionTrigger(t));

    switch (node.archetype) {
      case "Workspace": {
        const renderedRegions: Record<string, TOut> = {};
        for (const [k, child] of Object.entries(node.regions ?? {})) {
          renderedRegions[k] = this.renderNode(child, reg, snap);
        }
        return reg.Workspace(node, renderedRegions);
      }
      case "Dialog":
        return reg.Dialog(
          node,
          node.content ? this.renderNode(node.content, reg, snap) : undefined,
          renderedTriggers
        );
      case "Sheet":
        return reg.Sheet(
          node,
          node.content ? this.renderNode(node.content, reg, snap) : undefined,
          renderedTriggers
        );
      case "Section":
      case "Split":
        return reg.Section(node, node.content ? this.renderNode(node.content, reg, snap) : undefined);
      case "Steps":
      case "Tabs":
        return reg.Steps(
          node,
          node.content ? this.renderNode(node.content, reg, snap) : undefined,
          renderedTriggers
        );
      case "Collection":
        return reg.Collection(node);
      case "ReadView":
        return reg.ReadView(node, renderedTriggers);
      case "Form": {
        const modelId = node.model ?? "";
        const fieldViews = (node.fields ?? [])
          .filter((f) => f.visible)
          .map((f) => (f.kind === "array" ? reg.CompositeList(f, modelId) : reg.Field(f, modelId)));
        return reg.Form(node, fieldViews, renderedTriggers);
      }
      case "ActionBar":
        return reg.ActionBar(renderedTriggers);
      case "FeedbackRegion":
        return reg.FeedbackRegion(snap);
    }
  }

  private projectNode(
    node: CompiledSurfaceNode,
    currentState: string,
    snap: FrontendStoreSnapshot
  ): ProjectedSurfaceNode | null {
    if (node.visibleInStates && !matchesStateFilter(currentState, node.visibleInStates)) {
      return null;
    }

    const triggers = (node.triggers ?? []).map((t) => this.projectTrigger(t, currentState, snap));

    if (node.archetype === "Steps" && node.steps) {
      const activeStep =
        node.steps.find((s) => currentState === s.state || currentState.startsWith(`${s.state}.`)) ??
        node.steps[0];
      const stepTriggers = (activeStep?.triggers ?? []).map((t) =>
        this.projectTrigger(t, currentState, snap)
      );
      return {
        id: node.id,
        archetype: "Steps",
        activeStepState: activeStep?.state,
        stepStates: node.steps.map((s) => s.state),
        content: activeStep ? (this.projectNode(activeStep.content, currentState, snap) ?? undefined) : undefined,
        triggers: stepTriggers
      };
    }

    if (node.archetype === "Collection") {
      const collections = (snap.bundle["__collections"] as JsonObj | undefined) ?? {};
      const pageObj = (node.bindPort ? (collections[node.bindPort] as JsonObj | undefined) : undefined) ?? {};
      const rows = Array.isArray(pageObj["data"]) ? (pageObj["data"] as readonly JsonObj[]) : [];
      const totalCount = typeof pageObj["totalCount"] === "number" ? pageObj["totalCount"] : rows.length;
      const columns =
        node.uiDelta?.columns ??
        (rows[0] ? Object.keys(rows[0]).filter((k) => !k.startsWith("_")) : []);

      // Collect column semantics from any matching UIModel so Collection cells format money & lookups too
      const columnSemantics: Record<string, CompiledFieldSemantics> = {};
      for (const m of Object.values(this.skeleton.models)) {
        for (const colName of columns) {
          const sem = m.fields[colName]?.semantics;
          if (sem && !columnSemantics[colName]) {
            columnSemantics[colName] = sem;
          }
        }
      }

      // Project filter fields if filterModel (e.g. 'CockpitContext.filter') is configured
      let filterFields: ProjectedFieldNode[] | undefined;
      if (node.filterModel) {
        const [fRoot, fProp] = node.filterModel.split(".");
        const rootModel = fRoot ? this.skeleton.models[fRoot] : undefined;
        const filterObjDesc = fProp ? rootModel?.fields[fProp] : undefined;
        if (filterObjDesc?.properties) {
          const filterValues = (getPathValue(snap.bundle, node.filterModel) as JsonObj | undefined) ?? {};
          filterFields = Object.values(filterObjDesc.properties)
            .filter((fd) => fd.name !== "pageNumber" && fd.name !== "pageSize")
            .map((fd) => ({
              name: fd.name,
              labelKey: `${this.skeleton.moduleId}.filter.${fd.name}.label`,
              kind: fd.type,
              value: filterValues[fd.name] ?? "",
              visible: true,
              editable: true,
              required: false,
              valid: true,
              errors: [],
              enumValues: fd.enumValues
            }));
        }
      }

      let resolvedFilterIntent = node.filterIntent;
      if (!resolvedFilterIntent && node.filterModel) {
        const curStateNode = this.skeleton.machines["__ui__"]?.states[currentState];
        const matchingTr = Object.values(curStateNode?.transitions ?? {}).find(
          (tr) => tr.patchPath === node.filterModel
        );
        resolvedFilterIntent = matchingTr?.intent ?? "FILTER_CHANGED";
      }

      return {
        id: node.id,
        archetype: "Collection",
        columns,
        columnSemantics,
        filterModelPath: node.filterModel,
        filterIntent: resolvedFilterIntent,
        filterFields,
        rows,
        totalCount,
        rowIntent: node.rowIntent,
        triggers
      };
    }

    if (node.archetype === "Form" || node.archetype === "ReadView") {
      const modelId = node.model ?? "";
      const projectedFields = this.projectModelFields(
        modelId,
        node.uiDelta,
        node.archetype === "ReadView",
        snap
      );
      const fieldByName = new Map(projectedFields.map((f) => [f.name, f]));
      const groups = node.uiDelta?.groups?.map((g) => ({
        id: g.id,
        fields: g.fields
          .map((fName) => fieldByName.get(fName))
          .filter((f): f is ProjectedFieldNode => f !== undefined)
      }));

      return {
        id: node.id,
        archetype: node.archetype,
        model: modelId,
        customComponent: node.customComponent,
        fields: projectedFields,
        groups,
        triggers
      };
    }

    let regions: Record<string, ProjectedSurfaceNode> | undefined;
    if (node.regions) {
      regions = {};
      for (const [key, child] of Object.entries(node.regions)) {
        const proj = this.projectNode(child, currentState, snap);
        if (proj) regions[key] = proj;
      }
    }

    const content = node.content
      ? (this.projectNode(node.content, currentState, snap) ?? undefined)
      : undefined;

    return {
      id: node.id,
      archetype: node.archetype,
      customComponent: node.customComponent,
      triggers,
      regions,
      content
    };
  }

  private projectModelFields(
    modelId: string,
    uiDelta: CompiledSurfaceNode["uiDelta"],
    forceReadOnly: boolean,
    snap: FrontendStoreSnapshot
  ): ProjectedFieldNode[] {
    const modelPlan = this.skeleton.models[modelId];
    if (!modelPlan) return [];

    const principal = this.contextPort.principal();
    const now = this.contextPort.now();
    const scope: JsonObj = { ...snap.bundle, state: snap.state, principal, now };
    const modelData = (snap.bundle[modelId] as JsonObj | undefined) ?? {};
    const hiddenSet = new Set(uiDelta?.hidden ?? []);

    const orderedNames = uiDelta?.fields
      ? uiDelta.fields
      : Object.keys(modelPlan.fields);

    return orderedNames.map((fieldName) => {
      const desc = modelPlan.fields[fieldName]!;
      const policy = this.skeleton.fieldPolicies[`${modelId}.${fieldName}`];
      const val = getPathValue(modelData, fieldName);

      const visible =
        !hiddenSet.has(fieldName) &&
        (policy?.visibleWhen ? evalPredicate(policy.visibleWhen, scope, this.extensions) : true);

      const editable =
        !forceReadOnly &&
        !desc.readOnly &&
        (policy?.editableWhen ? evalPredicate(policy.editableWhen, scope, this.extensions) : true);

      const required =
        desc.required ||
        (policy?.requiredWhen ? evalPredicate(policy.requiredWhen, scope, this.extensions) : false);

      const errors: string[] = [];
      if (visible && required && (val === undefined || val === null || val === "")) {
        errors.push(`${this.skeleton.moduleId}.${modelId}.${fieldName}.required`);
      }
      if (visible && policy?.validWhen && !evalPredicate(policy.validWhen, scope, this.extensions)) {
        errors.push(policy.errorKey ?? `${modelId}.${fieldName}.invalid`);
      }
      const serverErrs = snap.serverErrorsByField[`${modelId}.${fieldName}`] ?? [];
      errors.push(...serverErrs);

      const kind = desc.semantics?.kind ?? desc.type;
      let lookupFilterParams: Record<string, string> | undefined;
      let lookupBlockedByMissingParent = false;
      if (desc.semantics?.dependsOn) {
        lookupFilterParams = {};
        for (const [queryParam, localParentField] of Object.entries(desc.semantics.dependsOn)) {
          const parentVal = getPathValue(modelData, localParentField);
          if (parentVal === undefined || parentVal === null || parentVal === "") {
            lookupBlockedByMissingParent = true;
          } else {
            lookupFilterParams[queryParam] = String(parentVal);
          }
        }
      }

      return {
        name: fieldName,
        labelKey: `${this.skeleton.moduleId}.${modelId}.${fieldName}.label`,
        kind,
        value: val,
        visible,
        editable,
        required,
        valid: errors.length === 0,
        errors,
        enumValues: desc.enumValues,
        minLength: desc.minLength,
        maxLength: desc.maxLength,
        minimum: desc.minimum,
        maximum: desc.maximum,
        semantics: desc.semantics,
        ...(lookupFilterParams && Object.keys(lookupFilterParams).length > 0
          ? { lookupFilterParams }
          : {}),
        ...(lookupBlockedByMissingParent ? { lookupBlockedByMissingParent: true } : {}),
        subFields: desc.properties,
        additionalProperties: desc.additionalProperties,
        itemDescriptor: desc.items,
        itemFields: desc.items?.properties,
        customWidget: uiDelta?.widgets?.[fieldName]
      };
    });
  }

  private projectTrigger(
    trigger: CompiledTriggerPlan,
    currentState: string,
    snap: FrontendStoreSnapshot
  ): ProjectedTriggerNode {
    const machine = this.skeleton.machines["__ui__"]!;
    const stateNode = machine.states[currentState];
    const transition = stateNode?.transitions[trigger.intent];
    const principal = this.contextPort.principal();
    const now = this.contextPort.now();

    if (!transition) {
      return {
        intent: trigger.intent,
        labelKey: `${this.skeleton.moduleId}.transitions.${trigger.intent}`,
        role: trigger.role,
        enabled: false,
        busy: false
      };
    }

    const busy = transition.effects.some((e) => snap.pendingPorts.includes(e.portId));
    const allowed = checkFrontendTransitionAllowed(
      transition,
      { ...snap.bundle, state: currentState },
      { principal, now },
      this.extensions
    ).allowed;

    return {
      intent: trigger.intent,
      labelKey: `${this.skeleton.moduleId}.transitions.${trigger.intent}`,
      role: trigger.role,
      enabled: allowed && !busy,
      busy
    };
  }
}

function matchesStateFilter(currentState: string, filterList: readonly string[] | undefined): boolean {
  if (!filterList || filterList.length === 0) return true;
  return filterList.some((prefix) => currentState === prefix || currentState.startsWith(`${prefix}.`));
}
