import {
  PortloomProblemError,
  inferWidgetForSchema,
  resolveEffectiveFieldHint,
  resolveSchema,
  validateField,
  type FieldHint,
  type JsonSchema,
  type OpenApiDocument,
  type UiPortloomManifest,
} from '@portloom/client-core';

export interface BuiltFormFieldMeta {
  name: string;
  schema: JsonSchema;
  hint: FieldHint;
  required: boolean;
  hidden: boolean;
  mergedCurrencyField?: string;
}

export interface BuiltFormState {
  values: Record<string, unknown>;
  fields: BuiltFormFieldMeta[];
  mergedCurrencyFields: Set<string>;
}

const NUMERIC_LITERAL_REGEX = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function coerceSchemaValue(
  value: unknown,
  rawSchema: JsonSchema | undefined,
  openApi?: OpenApiDocument,
): unknown {
  if (value === undefined || value === null || value === '' || !rawSchema) {
    return value;
  }
  const schema = openApi ? resolveSchema(openApi, rawSchema).schema ?? rawSchema : rawSchema;
  const allowedTypes = Array.isArray(schema.type)
    ? schema.type
    : schema.type
      ? [schema.type]
      : [];

  if (
    (allowedTypes.includes('integer') || allowedTypes.includes('number')) &&
    !allowedTypes.includes('string') &&
    typeof value === 'string'
  ) {
    const trimmed = value.trim();
    if (trimmed === '') {
      return '';
    }
    if (NUMERIC_LITERAL_REGEX.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : value;
    }
    return value;
  }

  if (
    allowedTypes.includes('string') &&
    !allowedTypes.includes('number') &&
    !allowedTypes.includes('integer') &&
    schema.format === 'decimal' &&
    typeof value === 'number' &&
    Number.isFinite(value)
  ) {
    return String(value);
  }

  if (
    allowedTypes.includes('boolean') &&
    !allowedTypes.includes('string') &&
    typeof value === 'string'
  ) {
    if (value === 'true') return true;
    if (value === 'false') return false;
  }

  if (Array.isArray(value) && schema.items) {
    return value.map((item) => coerceSchemaValue(item, schema.items, openApi));
  }

  if (typeof value === 'object' && !Array.isArray(value) && schema.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const propSchema = schema.properties[key];
      const resolvedProp =
        propSchema && openApi ? resolveSchema(openApi, propSchema).schema ?? propSchema : propSchema;
      const keepEmptyString =
        entry === '' &&
        resolvedProp?.type === 'string' &&
        !resolvedProp.enum &&
        !resolvedProp.format &&
        !resolvedProp.pattern &&
        !(resolvedProp.minLength && resolvedProp.minLength > 0) &&
        resolvedProp.default === '';
      if (
        (entry === '' || entry === null || entry === undefined) &&
        !schema.required?.includes(key) &&
        !keepEmptyString
      ) {
        continue;
      }
      out[key] = propSchema ? coerceSchemaValue(entry, propSchema, openApi) : entry;
    }
    return out;
  }

  return value;
}

function defaultValueForSchema(schema: JsonSchema): unknown {
  if (schema.default !== undefined) {
    return schema.default;
  }
  if (schema.type === 'boolean') {
    return false;
  }
  if (schema.type === 'array') {
    return [];
  }
  return '';
}

export function createEmptySubTableRow(
  itemSchema: JsonSchema,
  openApi: OpenApiDocument,
  initial?: Record<string, unknown>,
  defaultPosition?: number,
): Record<string, unknown> {
  const resolved = resolveSchema(openApi, itemSchema).schema ?? itemSchema;
  const row: Record<string, unknown> = {};

  for (const [propName, rawPropSchema] of Object.entries(resolved.properties ?? {})) {
    const propSchema = resolveSchema(openApi, rawPropSchema).schema ?? rawPropSchema;
    const val =
      initial?.[propName] ??
      (propName === 'position' && defaultPosition !== undefined
        ? defaultPosition
        : defaultValueForSchema(propSchema));
    row[propName] = val;
  }
  return row;
}

