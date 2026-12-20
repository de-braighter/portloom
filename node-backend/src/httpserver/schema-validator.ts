import { parseDecimal } from "../core/decimal.js";
import { createFieldValidationError } from "../errors/problem.js";
import { isRecord } from "../runtime/mapper.js";
import { parseIsoDurationMs } from "../spec/duration.js";
import {
  effectiveSchemaType,
  resolveSchemaRef,
  type PathOperation,
  type PortableSchema,
  type SpecDocument,
} from "../spec/model.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const RFC3339_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function validatePathParams(
  op: PathOperation,
  pathValues: Record<string, string>,
): void {
  for (const [name, schema] of op.pathParamSchemas) {
    const val = pathValues[name];
    if (!val) continue;
    if (schema.format === "uuid" && !UUID_PATTERN.test(val)) {
      throw createFieldValidationError(op.operationId, name, "must be a valid UUID");
    }
    if (effectiveSchemaType(schema) === "integer" && !/^-?\d+$/.test(val)) {
      throw createFieldValidationError(op.operationId, name, "must be an integer");
    }
  }
}

export function validateRequestBody(
  doc: SpecDocument,
  op: PathOperation,
  isSearch: boolean,
  body: unknown,
): void {
  if (!op.requestSchemaRef) return;
  if (body === null || body === undefined) {
    if (op.requestRequired) {
      throw createFieldValidationError(op.operationId, "body", "request body is required");
    }
    return;
  }
  let target: unknown = body;
  if (isSearch && isRecord(body) && isRecord(body.filters)) {
    target = body.filters;
  }
  const schema = resolveSchemaRef(doc, op.requestSchemaRef);
  if (!schema) return;
  validateValue(doc, op.operationId, "$", target, schema);
}

function validateValue(
  doc: SpecDocument,
  scope: string,
  path: string,
  value: unknown,
  rawSchema: PortableSchema | null,
): void {
  const schema = rawSchema?.ref ? resolveSchemaRef(doc, rawSchema.ref) : rawSchema;
  if (!schema) return;
  if (value === null || value === undefined) {
    if (schema.nullable) return;
    throw createFieldValidationError(scope, path, "must not be null");
  }

  switch (effectiveSchemaType(schema)) {
    case "object":
      if (!isRecord(value)) {
        throw createFieldValidationError(scope, path, "must be a JSON object");
      }
      validateObject(doc, scope, path, value, schema);
      return;
    case "array":
      if (!Array.isArray(value)) {
        throw createFieldValidationError(scope, path, "must be a JSON array");
      }
      validateArray(doc, scope, path, value, schema);
      return;
    case "string":
      if (typeof value !== "string") {
        throw createFieldValidationError(scope, path, "must be a string");
      }
      validateString(scope, path, value, schema);
      return;
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
        throw createFieldValidationError(scope, path, "must be an integer");
      }
      validateNumberBounds(scope, path, value, schema);
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw createFieldValidationError(scope, path, "must be a number");
      }
      validateNumberBounds(scope, path, value, schema);
      return;
    case "boolean":
      if (typeof value !== "boolean") {
        throw createFieldValidationError(scope, path, "must be a boolean");
      }
      return;
    default:
      return;
  }
}

function validateObject(
  doc: SpecDocument,
  scope: string,
  path: string,
  obj: Record<string, unknown>,
  schema: PortableSchema,
): void {
  for (const req of schema.required) {
    const exists = Object.hasOwn(obj, req);
    const val = obj[req];
    if (!exists || val === null || val === undefined) {
      const propRaw = schema.properties.get(req);
      const prop = propRaw?.ref ? resolveSchemaRef(doc, propRaw.ref) : propRaw;
      if (!exists || !prop?.nullable) {
        throw createFieldValidationError(scope, qualify(path, req), "is required");
      }
    }
  }

  const disallowAdditional = schema.additionalProperties === false;
  const additionalSchema =
    schema.additionalProperties && typeof schema.additionalProperties === "object"
      ? schema.additionalProperties
      : null;

  for (const [field, val] of Object.entries(obj)) {
    const propSchema = schema.properties.get(field);
    if (propSchema) {
      validateValue(doc, scope, qualify(path, field), val, propSchema);
    } else if (disallowAdditional) {
      throw createFieldValidationError(
        scope,
        qualify(path, field),
        "unknown property is not allowed",
      );
    } else if (additionalSchema) {
      validateValue(doc, scope, qualify(path, field), val, additionalSchema);
    }
  }
}

