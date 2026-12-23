import { evalJsonLogic, getPathValue } from "./json-logic.js";
import type { ExtensionPort } from "./ports.js";
import type { CompiledDeltaPlan, CompiledModelPlan, JsonObj } from "./skeleton-types.js";

export function setPathValue(target: JsonObj, dottedPath: string, value: unknown): void {
  const parts = dottedPath.split(".");
  let cursor: JsonObj = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    const existing = cursor[part];
    if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
      const next: JsonObj = {};
      cursor[part] = next;
      cursor = next;
    } else {
      cursor = existing as JsonObj;
    }
  }
  const leaf = parts[parts.length - 1];
  if (leaf) {
    cursor[leaf] = value;
  }
}

export function projectDelta(
  source: JsonObj | undefined,
  plan: CompiledDeltaPlan,
  extensions?: ExtensionPort
): JsonObj {
  const input = source ?? {};
  if (plan.customMapper) {
    if (!extensions) {
      throw new Error(`ExtensionPort required for customMapper '${plan.customMapper}'`);
    }
    const mapped = extensions.callMapper(plan.customMapper, input);
    return filterToWhitelist(mapped, plan.targetWhitelist);
  }

  const whitelistSet = new Set(plan.targetWhitelist);
  const renamedSourceRoots = new Set<string>();
  const result: JsonObj = {};

  // 1. Explicit renames (supports nested flatten/unflatten paths)
  for (const [sourcePath, targetPath] of Object.entries(plan.renames)) {
    const topTarget = targetPath.split(".")[0]!;
    if (!whitelistSet.has(topTarget) && !whitelistSet.has(targetPath)) {
      continue;
    }
    renamedSourceRoots.add(sourcePath);
    const rawVal = getPathValue(input, sourcePath);
    if (rawVal !== undefined) {
      setPathValue(result, targetPath, applyEnumMap(targetPath, rawVal, plan));
    }
  }

  // 2. Default 1:1 copy strictly intersected with targetWhitelist
  for (const allowedField of plan.targetWhitelist) {
    if (renamedSourceRoots.has(allowedField)) continue;
    const existing = getPathValue(result, allowedField);
    if (existing !== undefined) continue;

    const rawVal = getPathValue(input, allowedField);
    if (rawVal !== undefined) {
      setPathValue(result, allowedField, applyEnumMap(allowedField, rawVal, plan));
    }
  }

  // 3. Defaults for missing target fields
  for (const [targetPath, defaultVal] of Object.entries(plan.defaults)) {
    const topTarget = targetPath.split(".")[0]!;
    if (!whitelistSet.has(topTarget) && !whitelistSet.has(targetPath)) continue;
    if (getPathValue(result, targetPath) === undefined) {
      setPathValue(result, targetPath, structuredClone(defaultVal));
    }
  }

  // 4. Constants always override
  for (const [targetPath, constVal] of Object.entries(plan.constants)) {
    const topTarget = targetPath.split(".")[0]!;
    if (!whitelistSet.has(topTarget) && !whitelistSet.has(targetPath)) continue;
    setPathValue(result, targetPath, structuredClone(constVal));
  }

  return result;
}

function applyEnumMap(targetField: string, value: unknown, plan: CompiledDeltaPlan): unknown {
  const map = plan.enumMaps[targetField];
  if (map && typeof value === "string" && Object.hasOwn(map, value)) {
    return map[value];
  }
  return structuredClone(value);
}

function filterToWhitelist(obj: JsonObj, whitelist: readonly string[]): JsonObj {
  const out: JsonObj = {};
  for (const key of whitelist) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
      out[key] = structuredClone(obj[key]);
    }
  }
  return out;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key)) return false;
    if (!deepEqual((a as JsonObj)[key], (b as JsonObj)[key])) return false;
  }
  return true;
}

export function computeFieldDiff(before: JsonObj, after: JsonObj): JsonObj {
  const diff: JsonObj = {};
  const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of allKeys) {
    if (!deepEqual(before[key], after[key])) {
      diff[key] = structuredClone(after[key]);
    }
  }
  return diff;
}

export const AUDIT_REDACTED_PLACEHOLDER = "[REDACTED]";

export function redactSensitiveDiff(
  diff: JsonObj,
  sensitiveFields: readonly string[] | undefined
): JsonObj {
  if (!sensitiveFields || sensitiveFields.length === 0) {
    return diff;
  }
  const cloned = structuredClone(diff);
  for (const dottedPath of sensitiveFields) {
    const parts = dottedPath.split(".");
    let cursor: unknown = cloned;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
        cursor = undefined;
        break;
      }
      cursor = (cursor as JsonObj)[parts[i]!];
    }
    const leaf = parts[parts.length - 1];
    if (
      leaf &&
      cursor &&
      typeof cursor === "object" &&
      !Array.isArray(cursor) &&
      Object.hasOwn(cursor, leaf) &&
      (cursor as JsonObj)[leaf] !== undefined
    ) {
      (cursor as JsonObj)[leaf] = AUDIT_REDACTED_PLACEHOLDER;
    }
  }
  return cloned;
}

export function applyModelDerivations(
  modelPlan: CompiledModelPlan | undefined,
  entityData: JsonObj,
  scopeRoot: JsonObj,
  extensions?: ExtensionPort
): JsonObj {
  if (!modelPlan || modelPlan.derivationOrder.length === 0) {
    return entityData;
  }
  const next: JsonObj = { ...entityData };
  for (const fieldName of modelPlan.derivationOrder) {
    const ast = modelPlan.derivations[fieldName];
    if (ast !== undefined) {
      const evalScope: JsonObj = {
        ...scopeRoot,
        entity: next,
        [modelPlan.id]: next
      };
      next[fieldName] = evalJsonLogic(ast, evalScope, extensions);
    }
  }
  return next;
}
