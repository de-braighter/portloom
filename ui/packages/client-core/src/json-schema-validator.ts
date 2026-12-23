import { resolveSchema } from './schema-utils.js';
import type {
  FieldHint,
  FieldValidationError,
  FieldWidget,
  JsonSchema,
  JsonSchemaType,
  OpenApiDocument,
  SchemaValidationResult,
  UiPortloomManifest,
} from './types.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DECIMAL_REGEX = /^-?\d+(\.\d+)?$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const DURATION_REGEX = /^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/;

function matchesType(value: unknown, expected: JsonSchemaType): boolean {
  switch (expected) {
    case 'null':
      return value === null;
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function validateFormat(
  value: string,
  format: string,
  field: string,
  errors: FieldValidationError[],
): void {
  switch (format) {
    case 'uuid':
      if (!UUID_REGEX.test(value)) {
        errors.push({ field, code: 'format.uuid', message: 'Must be a valid UUID.' });
      }
      break;
    case 'email':
      if (!EMAIL_REGEX.test(value)) {
        errors.push({ field, code: 'format.email', message: 'Must be a valid email address.' });
      }
      break;
    case 'decimal':
      if (!DECIMAL_REGEX.test(value)) {
        errors.push({ field, code: 'format.decimal', message: 'Must be a valid decimal number.' });
      }
      break;
    case 'date':
      if (!DATE_REGEX.test(value)) {
        errors.push({ field, code: 'format.date', message: 'Must be a valid ISO date (YYYY-MM-DD).' });
      }
      break;
    case 'date-time':
      if (!DATETIME_REGEX.test(value) || Number.isNaN(Date.parse(value))) {
        errors.push({ field, code: 'format.date-time', message: 'Must be a valid ISO date-time.' });
      }
      break;
    case 'duration':
      if (!DURATION_REGEX.test(value)) {
        errors.push({ field, code: 'format.duration', message: 'Must be a valid ISO-8601 duration.' });
      }
      break;
    case 'uri':
      try {
        // eslint-disable-next-line no-new
        new URL(value);
      } catch {
        errors.push({ field, code: 'format.uri', message: 'Must be a valid URI.' });
      }
      break;
    default:
      break;
  }
}

function validateValueRecursive(
  value: unknown,
  rawSchema: JsonSchema,
  doc: OpenApiDocument | undefined,
  field: string,
  errors: FieldValidationError[],
): void {
  const schema = doc ? resolveSchema(doc, rawSchema).schema ?? rawSchema : rawSchema;

  if (value === undefined || value === null) {
    if (value === null && schema.type) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.includes('null')) {
        errors.push({ field, code: 'type', message: `Must not be null.` });
      }
    }
    return;
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push({
      field,
      code: 'const',
      message: `Must equal ${String(schema.const)}.`,
      params: { expected: schema.const },
    });
    return;
  }

  if (schema.type) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some((t) => matchesType(value, t))) {
      errors.push({
        field,
        code: 'type',
        message: `Expected type ${allowedTypes.join(' | ')}.`,
        params: { expected: allowedTypes },
      });
      return;
    }
  }

  if (schema.enum && !schema.enum.includes(value as string)) {
    errors.push({
      field,
      code: 'enum',
      message: `Must be one of: ${schema.enum.join(', ')}.`,
      params: { allowed: schema.enum },
    });
    return;
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({
        field,
        code: 'minLength',
        message: `Must be at least ${schema.minLength} characters.`,
        params: { minLength: schema.minLength },
      });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push({
        field,
        code: 'maxLength',
        message: `Must be at most ${schema.maxLength} characters.`,
        params: { maxLength: schema.maxLength },
      });
    }
    if (schema.pattern) {
      const regex = new RegExp(schema.pattern);
      if (!regex.test(value)) {
        errors.push({
          field,
          code: 'pattern',
          message: `Value does not match required pattern.`,
          params: { pattern: schema.pattern },
        });
      }
    }
    if (schema.format) {
      validateFormat(value, schema.format, field, errors);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push({
        field,
        code: 'minimum',
        message: `Must be at least ${schema.minimum}.`,
        params: { minimum: schema.minimum },
      });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push({
        field,
        code: 'maximum',
        message: `Must be at most ${schema.maximum}.`,
        params: { maximum: schema.maximum },
      });
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({
        field,
        code: 'minItems',
        message: `Must contain at least ${schema.minItems} item(s).`,
        params: { minItems: schema.minItems },
      });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push({
        field,
        code: 'maxItems',
        message: `Must contain at most ${schema.maxItems} item(s).`,
        params: { maxItems: schema.maxItems },
      });
    }
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      for (const item of value) {
        const key = JSON.stringify(item);
        if (seen.has(key)) {
          errors.push({
            field,
            code: 'uniqueItems',
            message: 'Items must be unique.',
          });
          break;
        }
        seen.add(key);
      }
    }
    if (schema.items) {
      value.forEach((item, index) => {
        validateValueRecursive(item, schema.items!, doc, `${field}[${index}]`, errors);
      });
    }
  }

  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const requiredFields = schema.required ?? [];
    for (const req of requiredFields) {
      if (isEmpty(obj[req])) {
        const childPath = field ? `${field}.${req}` : req;
        errors.push({
          field: childPath,
          code: 'required',
          message: 'This field is required.',
        });
      }
    }
    for (const [propName, propSchema] of Object.entries(schema.properties ?? {})) {
      const childPath = field ? `${field}.${propName}` : propName;
      if (!isEmpty(obj[propName])) {
        validateValueRecursive(obj[propName], propSchema, doc, childPath, errors);
      }
    }
    if (schema.additionalProperties === false) {
      const declared = new Set(Object.keys(schema.properties ?? {}));
      for (const key of Object.keys(obj)) {
        if (!declared.has(key)) {
          const childPath = field ? `${field}.${key}` : key;
          errors.push({
            field: childPath,
            code: 'additionalProperties',
            message: `Unknown property '${key}'.`,
          });
        }
      }
    }
  }
}

