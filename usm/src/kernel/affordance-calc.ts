import { evalPredicate, getPathValue } from "./json-logic.js";
import type { ExtensionPort, PrincipalContext } from "./ports.js";
import type {
  CompiledMachinePlan,
  CompiledTransitionPlan,
  JsonObj
} from "./skeleton-types.js";

export function computeAllowedActions(
  machine: CompiledMachinePlan,
  currentState: string,
  entityData: JsonObj,
  context: { readonly principal: PrincipalContext; readonly now: string },
  extensions?: ExtensionPort
): string[] {
  const stateNode = machine.states[currentState];
  if (!stateNode || stateNode.final) return [];

  const scope: JsonObj = {
    entity: entityData,
    state: currentState,
    principal: context.principal,
    now: context.now
  };

  const allowed: string[] = [];
  const seen = new Set<string>();

  for (const transition of Object.values(stateNode.transitions)) {
    const opId = transition.advertisedOperationId;
    if (!opId || seen.has(opId)) continue;
    if (!evalPredicate(transition.accessAst, scope, extensions)) continue;
    if (!evalPredicate(transition.guardAst, scope, extensions)) continue;
    seen.add(opId);
    allowed.push(opId);
  }

  return allowed;
}

export function checkFrontendTransitionAllowed(
  transition: CompiledTransitionPlan,
  modelsSnapshot: JsonObj,
  context: { readonly principal: PrincipalContext; readonly now: string },
  extensions?: ExtensionPort
): { readonly allowed: boolean; readonly reason?: "FORBIDDEN" | "GUARD_FAILED" } {
  // 1. HATEOAS-light Delta = 0 affordance check against _actions of the loaded model
  if (transition.affordanceCheck) {
    const { model, operationId, affordanceField } = transition.affordanceCheck;
    const actions = getPathValue(modelsSnapshot, `${model}.${affordanceField}`);
    if (!Array.isArray(actions) || !actions.includes(operationId)) {
      return { allowed: false, reason: "FORBIDDEN" };
    }
  }

  // 2. Local JSONLogic guard check
  const scope: JsonObj = {
    ...modelsSnapshot,
    principal: context.principal,
    now: context.now
  };
  if (!evalPredicate(transition.accessAst, scope, extensions)) {
    return { allowed: false, reason: "FORBIDDEN" };
  }
  if (!evalPredicate(transition.guardAst, scope, extensions)) {
    return { allowed: false, reason: "GUARD_FAILED" };
  }

  return { allowed: true };
}
