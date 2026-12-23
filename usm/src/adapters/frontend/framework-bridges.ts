import type { DispatchPort } from "../../kernel/ports.js";
import type { JsonObj } from "../../kernel/skeleton-types.js";
import type { FrontendStoreSnapshot, ReactiveSnapshotStore } from "./reactive-snapshot-store.js";
import type {
  DesignSystemRegistry,
  ProjectedFieldNode,
  ProjectedSurfaceNode,
  ProjectedTriggerNode,
  ProjectedViewTree,
  SurfaceProjector
} from "./surface-projector.js";

// --- 1. Minimal Structural React 18/19 Runtime Bridge (0 npm dependency on 'react'!) ---

export interface ReactRuntimeLike<TElement = unknown> {
  createElement(
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): TElement;
  useSyncExternalStore<TSnap>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => TSnap
  ): TSnap;
}

export interface ReactSlotComponents<TElement = unknown> {
  readonly Shell?: (props: { readonly root: TElement; readonly overlays: readonly TElement[] }) => TElement;
  readonly Workspace: (props: {
    readonly node: ProjectedSurfaceNode;
    readonly regions: Readonly<Record<string, TElement>>;
  }) => TElement;
  readonly Dialog: (props: {
    readonly node: ProjectedSurfaceNode;
    readonly content?: TElement;
    readonly triggers: readonly TElement[];
  }) => TElement;
  readonly Sheet?: (props: {
    readonly node: ProjectedSurfaceNode;
    readonly content?: TElement;
    readonly triggers: readonly TElement[];
  }) => TElement;
  readonly Section: (props: { readonly node: ProjectedSurfaceNode; readonly content?: TElement }) => TElement;
  readonly Steps: (props: {
    readonly node: ProjectedSurfaceNode;
    readonly activeStepContent?: TElement;
    readonly triggers: readonly TElement[];
  }) => TElement;
  readonly Collection: (props: {
    readonly node: ProjectedSurfaceNode;
    readonly onSelectRow: (rowId: string) => void;
  }) => TElement;
  readonly ReadView: (props: {
    readonly node: ProjectedSurfaceNode;
    readonly triggers: readonly TElement[];
  }) => TElement;
  readonly Form: (props: {
    readonly node: ProjectedSurfaceNode;
    readonly fields: readonly TElement[];
    readonly triggers: readonly TElement[];
  }) => TElement;
  readonly Field: (props: {
    readonly field: ProjectedFieldNode;
    readonly modelId: string;
    readonly onPatch: (nextValue: unknown) => void;
  }) => TElement;
  readonly CompositeList?: (props: {
    readonly field: ProjectedFieldNode;
    readonly modelId: string;
    readonly onPatch: (nextValue: unknown) => void;
  }) => TElement;
  readonly ActionBar: (props: { readonly triggers: readonly TElement[] }) => TElement;
  readonly ActionTrigger: (props: {
    readonly trigger: ProjectedTriggerNode;
    readonly onTrigger: () => void;
  }) => TElement;
  readonly FeedbackRegion: (props: { readonly snapshot: FrontendStoreSnapshot }) => TElement;
}