export function validateField(
  value: unknown,
  fieldName: string,
  fieldSchema: JsonSchema,
  options?: { required?: boolean; doc?: OpenApiDocument },
): FieldValidationError[] {
  const errors: FieldValidationError[] = [];
  if (isEmpty(value)) {
    if (options?.required) {
      errors.push({
        field: fieldName,
        code: 'required',
        message: 'This field is required.',
      });
    }
    return errors;
  }
  validateValueRecursive(value, fieldSchema, options?.doc, fieldName, errors);
  return errors;
}

export function validateForm(
  value: unknown,
  schema: JsonSchema,
  doc?: OpenApiDocument,
): SchemaValidationResult {
  const errors: FieldValidationError[] = [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push({ field: '', code: 'type', message: 'Expected an object payload.' });
    return { valid: false, errors };
  }
  validateValueRecursive(value, schema, doc, '', errors);
  return { valid: errors.length === 0, errors };
}

export function resolveEffectiveFieldHint(
  manifest: Pick<UiPortloomManifest, 'schemas'>,
  schemaName: string | undefined,
  fieldName: string,
  blockOverrides?: Record<string, FieldHint>,
): FieldHint {
  const globalHint = schemaName
    ? manifest.schemas?.[schemaName]?.fields?.[fieldName]
    : undefined;
  const localHint = blockOverrides?.[fieldName];
  if (!globalHint && !localHint) {
    return {};
  }
  return {
    ...globalHint,
    ...localHint,
    tones:
      globalHint?.tones || localHint?.tones
        ? { ...globalHint?.tones, ...localHint?.tones }
        : undefined,
    optionDescriptions:
      globalHint?.optionDescriptions || localHint?.optionDescriptions
        ? { ...globalHint?.optionDescriptions, ...localHint?.optionDescriptions }
        : undefined,
    lookup: localHint?.lookup ?? globalHint?.lookup,
  };
}

export function inferWidgetForSchema(
  schema: JsonSchema | undefined,
  hint?: FieldHint,
): FieldWidget {
  if (hint?.widget) {
    return hint.widget;
  }
  if (!schema) {
    return 'text';
  }
  if (schema.enum && schema.enum.length > 0) {
    return 'select';
  }
  const primaryType = Array.isArray(schema.type)
    ? schema.type.find((t) => t !== 'null')
    : schema.type;
  if (primaryType === 'boolean') {
    return 'toggle';
  }
  if (primaryType === 'integer' || primaryType === 'number') {
    return 'number';
  }
  if (primaryType === 'array') {
    if (schema.items?.enum && schema.items.enum.length > 0) {
      return 'checkbox-cards';
    }
    return 'sub-table';
  }
  if (primaryType === 'string') {
    if (schema.format === 'date') {
      return 'date';
    }
    if (schema.format === 'date-time') {
      return 'datetime';
    }
    if (schema.format === 'decimal') {
      return 'number';
    }
  }
  return 'text';
}