export function buildInitialFormState(
  schemaName: string | undefined,
  rawSchema: JsonSchema,
  manifest: Pick<UiPortloomManifest, 'schemas'>,
  openApi: OpenApiDocument,
  blockOverrides?: Record<string, FieldHint>,
  initial?: Record<string, unknown>,
): BuiltFormState {
  const resolved = resolveSchema(openApi, rawSchema).schema ?? rawSchema;
  const requiredSet = new Set(resolved.required ?? []);
  const values: Record<string, unknown> = {};
  const fields: BuiltFormFieldMeta[] = [];
  const mergedCurrencyFields = new Set<string>();

  for (const [propName, rawPropSchema] of Object.entries(resolved.properties ?? {})) {
    const propSchema = resolveSchema(openApi, rawPropSchema).schema ?? rawPropSchema;
    const hint = resolveEffectiveFieldHint(manifest, schemaName, propName, blockOverrides);
    const widget = inferWidgetForSchema(propSchema, hint);
    if (widget === 'currency' && hint.currencyField) {
      mergedCurrencyFields.add(hint.currencyField);
    }
    const isReq = requiredSet.has(propName);

    if (propSchema.type === 'array' && propSchema.items) {
      const itemSchema = resolveSchema(openApi, propSchema.items).schema ?? propSchema.items;
      const isObjectSubTable =
        itemSchema.type === 'object' ||
        Boolean(itemSchema.properties && Object.keys(itemSchema.properties).length > 0);
      if (isObjectSubTable) {
        const initialRows = Array.isArray(initial?.[propName])
          ? (initial![propName] as Array<Record<string, unknown>>)
          : [];
        values[propName] = initialRows.map((row, idx) =>
          createEmptySubTableRow(itemSchema, openApi, row, idx + 1),
        );
      } else if (Array.isArray(initial?.[propName])) {
        values[propName] = [...(initial![propName] as unknown[])];
      } else if (Array.isArray(propSchema.default)) {
        values[propName] = [...propSchema.default];
      } else {
        values[propName] = [];
      }
    } else {
      values[propName] =
        initial?.[propName] ??
        (widget === 'currency' && propName === 'currency'
          ? 'EUR'
          : defaultValueForSchema(propSchema));
    }

    fields.push({
      name: propName,
      schema: propSchema,
      hint,
      required: isReq,
      hidden: Boolean(hint.hidden),
      mergedCurrencyField: widget === 'currency' ? hint.currencyField : undefined,
    });
  }

  for (const meta of fields) {
    if (meta.mergedCurrencyField && !values[meta.mergedCurrencyField]) {
      values[meta.mergedCurrencyField] = 'EUR';
    }
  }

  return { values, fields, mergedCurrencyFields };
}

export function normalizeDotPath(path: string): string {
  return path
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/^\.+/, '');
}

export function validateSingleField(
  meta: BuiltFormFieldMeta,
  rawValue: unknown,
  openApi: OpenApiDocument,
): string | undefined {
  const coerced = coerceSchemaValue(rawValue, meta.schema, openApi);
  const errors = validateField(coerced, meta.name, meta.schema, {
    required: meta.required,
    doc: openApi,
  });
  return errors[0]?.message;
}

export function validateFormValues(
  values: Record<string, unknown>,
  fields: BuiltFormFieldMeta[],
  openApi: OpenApiDocument,
): { valid: boolean; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  for (const meta of fields) {
    const coerced = coerceSchemaValue(values[meta.name], meta.schema, openApi);
    const fieldErrs = validateField(coerced, meta.name, meta.schema, {
      required: meta.required,
      doc: openApi,
    });
    for (const err of fieldErrs) {
      const key = normalizeDotPath(err.field || meta.name);
      if (!errors[key]) {
        errors[key] = err.message;
      }
    }
  }
  return { valid: Object.keys(errors).length === 0, errors };
}

export function extractProblemFieldErrors(error: unknown): {
  fieldErrors: Record<string, string>;
  bannerMessage?: string;
} {
  if (!(error instanceof PortloomProblemError)) {
    return {
      fieldErrors: {},
      bannerMessage: error instanceof Error ? error.message : 'An unexpected error occurred.',
    };
  }

  const fieldErrors: Record<string, string> = {};
  for (const [rawPath, messages] of Object.entries(error.fieldErrors)) {
    const message = messages[0];
    if (!message) {
      continue;
    }
    const key = normalizeDotPath(rawPath);
    if (key) {
      fieldErrors[key] = message;
    }
  }

  const matchedAny = Object.keys(fieldErrors).length > 0;
  return {
    fieldErrors,
    bannerMessage: matchedAny && !error.problem.detail ? undefined : error.message,
  };
}

export function applyExclusiveCheckboxToggle(
  current: readonly string[],
  optionValue: string,
  exclusiveOption?: string,
): string[] {
  if (current.includes(optionValue)) {
    return current.filter((item) => item !== optionValue);
  }
  if (exclusiveOption && optionValue === exclusiveOption) {
    return [exclusiveOption];
  }
  return [...current.filter((item) => item !== exclusiveOption), optionValue];
}
