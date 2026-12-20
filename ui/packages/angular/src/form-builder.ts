import {
  FormArray,
  FormControl,
  FormGroup,
  type AbstractControl,
  type ValidatorFn,
} from '@angular/forms';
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

  if (allowedTypes.includes('boolean') && !allowedTypes.includes('string') && typeof value === 'string') {
    if (value === 'true') return true;
    if (value === 'false') return false;
  }

  if (Array.isArray(value) && schema.items) {
    return value.map((item) => coerceSchemaValue(item, schema.items, openApi));
  }

  if (typeof value === 'object' && !Array.isArray(value) && schema.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if ((entry === '' || entry === null || entry === undefined) && !schema.required?.includes(key)) {
        continue;
      }
      const propSchema = schema.properties[key];
      out[key] = propSchema ? coerceSchemaValue(entry, propSchema, openApi) : entry;
    }
    return out;
  }

  return value;
}

export function createJsonSchemaValidator(
  fieldName: string,
  fieldSchema: JsonSchema,
  required: boolean,
  openApi: OpenApiDocument,
): ValidatorFn {
  return (control: AbstractControl) => {
    const coerced = coerceSchemaValue(control.value, fieldSchema, openApi);
    const errors = validateField(coerced, fieldName, fieldSchema, {
      required,
      doc: openApi,
    });
    if (errors.length === 0) {
      return null;
    }
    return { portloomSchema: errors[0]!.message, allErrors: errors };
  };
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

export function buildRowFormGroup(
  itemSchema: JsonSchema,
  openApi: OpenApiDocument,
  initial?: Record<string, unknown>,
  defaultPosition?: number,
): FormGroup {
  const resolved = resolveSchema(openApi, itemSchema).schema ?? itemSchema;
  const requiredSet = new Set(resolved.required ?? []);
  const controls: Record<string, FormControl<unknown>> = {};

  for (const [propName, rawPropSchema] of Object.entries(resolved.properties ?? {})) {
    const propSchema = resolveSchema(openApi, rawPropSchema).schema ?? rawPropSchema;
    const isReq = requiredSet.has(propName);
    const val =
      initial?.[propName] ??
      (propName === 'position' && defaultPosition !== undefined
        ? defaultPosition
        : defaultValueForSchema(propSchema));
    controls[propName] = new FormControl<unknown>(
      val,
      createJsonSchemaValidator(propName, propSchema, isReq, openApi),
    );
  }
  return new FormGroup(controls);
}

export function buildSchemaFormGroup(
  schemaName: string | undefined,
  rawSchema: JsonSchema,
  manifest: Pick<UiPortloomManifest, 'schemas'>,
  openApi: OpenApiDocument,
  blockOverrides?: Record<string, FieldHint>,
  initial?: Record<string, unknown>,
): {
  form: FormGroup;
  fields: BuiltFormFieldMeta[];
  mergedCurrencyFields: Set<string>;
} {
  const resolved = resolveSchema(openApi, rawSchema).schema ?? rawSchema;
  const requiredSet = new Set(resolved.required ?? []);
  const controls: Record<string, AbstractControl> = {};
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
      const initialRows = Array.isArray(initial?.[propName])
        ? (initial![propName] as Array<Record<string, unknown>>)
        : [];
      const rowGroups = initialRows.map((row, idx) =>
        buildRowFormGroup(itemSchema, openApi, row, idx + 1),
      );
      controls[propName] = new FormArray(
        rowGroups,
        createJsonSchemaValidator(propName, propSchema, isReq, openApi),
      );
    } else {
      const val =
        initial?.[propName] ??
        (widget === 'currency' && propName === 'currency' ? 'EUR' : defaultValueForSchema(propSchema));
      controls[propName] = new FormControl<unknown>(
        val,
        createJsonSchemaValidator(propName, propSchema, isReq, openApi),
      );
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

  // Ensure default currency for merged currency widgets when not yet populated.
  for (const meta of fields) {
    if (meta.mergedCurrencyField) {
      const currencyCtrl = controls[meta.mergedCurrencyField];
      if (currencyCtrl && !currencyCtrl.value) {
        currencyCtrl.setValue('EUR');
      }
    }
  }

  return { form: new FormGroup(controls), fields, mergedCurrencyFields };
}

export function extractFirstControlError(control: AbstractControl | null | undefined): string | undefined {
  if (!control || !control.errors) {
    return undefined;
  }
  if (typeof control.errors['portloomServer'] === 'string') {
    return control.errors['portloomServer'];
  }
  if (typeof control.errors['portloomSchema'] === 'string') {
    return control.errors['portloomSchema'];
  }
  const firstKey = Object.keys(control.errors)[0];
  return firstKey ? `Invalid (${firstKey})` : undefined;
}

export function applyProblemErrorsToForm(
  form: FormGroup,
  error: unknown,
): string | undefined {
  if (!(error instanceof PortloomProblemError)) {
    return error instanceof Error ? error.message : 'An unexpected error occurred.';
  }

  let matchedAny = false;
  for (const [rawPath, messages] of Object.entries(error.fieldErrors)) {
    const message = messages[0];
    if (!message) {
      continue;
    }
    const control = locateControl(form, rawPath);
    if (control) {
      control.setErrors({ ...(control.errors ?? {}), portloomServer: message });
      control.markAsTouched();
      matchedAny = true;
    }
  }

  return matchedAny && !error.problem.detail ? undefined : error.message;
}

function locateControl(form: FormGroup, path: string): AbstractControl | null {
  const direct = form.get(path);
  if (direct) {
    return direct;
  }
  // Convert `lines[0].quantity` -> `['lines', 0, 'quantity']`
  const segments = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  return form.get(segments);
}
