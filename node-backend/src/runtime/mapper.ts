import type { JsonRecord } from "../core/types.js";
import { resolveSchemaRef, type Slice, type SpecDocument } from "../spec/model.js";
import type { HookRegistry } from "./hooks.js";

function isMappedFromWire(slice: Slice, fieldName: string): boolean {
  const rule = slice.model.map.get(fieldName);
  if (!rule || rule.ignore) return false;
  return Boolean(rule.converterHook || rule.from || rule.fields.length > 0);
}

/**
 * Computes all server-owned fields for a slice that wire input must never set or overwrite.
 */
export function serverOwnedFields(slice: Slice): Set<string> {
  const owned = new Set<string>();
  if (slice.key) {
    owned.add(slice.key);
  }
  if (slice.state?.field) {
    owned.add(slice.state.field);
  }
  for (const k of slice.model.addFields.keys()) {
    if (!isMappedFromWire(slice, k)) {
      owned.add(k);
    }
  }
  if (slice.relational) {
    if (slice.relational.optimisticLockColumn) {
      owned.add(slice.relational.optimisticLockColumn);
    }
    if (slice.relational.optimisticLockEnabled) {
      owned.add("version");
    }
  }
  if (slice.document?.optimisticLock) {
    owned.add("version");
  }
  return owned;
}

/**
 * Projects an incoming wire DTO onto a slice's domain aggregate map, stripping
 * server-owned fields from wire input, running projection.map converters, and
 * applying defaults AFTER input.
 */
export function mapWireToDomain(
  _doc: SpecDocument,
  slice: Slice,
  hooks: HookRegistry,
  input: JsonRecord | null,
  defaults: JsonRecord | null,
): JsonRecord {
  const out: JsonRecord = {};
  const exclude = new Set(slice.model.exclude);
  const owned = serverOwnedFields(slice);
  if (input) {
    for (const [k, v] of Object.entries(input)) {
      if (exclude.has(k) || owned.has(k) || slice.model.addFields.has(k)) continue;
      out[k] = deepClone(v);
    }
  }

  for (const [target, rule] of slice.model.map) {
    if (rule.ignore || owned.has(target)) continue;
    if (rule.converterHook) {
      const converter = hooks.getConverter(rule.converterHook);
      if (!converter) {
        throw new Error(`missing converter hook '${rule.converterHook}' for target field '${target}'`);
      }
      const fieldsMap: JsonRecord = {};
      if (rule.fields.length > 0) {
        for (const f of rule.fields) {
          fieldsMap[f] = readPath(input, f);
        }
      } else if (rule.from) {
        fieldsMap[rule.from] = readPath(input, rule.from);
      } else {
        fieldsMap[target] = readPath(input, target);
      }
      out[target] = converter.toRight(fieldsMap);
    } else if (rule.from) {
      const val = readPath(input, rule.from);
      if (val !== undefined && val !== null) {
        out[target] = deepClone(val);
      } else if (rule.defaultValue !== undefined) {
        out[target] = deepClone(rule.defaultValue);
      }
    } else if (rule.defaultValue !== undefined && !(target in out)) {
      out[target] = deepClone(rule.defaultValue);
    }
  }

  if (defaults) {
    for (const [k, v] of Object.entries(defaults)) {
      out[k] = deepClone(v);
    }
  }
  return out;
}

/**
 * Projects a domain aggregate back to its public wire DTO schema, flattening
 * value objects via converter.toLeft and omitting internal addFields (e.g. tenantId).
 */
export function mapDomainToWire(
  doc: SpecDocument,
  slice: Slice,
  hooks: HookRegistry,
  domain: JsonRecord | null,
  responseSchemaRef: string,
): JsonRecord | null {
  if (!domain) return null;
  const effectiveRef = responseSchemaRef || slice.model.fromSchema;
  const wireSchema = resolveSchemaRef(doc, effectiveRef);
  const reverseValues: JsonRecord = {};

  for (const [target, rule] of slice.model.map) {
    if (rule.ignore || !rule.converterHook) continue;
    const converter = hooks.getConverter(rule.converterHook);
    if (!converter) {
      throw new Error(`missing reverse converter hook '${rule.converterHook}' for field '${target}'`);
    }
    const val = domain[target];
    if (!isRecord(val)) continue;
    const left = converter.toLeft(val);
    for (const [lk, lv] of Object.entries(left)) {
      reverseValues[lk] = lv;
    }
  }

  const out: JsonRecord = {};
  if (wireSchema && wireSchema.properties.size > 0) {
    for (const propName of wireSchema.properties.keys()) {
      if (propName in reverseValues) {
        out[propName] = deepClone(reverseValues[propName]);
      } else if (propName in domain) {
        out[propName] = deepClone(domain[propName]);
      }
    }
    return out;
  }

  for (const [k, v] of Object.entries(domain)) {
    if (slice.model.addFields.has(k)) continue;
    out[k] = deepClone(v);
  }
  for (const [k, v] of Object.entries(reverseValues)) {
    out[k] = deepClone(v);
  }
  return out;
}

/**
 * Projects a domain map into a target DTO schema using x-portloom.from annotations
 * (used for outbox event payloads and outbound RPC request DTOs).
 */
export function mapProjectionBySchema(
  doc: SpecDocument,
  schemaRef: string,
  source: JsonRecord | null,
): JsonRecord | null {
  if (!source) return null;
  if (!schemaRef) return cloneRecord(source);
  const schema = resolveSchemaRef(doc, schemaRef);
  if (!schema || schema.properties.size === 0) {
    return cloneRecord(source);
  }
  const out: JsonRecord = {};
  for (const [propName, propSchema] of schema.properties) {
    const srcPath = propSchema.fromPath || propName;
    const val = readPath(source, srcPath);
    if (val !== undefined && val !== null) {
      out[propName] = deepClone(val);
    }
  }
  return out;
}

export function readPath(root: JsonRecord | null | undefined, path: string): unknown {
  if (!root || !path) return undefined;
  let curr: unknown = root;
  for (const segment of path.split(".")) {
    if (!isRecord(curr)) return undefined;
    curr = curr[segment];
  }
  return curr;
}

export function cloneRecord(src: JsonRecord | null): JsonRecord {
  if (!src) return {};
  const out: JsonRecord = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = deepClone(v);
  }
  return out;
}

export function deepClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as unknown as T;
  }
  if (isRecord(value)) {
    const copy: JsonRecord = {};
    for (const [k, v] of Object.entries(value)) {
      copy[k] = deepClone(v);
    }
    return copy as T;
  }
  return value;
}

export function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
