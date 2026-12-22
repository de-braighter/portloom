import { checkFrontendTransitionAllowed } from "../../kernel/affordance-calc.js";
import { evalJsonLogic, evalPredicate, getPathValue } from "../../kernel/json-logic.js";
import type { ExtensionPort, RuntimeContextPort } from "../../kernel/ports.js";
import type {
  ApplicationSkeleton,
  CompiledFieldDescriptor,
  CompiledFieldSemantics,
  CompiledSurfaceNode,
  CompiledThemePlan,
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
  readonly hideWhenDisabled?: boolean;
}

export interface ProjectedShellBanner {
  readonly id: string;
  readonly tone: "amber" | "amber-subtle" | "violet" | "sky" | "muted";
  readonly collapsible?: boolean;
  readonly defaultOpen?: boolean;
  readonly summaryKey?: string;
  readonly strongKey?: string;
  readonly textKey: string;
  readonly metaKey?: string;
  readonly metaText?: string;
}

export interface ProjectedShellNavItem {
  readonly id: string;
  readonly trigger: ProjectedTriggerNode;
  readonly active: boolean;
  readonly badgeCount?: number;
}

export interface ProjectedShellPlan {
  readonly brandIcon?: string;
  readonly titleKey: string;
  readonly subtitleKey?: string;
  readonly topBanner?: {
    readonly tone: "amber" | "violet" | "sky";
    readonly strongKey?: string;
    readonly textKey: string;
  };
  readonly banners: readonly ProjectedShellBanner[];
  readonly nav: readonly ProjectedShellNavItem[];
}

export interface ProjectedTabNode {
  readonly id: string;
  readonly labelKey: string;
  readonly hasDot: boolean;
  readonly badgeCount?: number;
  readonly triggers: readonly ProjectedTriggerNode[];
  readonly content: ProjectedSurfaceNode;
}

export interface ProjectedKpiSegment {
  readonly count: number;
  readonly tone: string;
  readonly label?: string;
}

export interface ProjectedKpiNode {
  readonly id: string;
  readonly labelKey: string;
  readonly rawValue: unknown;
  readonly format: "text" | "number" | "chf" | "percent" | "dateCh";
  readonly tone: "neutral" | "good" | "warn" | "error";
  readonly noteKey?: string;
  readonly noteText?: string;
  readonly barShare?: number;
  readonly barMarker?: number;
  readonly segments?: readonly ProjectedKpiSegment[];
}

export interface ProjectedSurfaceNode {
  readonly id?: string;
  readonly archetype: CompiledSurfaceNode["archetype"];
  readonly model?: string;
  readonly customComponent?: string;
  readonly headingKey?: string;
  readonly headingText?: string;
  readonly subtitleKey?: string;
  readonly subtitleText?: string;
  readonly badgeValue?: string;
  readonly descriptionKey?: string;
  readonly textKey?: string;
  readonly textValue?: string;
  readonly tone?: "amber" | "sky" | "red" | "emerald" | "violet" | "muted";
  readonly uiDelta?: CompiledSurfaceNode["uiDelta"];
  readonly fields?: readonly ProjectedFieldNode[];
  readonly groups?: readonly {
    readonly id: string;
    readonly headingKey?: string;
    readonly fields: readonly ProjectedFieldNode[];
  }[];
  readonly columns?: readonly string[];
  readonly columnSemantics?: Readonly<Record<string, CompiledFieldSemantics>>;
  readonly filterModelPath?: string;
  readonly filterIntent?: string;
  readonly filterFields?: readonly ProjectedFieldNode[];
  readonly rows?: readonly JsonObj[];
  readonly totalCount?: number;
  readonly rowIntent?: string;
  readonly rowIdField?: string;
  readonly activeStepState?: string;
  readonly stepStates?: readonly string[];
  readonly tabs?: readonly ProjectedTabNode[];
  readonly kpis?: readonly ProjectedKpiNode[];
  readonly items?: readonly ProjectedSurfaceNode[];
  readonly triggers: readonly ProjectedTriggerNode[];
  readonly regions?: Readonly<Record<string, ProjectedSurfaceNode>>;
  readonly content?: ProjectedSurfaceNode;
}

export interface ProjectedViewTree {
  readonly state: string;
  readonly theme?: CompiledThemePlan;
  readonly shell?: ProjectedShellPlan;
  readonly root: ProjectedSurfaceNode;
  readonly activeOverlays: readonly ProjectedSurfaceNode[];
  readonly notifications: FrontendStoreSnapshot["notifications"];
}