function validateArray(
  doc: SpecDocument,
  scope: string,
  path: string,
  arr: unknown[],
  schema: PortableSchema,
): void {
  if (schema.minItems !== null && arr.length < schema.minItems) {
    throw createFieldValidationError(
      scope,
      path,
      `must contain at least ${schema.minItems} item(s)`,
    );
  }
  if (schema.maxItems !== null && arr.length > schema.maxItems) {
    throw createFieldValidationError(
      scope,
      path,
      `must contain at most ${schema.maxItems} item(s)`,
    );
  }
  if (schema.uniqueItems) {
    const seen = new Set<string>();
    for (const item of arr) {
      const key = JSON.stringify(item);
      if (seen.has(key)) {
        throw createFieldValidationError(scope, path, "must contain unique items");
      }
      seen.add(key);
    }
  }
  if (schema.items) {
    arr.forEach((item, index) => {
      validateValue(doc, scope, `${path}[${index}]`, item, schema.items);
    });
  }
}

function validateString(
  scope: string,
  path: string,
  text: string,
  schema: PortableSchema,
): void {
  const charLen = [...text].length;
  if (schema.minLength !== null && charLen < schema.minLength) {
    throw createFieldValidationError(scope, path, `length must be >= ${schema.minLength}`);
  }
  if (schema.maxLength !== null && charLen > schema.maxLength) {
    throw createFieldValidationError(scope, path, `length must be <= ${schema.maxLength}`);
  }
  if (schema.pattern) {
    try {
      const re = new RegExp(schema.pattern);
      if (!re.test(text)) {
        throw createFieldValidationError(scope, path, `does not match pattern ${schema.pattern}`);
      }
    } catch (err) {
      if (err instanceof Error && err.name === "ProblemError") throw err;
    }
  }
  if (schema.enumValues.length > 0 && !schema.enumValues.includes(text)) {
    throw createFieldValidationError(scope, path, "is not a valid enum value");
  }
  switch (schema.format) {
    case "uuid":
      if (!UUID_PATTERN.test(text)) {
        throw createFieldValidationError(scope, path, "must be a valid UUID");
      }
      break;
    case "decimal":
      try {
        parseDecimal(text);
      } catch {
        throw createFieldValidationError(scope, path, "must be a valid decimal string");
      }
      break;
    case "date-time":
      if (!RFC3339_PATTERN.test(text) || Number.isNaN(Date.parse(text))) {
        throw createFieldValidationError(scope, path, "must be an ISO-8601 date-time");
      }
      break;
    case "duration":
      try {
        parseIsoDurationMs(text);
      } catch {
        throw createFieldValidationError(scope, path, "must be an ISO-8601 duration");
      }
      break;
    case "email":
      if (!EMAIL_PATTERN.test(text)) {
        throw createFieldValidationError(scope, path, "must be a valid email address");
      }
      break;
    default:
      break;
  }
}

function validateNumberBounds(
  scope: string,
  path: string,
  num: number,
  schema: PortableSchema,
): void {
  if (schema.minimum !== null && num < schema.minimum) {
    throw createFieldValidationError(scope, path, `must be >= ${schema.minimum}`);
  }
  if (schema.maximum !== null && num > schema.maximum) {
    throw createFieldValidationError(scope, path, `must be <= ${schema.maximum}`);
  }
}

function qualify(base: string, field: string): string {
  return base === "$" ? field : `${base}.${field}`;
}