export function createReactUsmBridge<TElement = unknown>(opts: {
  readonly react: ReactRuntimeLike<TElement>;
  readonly slots: ReactSlotComponents<TElement>;
  readonly store: ReactiveSnapshotStore;
  readonly projector: SurfaceProjector;
  readonly machine: DispatchPort;
}): () => TElement {
  const { react, slots, store, projector, machine } = opts;

  const registry: DesignSystemRegistry<TElement> = {
    Workspace: (node, regions) => react.createElement(slots.Workspace, { node, regions }),
    Dialog: (node, content, triggers) =>
      react.createElement(slots.Dialog, { node, content, triggers }),
    Sheet: (node, content, triggers) =>
      react.createElement(slots.Sheet ?? slots.Dialog, { node, content, triggers }),
    Section: (node, content) => react.createElement(slots.Section, { node, content }),
    Steps: (node, activeStepContent, triggers) =>
      react.createElement(slots.Steps, { node, activeStepContent, triggers }),
    Collection: (node) =>
      react.createElement(slots.Collection, {
        node,
        onSelectRow: (rowId: string) => {
          if (node.rowIntent) {
            void machine.dispatch({ bindingId: node.rowIntent, payload: { value: rowId } });
          }
        }
      }),
    ReadView: (node, triggers) => react.createElement(slots.ReadView, { node, triggers }),
    Form: (node, fields, triggers) =>
      react.createElement(slots.Form, { node, fields, triggers }),
    Field: (field, modelId) =>
      react.createElement(slots.Field, {
        key: `${modelId}.${field.name}`,
        field,
        modelId,
        onPatch: (val: unknown) => {
          void machine.dispatch({
            bindingId: "__PATCH_MODEL__",
            payload: { model: modelId, patch: { [field.name]: val } }
          });
        }
      }),
    CompositeList: (field, modelId) =>
      react.createElement(slots.CompositeList ?? slots.Field, {
        key: `${modelId}.${field.name}`,
        field,
        modelId,
        onPatch: (val: unknown) => {
          void machine.dispatch({
            bindingId: "__PATCH_MODEL__",
            payload: { model: modelId, patch: { [field.name]: val } }
          });
        }
      }),
    ActionBar: (triggers) => react.createElement(slots.ActionBar, { triggers }),
    ActionTrigger: (trigger) =>
      react.createElement(slots.ActionTrigger, {
        key: trigger.intent,
        trigger,
        onTrigger: () => {
          void machine.dispatch({ bindingId: trigger.intent });
        }
      }),
    FeedbackRegion: (snapshot) => react.createElement(slots.FeedbackRegion, { snapshot })
  };

  return function UsmReactRoot(): TElement {
    react.useSyncExternalStore(
      (cb) => store.subscribe(cb),
      () => store.getSnapshot()
    );
    const views = projector.renderWithDesignSystem(registry);
    if (slots.Shell) {
      return react.createElement(slots.Shell, { root: views.root, overlays: views.overlays });
    }
    return react.createElement("div", { className: "usm-react-root" }, views.root, ...views.overlays);
  };
}

// --- 2. Minimal Structural Angular 17+/19 Signal Bridge (0 npm dependency on '@angular/core'!) ---

export interface WritableSignalLike<T> {
  (): T;
  set(value: T): void;
}

export interface AngularSignalRuntimeLike {
  signal<T>(initialValue: T): WritableSignalLike<T>;
  computed<T>(computation: () => T): () => T;
}

export interface AngularSignalUsmController<TView = ProjectedViewTree> {
  readonly snapshot: () => FrontendStoreSnapshot;
  readonly projectedTree: () => ProjectedViewTree;
  readonly renderedView: () => TView;
  readonly triggerIntent: (intent: string, payload?: JsonObj) => Promise<void>;
  readonly patchField: (model: string, field: string, value: unknown) => Promise<void>;
  readonly destroy: () => void;
}

export function createAngularSignalUsmBridge<TOut = ProjectedViewTree>(opts: {
  readonly ng: AngularSignalRuntimeLike;
  readonly store: ReactiveSnapshotStore;
  readonly projector: SurfaceProjector;
  readonly machine: DispatchPort;
  readonly registry?: DesignSystemRegistry<TOut>;
}): AngularSignalUsmController<
  TOut extends ProjectedViewTree ? ProjectedViewTree : { readonly root: TOut; readonly overlays: readonly TOut[] }
> {
  const snapSig = opts.ng.signal(opts.store.getSnapshot());
  const unsubscribe = opts.store.subscribe(() => {
    snapSig.set(opts.store.getSnapshot());
  });

  const projectedTree = opts.ng.computed(() => {
    snapSig(); // track signal dependency
    return opts.projector.project();
  });

  const renderedView = opts.ng.computed(() => {
    snapSig();
    if (opts.registry) {
      return opts.projector.renderWithDesignSystem(opts.registry);
    }
    return opts.projector.project();
  });

  return {
    snapshot: snapSig,
    projectedTree,
    renderedView: renderedView as AngularSignalUsmController<never>["renderedView"],
    triggerIntent: async (intent, payload) => {
      await opts.machine.dispatch({ bindingId: intent, payload });
    },
    patchField: async (model, field, value) => {
      await opts.machine.dispatch({
        bindingId: "__PATCH_MODEL__",
        payload: { model, patch: { [field]: value } }
      });
    },
    destroy: () => {
      unsubscribe();
    }
  };
}