// --- The Design System Registry Contract (backward-compatible 12 core slots + optional rich layout slots) ---
export interface DesignSystemRegistry<TOut> {
  Workspace(node: ProjectedSurfaceNode, regions: Readonly<Record<string, TOut>>, shell?: TOut): TOut;
  Shell?(shell: ProjectedShellPlan): TOut;
  PageHeader?(node: ProjectedSurfaceNode, triggers: readonly TOut[]): TOut;
  KpiGrid?(node: ProjectedSurfaceNode): TOut;
  Stack?(node: ProjectedSurfaceNode, items: readonly TOut[]): TOut;
  Banner?(node: ProjectedSurfaceNode, triggers: readonly TOut[]): TOut;
  Tabs?(
    node: ProjectedSurfaceNode,
    tabs: readonly {
      readonly tab: ProjectedTabNode;
      readonly content: TOut;
      readonly triggers: readonly TOut[];
    }[]
  ): TOut;
  Dialog(node: ProjectedSurfaceNode, content: TOut | undefined, triggers: readonly TOut[]): TOut;
  Sheet(node: ProjectedSurfaceNode, content: TOut | undefined, triggers: readonly TOut[]): TOut;
  Section(node: ProjectedSurfaceNode, content: TOut | undefined, triggers?: readonly TOut[]): TOut;
  Steps(node: ProjectedSurfaceNode, activeStepContent: TOut | undefined, triggers: readonly TOut[]): TOut;
  Collection(node: ProjectedSurfaceNode, triggers?: readonly TOut[]): TOut;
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

  private buildEvalScope(currentState: string, snap: FrontendStoreSnapshot, modelId?: string): JsonObj {
    const principal = this.contextPort.principal();
    const now = this.contextPort.now();
    const modelObj = modelId ? ((snap.bundle[modelId] as JsonObj | undefined) ?? {}) : undefined;
    return {
      ...snap.bundle,
      ...(modelObj ? { entity: modelObj } : {}),
      state: currentState,
      principal,
      now
    };
  }

