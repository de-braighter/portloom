import type { FlowDefinition, FlowOutcome, Slice } from "../spec/model.js";
import { emptyProjection } from "../spec/model.js";

const ALL_CRUD_VERBS = ["create", "read", "update", "delete", "search", "upsert"] as const;

/**
 * Desugars crud.* / custom.* presets and binding.http.ops into canonical FlowDefinitions.
 */
export function expandSliceFlows(
  slice: Slice,
  customTemplates: Map<string, FlowDefinition>,
): Map<string, FlowDefinition> {
  const expanded = new Map<string, FlowDefinition>();

  for (const tpl of slice.templates) {
    if (tpl === "crud.all") {
      for (const verb of ALL_CRUD_VERBS) {
        expanded.set(verb, buildCrudFlow(slice, verb));
      }
    } else if (tpl.startsWith("crud.")) {
      const verb = tpl.slice("crud.".length);
      expanded.set(verb, buildCrudFlow(slice, verb));
    } else {
      const custom = customTemplates.get(tpl);
      if (custom) {
        expanded.set(tpl, { ...custom, name: tpl });
      }
    }
  }

  if (slice.http) {
    for (const opName of slice.http.opOrder) {
      const op = slice.http.ops.get(opName);
      if (!op || expanded.has(op.name)) continue;
      expanded.set(op.name, {
        name: op.name,
        input: op.request,
        when: { stateIn: [], guards: [], blockedReason: "" },
        load: new Map(),
        loadOrder: [],
        decide: "",
        on: new Map(),
        onOrder: [],
        outcome: { toState: "", mutator: "", commit: "none", emit: [] },
        outOverrideHook: "",
      });
    }
  }

  for (const [name, flow] of slice.flows) {
    expanded.set(name, flow);
  }
  return expanded;
}

function buildCrudFlow(slice: Slice, verb: string): FlowDefinition {
  let commit: FlowOutcome["commit"] = "none";
  switch (verb) {
    case "create":
      commit = "insert";
      break;
    case "update":
      commit = "update";
      break;
    case "upsert":
      commit = "upsert";
      break;
    case "delete":
      commit = "delete";
      break;
    default:
      commit = "none";
  }
  const initialState = verb === "create" && slice.state ? slice.state.initial : "";
  return {
    name: verb,
    input: emptyProjection(),
    when: { stateIn: [], guards: [], blockedReason: "" },
    load: new Map(),
    loadOrder: [],
    decide: "",
    on: new Map(),
    onOrder: [],
    outcome: { toState: initialState, mutator: "", commit, emit: [] },
    outOverrideHook: "",
  };
}