  project(): ProjectedViewTree {
    const snap = this.store.getSnapshot();
    const machine = this.skeleton.machines["__ui__"]!;
    const currentState = snap.state || machine.initialState;
    const surfaces = this.skeleton.adapterPlans.surfaces;
    if (!surfaces) {
      throw new Error(`No surfaces compiled in FrontendModule '${this.skeleton.moduleId}'`);
    }

    const scope = this.buildEvalScope(currentState, snap);
    let shell: ProjectedShellPlan | undefined;
    if (surfaces.shell) {
      const sPlan = surfaces.shell;
      const banners: ProjectedShellBanner[] = [];
      for (const b of sPlan.banners ?? []) {
        if (b.visibleWhen && !evalPredicate(b.visibleWhen, scope, this.extensions)) {
          continue;
        }
        const metaRaw = b.metaExpr ? evalJsonLogic(b.metaExpr, scope, this.extensions) : undefined;
        banners.push({
          id: b.id,
          tone: b.tone,
          ...(b.collapsible !== undefined ? { collapsible: b.collapsible } : {}),
          ...(b.defaultOpen !== undefined ? { defaultOpen: b.defaultOpen } : {}),
          ...(b.summaryKey ? { summaryKey: b.summaryKey } : {}),
          ...(b.strongKey ? { strongKey: b.strongKey } : {}),
          textKey: b.textKey,
          ...(b.metaKey ? { metaKey: b.metaKey } : {}),
          ...(metaRaw !== undefined && metaRaw !== null && String(metaRaw) !== ""
            ? { metaText: String(metaRaw) }
            : {})
        });
      }

      const nav: ProjectedShellNavItem[] = [];
      for (const n of sPlan.nav ?? []) {
        if (n.visibleWhen && !evalPredicate(n.visibleWhen, scope, this.extensions)) {
          continue;
        }
        const trig = this.projectTrigger(
          {
            intent: n.intent,
            role: "neutral",
            ...(n.labelKey ? { labelKey: n.labelKey } : {})
          },
          currentState,
          snap
        );
        const badgeVal = n.badgeExpr ? evalJsonLogic(n.badgeExpr, scope, this.extensions) : undefined;
        const badgeNum = typeof badgeVal === "number" && Number.isFinite(badgeVal) ? badgeVal : 0;
        nav.push({
          id: n.id,
          trigger: trig,
          active: n.activeInStates ? matchesStateFilter(currentState, n.activeInStates) : false,
          ...(badgeNum > 0 ? { badgeCount: badgeNum } : {})
        });
      }

      shell = {
        ...(sPlan.brandIcon ? { brandIcon: sPlan.brandIcon } : {}),
        titleKey: sPlan.titleKey,
        ...(sPlan.subtitleKey ? { subtitleKey: sPlan.subtitleKey } : {}),
        ...(sPlan.topBanner ? { topBanner: sPlan.topBanner } : {}),
        banners,
        nav
      };
    }

    const root =
      this.projectNode(surfaces.root, currentState, snap) ?? {
        archetype: "Workspace",
        triggers: []
      };
    const activeOverlays = surfaces.overlays
      .filter((ov) => matchesStateFilter(currentState, ov.activeInStates))
      .map((ov) => this.projectNode(ov, currentState, snap))
      .filter((n): n is ProjectedSurfaceNode => n !== null);

    return {
      state: currentState,
      ...(surfaces.theme ? { theme: surfaces.theme } : {}),
      ...(shell ? { shell } : {}),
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
    const renderedShell =
      projected.shell && registry.Shell ? registry.Shell(projected.shell) : undefined;
    return {
      root: this.renderNode(projected.root, registry, snap, renderedShell),
      overlays: projected.activeOverlays.map((ov) => this.renderNode(ov, registry, snap))
    };
  }

  private renderTriggers<TOut>(
    node: ProjectedSurfaceNode,
    reg: DesignSystemRegistry<TOut>,
    overrideList?: readonly ProjectedTriggerNode[]
  ): readonly TOut[] {
    const hideDisabled = Boolean(node.uiDelta?.hideDisabledTriggers);
    const list = overrideList ?? node.triggers;
    return list
      .filter((t) => !(t.hideWhenDisabled || hideDisabled) || t.enabled || t.busy)
      .map((t) => reg.ActionTrigger(t));
  }

  private renderNode<TOut>(
    node: ProjectedSurfaceNode,
    reg: DesignSystemRegistry<TOut>,
    snap: FrontendStoreSnapshot,
    renderedShell?: TOut
  ): TOut {
    const renderedTriggers = this.renderTriggers(node, reg);

    switch (node.archetype) {
      case "Workspace": {
        const renderedRegions: Record<string, TOut> = {};
        for (const [k, child] of Object.entries(node.regions ?? {})) {
          renderedRegions[k] = this.renderNode(child, reg, snap);
        }
        return reg.Workspace(node, renderedRegions, renderedShell);
      }
      case "PageHeader":
        if (reg.PageHeader) {
          return reg.PageHeader(node, renderedTriggers);
        }
        return reg.Section(node, undefined, renderedTriggers);
      case "KpiGrid":
        if (reg.KpiGrid) {
          return reg.KpiGrid(node);
        }
        return reg.Section(node, undefined, renderedTriggers);
      case "Stack": {
        const children = (node.items ?? []).map((it) => this.renderNode(it, reg, snap));
        if (reg.Stack) {
          return reg.Stack(node, children);
        }
        return reg.Section(node, children[0], renderedTriggers);
      }
      case "Banner":
        if (reg.Banner) {
          return reg.Banner(node, renderedTriggers);
        }
        return reg.Section(node, undefined, renderedTriggers);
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
      case "Split": {
        let inner: TOut | undefined;
        if (node.content) {
          inner = this.renderNode(node.content, reg, snap);
        } else if (node.items && node.items.length > 0 && reg.Stack) {
          inner = reg.Stack(
            node,
            node.items.map((it) => this.renderNode(it, reg, snap))
          );
        }
        return reg.Section(node, inner, renderedTriggers);
      }
      case "Tabs": {
        if (node.tabs && node.tabs.length > 0 && reg.Tabs) {
          const renderedTabs = node.tabs.map((tb) => ({
            tab: tb,
            content: this.renderNode(tb.content, reg, snap),
            triggers: this.renderTriggers(node, reg, tb.triggers)
          }));
          return reg.Tabs(node, renderedTabs);
        }
        return reg.Steps(
          node,
          node.content ? this.renderNode(node.content, reg, snap) : undefined,
          renderedTriggers
        );
      }
      case "Steps":
        return reg.Steps(
          node,
          node.content ? this.renderNode(node.content, reg, snap) : undefined,
          renderedTriggers
        );
      case "Collection":
        return reg.Collection(node, renderedTriggers);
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
    const scope = this.buildEvalScope(currentState, snap, node.model);
    if (node.visibleWhen && !evalPredicate(node.visibleWhen, scope, this.extensions)) {
      return null;
    }

    const modelData = node.model ? ((snap.bundle[node.model] as JsonObj | undefined) ?? {}) : {};
    const triggers = (node.triggers ?? []).map((t) => this.projectTrigger(t, currentState, snap));

    let headingText: string | undefined;
    if (node.headingExpr) {
      const hVal = evalJsonLogic(node.headingExpr, scope, this.extensions);
      if (hVal !== undefined && hVal !== null && String(hVal) !== "") headingText = String(hVal);
    } else if (node.headingFrom) {
      const hVal = getPathValue(modelData, node.headingFrom) ?? getPathValue(snap.bundle, node.headingFrom);
      if (hVal !== undefined && hVal !== null && String(hVal) !== "") headingText = String(hVal);
    }

    let subtitleText: string | undefined;
    if (node.subtitleExpr) {
      const sVal = evalJsonLogic(node.subtitleExpr, scope, this.extensions);
      if (sVal !== undefined && sVal !== null && String(sVal) !== "") subtitleText = String(sVal);
    }

    let badgeValue: string | undefined;
    if (node.badgeField) {
      const bVal = getPathValue(modelData, node.badgeField) ?? getPathValue(snap.bundle, node.badgeField);
      if (bVal !== undefined && bVal !== null && String(bVal) !== "") badgeValue = String(bVal);
    }

    let textValue: string | undefined;
    if (node.textExpr) {
      const tVal = evalJsonLogic(node.textExpr, scope, this.extensions);
      if (tVal !== undefined && tVal !== null && String(tVal) !== "") textValue = String(tVal);
    }

    const commonMeta = {
      ...(node.id ? { id: node.id } : {}),
      ...(node.model ? { model: node.model } : {}),
      ...(node.headingKey ? { headingKey: node.headingKey } : {}),
      ...(headingText ? { headingText } : {}),
      ...(node.subtitleKey ? { subtitleKey: node.subtitleKey } : {}),
      ...(subtitleText ? { subtitleText } : {}),
      ...(badgeValue ? { badgeValue } : {}),
      ...(node.descriptionKey ? { descriptionKey: node.descriptionKey } : {}),
      ...(node.textKey ? { textKey: node.textKey } : {}),
      ...(textValue ? { textValue } : {}),
      ...(node.tone ? { tone: node.tone } : {}),
      ...(node.uiDelta ? { uiDelta: node.uiDelta } : {}),
      ...(node.rowIntent ? { rowIntent: node.rowIntent } : {}),
      ...(node.rowIdField ? { rowIdField: node.rowIdField } : {})
    };

    if (node.archetype === "Tabs" && node.tabs && node.tabs.length > 0) {
      const projectedTabs: ProjectedTabNode[] = [];
      for (const tb of node.tabs) {
        if (tb.visibleWhen && !evalPredicate(tb.visibleWhen, scope, this.extensions)) {
          continue;
        }
        const tabContent = this.projectNode(tb.content, currentState, snap);
        if (!tabContent) continue;
        const hasDot = tb.dotWhen ? evalPredicate(tb.dotWhen, scope, this.extensions) : false;
        const badgeVal = tb.badgeExpr ? evalJsonLogic(tb.badgeExpr, scope, this.extensions) : undefined;
        const badgeNum = typeof badgeVal === "number" && Number.isFinite(badgeVal) ? badgeVal : 0;
        projectedTabs.push({
          id: tb.id,
          labelKey: tb.labelKey ?? `${this.skeleton.moduleId}.tabs.${tb.id}`,
          hasDot,
          ...(badgeNum > 0 ? { badgeCount: badgeNum } : {}),
          triggers: (tb.triggers ?? []).map((t) => this.projectTrigger(t, currentState, snap)),
          content: tabContent
        });
      }
      return {
        ...commonMeta,
        archetype: "Tabs",
        tabs: projectedTabs,
        triggers
      };
    }

    if (node.archetype === "KpiGrid" && node.kpis) {
      const projectedKpis: ProjectedKpiNode[] = node.kpis.map((kp) => {
        const rawValue = kp.valueExpr
          ? evalJsonLogic(kp.valueExpr, scope, this.extensions)
          : kp.valueFrom
            ? (getPathValue(modelData, kp.valueFrom) ?? getPathValue(snap.bundle, kp.valueFrom))
            : undefined;
        const evalTone = kp.toneExpr ? evalJsonLogic(kp.toneExpr, scope, this.extensions) : undefined;
        const tone: ProjectedKpiNode["tone"] =
          evalTone === "good" || evalTone === "warn" || evalTone === "error" || evalTone === "neutral"
            ? evalTone
            : (kp.tone ?? "neutral");
        const noteRaw = kp.noteExpr ? evalJsonLogic(kp.noteExpr, scope, this.extensions) : undefined;
        const shareRaw = kp.barShareExpr
          ? evalJsonLogic(kp.barShareExpr, scope, this.extensions)
          : undefined;
        const barShare =
          typeof shareRaw === "number" && Number.isFinite(shareRaw) ? shareRaw : undefined;
        const segsRaw = kp.segmentsExpr
          ? evalJsonLogic(kp.segmentsExpr, scope, this.extensions)
          : undefined;
        const segments: ProjectedKpiSegment[] | undefined = Array.isArray(segsRaw)
          ? segsRaw
              .filter((s): s is JsonObj => Boolean(s && typeof s === "object"))
              .map((s) => ({
                count: Number(s["count"] ?? 0),
                tone: String(s["tone"] ?? "draft"),
                ...(typeof s["label"] === "string" ? { label: s["label"] } : {})
              }))
              .filter((s) => s.count > 0)
          : undefined;

        return {
          id: kp.id,
          labelKey: kp.labelKey,
          rawValue,
          format: kp.format ?? "text",
          tone,
          ...(kp.noteKey ? { noteKey: kp.noteKey } : {}),
          ...(noteRaw !== undefined && noteRaw !== null && String(noteRaw) !== ""
            ? { noteText: String(noteRaw) }
            : {}),
          ...(barShare !== undefined ? { barShare } : {}),
          ...(kp.barMarker !== undefined ? { barMarker: kp.barMarker } : {}),
          ...(segments && segments.length > 0 ? { segments } : {})
        };
      });

      return {
        ...commonMeta,
        archetype: "KpiGrid",
        kpis: projectedKpis,
        triggers
      };
    }

    if (node.archetype === "Steps" && node.steps) {
      const activeStep =
        node.steps.find((s) => currentState === s.state || currentState.startsWith(`${s.state}.`)) ??
        node.steps[0];
      const stepTriggers = (activeStep?.triggers ?? []).map((t) =>
        this.projectTrigger(t, currentState, snap)
      );
      return {
        ...commonMeta,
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
        ...commonMeta,
        archetype: "Collection",
        columns,
        columnSemantics,
        filterModelPath: node.filterModel,
        filterIntent: resolvedFilterIntent,
        filterFields,
        rows,
        totalCount,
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
        ...(g.headingKey ? { headingKey: g.headingKey } : {}),
        fields: g.fields
          .map((fName) => fieldByName.get(fName))
          .filter((f): f is ProjectedFieldNode => f !== undefined)
      }));

      return {
        ...commonMeta,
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

    const items = node.items
      ? node.items
          .map((it) => this.projectNode(it, currentState, snap))
          .filter((n): n is ProjectedSurfaceNode => n !== null)
      : undefined;

    return {
      ...commonMeta,
      archetype: node.archetype,
      customComponent: node.customComponent,
      triggers,
      regions,
      content,
      ...(items ? { items } : {})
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

    const groupFieldList = uiDelta?.groups ? uiDelta.groups.flatMap((g) => g.fields) : undefined;
    const orderedNames = uiDelta?.fields
      ? uiDelta.fields
      : groupFieldList
        ? [...new Set(groupFieldList)]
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
    const labelKey = trigger.labelKey ?? `${this.skeleton.moduleId}.transitions.${trigger.intent}`;

    if (!transition) {
      return {
        intent: trigger.intent,
        labelKey,
        role: trigger.role,
        enabled: false,
        busy: false,
        ...(trigger.hideWhenDisabled ? { hideWhenDisabled: true } : {})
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
      labelKey,
      role: trigger.role,
      enabled: allowed && !busy,
      busy,
      ...(trigger.hideWhenDisabled ? { hideWhenDisabled: true } : {})
    };
  }
}

function matchesStateFilter(currentState: string, filterList: readonly string[] | undefined): boolean {
  if (!filterList || filterList.length === 0) return true;
  return filterList.some((prefix) => currentState === prefix || currentState.startsWith(`${prefix}.`));
}
