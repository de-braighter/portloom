import { parse as parseYaml } from 'yaml';
import { getAllSchemaNames, resolveOperationMap, resolveSchema } from './schema-utils.js';
import type {
  Block,
  FieldHint,
  ManifestValidationResult,
  OpenApiDocument,
  PageDefinition,
  Reaction,
  ResolvedOperation,
  UiPortloomManifest,
  ValidationDiagnostic,
} from './types.js';
import { desugarManifest } from './workspace-desugarer.js';

const HOOK_ID_REGEX = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ROUTE_REGEX = /^\/[a-zA-Z0-9_:/-]*$/;
const SHORTCUT_REGEX = /^((Mod|Ctrl|Alt|Shift)\+)+([A-Za-z0-9]|Enter|Escape)$/;
const VALID_CONTENT_VARIANTS = new Set(['hero', 'prose', 'callout', 'faq', 'links']);
const VALID_VIEW_VARIANTS = new Set(['table', 'list', 'detail', 'kpi']);
const VALID_ACT_VARIANTS = new Set(['inline', 'button', 'modal', 'drawer', 'flow-bar']);

export function parseUiManifestYaml(yamlText: string): UiPortloomManifest {
  const parsed = parseYaml(yamlText);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('ui.portloom.yaml must parse to a YAML object.');
  }
  return parsed as UiPortloomManifest;
}

export function parseOpenApiYaml(yamlText: string): OpenApiDocument {
  const parsed = parseYaml(yamlText);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('openapi.yaml must parse to a YAML object.');
  }
  return parsed as OpenApiDocument;
}

function getSchemaPropertyNames(
  doc: OpenApiDocument,
  schemaName: string | undefined,
): Set<string> | undefined {
  if (!schemaName) {
    return undefined;
  }
  const { schema } = resolveSchema(doc, schemaName);
  if (!schema?.properties) {
    return undefined;
  }
  return new Set(Object.keys(schema.properties));
}

function getSchemaPropertyAtPath(
  doc: OpenApiDocument,
  rootSchema: ReturnType<typeof resolveSchema>['schema'],
  dottedPath: string,
): ReturnType<typeof resolveSchema>['schema'] | undefined {
  let current = rootSchema;
  for (const segment of dottedPath.split('.')) {
    const resolved = resolveSchema(doc, current).schema;
    const next = resolved?.properties?.[segment];
    if (!next) {
      return undefined;
    }
    current = resolveSchema(doc, next).schema ?? next;
  }
  return current;
}

function validateReaction(
  reaction: Reaction,
  path: string,
  operation: ResolvedOperation | undefined,
  page: PageDefinition,
  doc: OpenApiDocument,
  diagnostics: ValidationDiagnostic[],
): void {
  if (
    reaction.effect === 'custom-hook' &&
    (!reaction.effectHook || !HOOK_ID_REGEX.test(reaction.effectHook))
  ) {
    diagnostics.push({
      severity: 'error',
      code: 'REACTION_EFFECT_HOOK_INVALID',
      path: `${path}.effectHook`,
      message: "effect 'custom-hook' requires a kebab-case 'effectHook'.",
    });
  }

  if (reaction.setState !== undefined) {
    if (!page.states) {
      diagnostics.push({
        severity: 'error',
        code: 'STATE_MACHINE_MISSING',
        path: `${path}.setState`,
        message: `setState '${reaction.setState}' used on a page without a local 'states' definition.`,
      });
    } else if (!page.states.values.includes(reaction.setState)) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_LOCAL_STATE',
        path: `${path}.setState`,
        message: `State '${reaction.setState}' is not declared in page states [${page.states.values.join(', ')}].`,
      });
    }
  }

  if (reaction.openDialog !== undefined && !page.dialogs?.[reaction.openDialog]) {
    diagnostics.push({
      severity: 'error',
      code: 'UNKNOWN_DIALOG',
      path: `${path}.openDialog`,
      message: `Dialog '${reaction.openDialog}' is not defined in page.dialogs.`,
    });
  }

  if (reaction.switchOn) {
    if (!reaction.cases || Object.keys(reaction.cases).length === 0) {
      diagnostics.push({
        severity: 'error',
        code: 'SWITCH_CASES_MISSING',
        path: `${path}.cases`,
        message: `Reaction with switchOn '${reaction.switchOn}' must declare at least one branch in 'cases'.`,
      });
    } else if (operation?.responseSchema) {
      const targetProp = getSchemaPropertyAtPath(doc, operation.responseSchema, reaction.switchOn);
      if (!targetProp) {
        diagnostics.push({
          severity: 'error',
          code: 'SWITCH_FIELD_MISSING',
          path: `${path}.switchOn`,
          message: `switchOn field '${reaction.switchOn}' does not exist on response schema of operation '${operation.operationId}'.`,
        });
      } else if (targetProp.enum && targetProp.enum.length > 0) {
        const declaredCases = new Set(Object.keys(reaction.cases));
        for (const enumValue of targetProp.enum) {
          if (!declaredCases.has(enumValue)) {
            diagnostics.push({
              severity: 'error',
              code: 'SWITCH_ENUM_NOT_EXHAUSTIVE',
              path: `${path}.cases`,
              message: `switchOn '${reaction.switchOn}' on '${operation.operationId}' is missing enum case '${enumValue}'.`,
            });
          }
        }
        const enumSet = new Set(targetProp.enum);
        for (const caseKey of declaredCases) {
          if (!enumSet.has(caseKey)) {
            diagnostics.push({
              severity: 'error',
              code: 'SWITCH_CASE_UNKNOWN',
              path: `${path}.cases.${caseKey}`,
              message: `Case '${caseKey}' is not a valid enum value of '${reaction.switchOn}'.`,
            });
          }
        }
      }
    }
  }

  if (reaction.cases) {
    for (const [caseKey, branch] of Object.entries(reaction.cases)) {
      validateReaction(branch, `${path}.cases.${caseKey}`, operation, page, doc, diagnostics);
    }
  }
}

function validateFieldHint(
  hint: FieldHint,
  fieldName: string,
  schemaName: string | undefined,
  parentProps: Set<string> | undefined,
  path: string,
  operations: Map<string, ResolvedOperation>,
  knownSchemas: Set<string>,
  diagnostics: ValidationDiagnostic[],
): void {
  if (parentProps && !parentProps.has(fieldName)) {
    diagnostics.push({
      severity: 'error',
      code: 'UNKNOWN_SCHEMA_FIELD',
      path,
      message: `Field '${fieldName}' does not exist in schema '${schemaName ?? 'unknown'}'.`,
    });
  }
  if (hint.currencyField && parentProps && !parentProps.has(hint.currencyField)) {
    diagnostics.push({
      severity: 'error',
      code: 'UNKNOWN_CURRENCY_FIELD',
      path: `${path}.currencyField`,
      message: `currencyField '${hint.currencyField}' does not exist in schema '${schemaName ?? 'unknown'}'.`,
    });
  }
  if (hint.widget === 'custom' && (!hint.customHook || !HOOK_ID_REGEX.test(hint.customHook))) {
    diagnostics.push({
      severity: 'error',
      code: 'CUSTOM_HOOK_REQUIRED',
      path: `${path}.customHook`,
      message: "Widget 'custom' requires a valid kebab-case 'customHook'.",
    });
  }
  if (hint.lookup) {
    if (!knownSchemas.has(hint.lookup.schema)) {
      diagnostics.push({
        severity: 'error',
        code: 'LOOKUP_SCHEMA_UNKNOWN',
        path: `${path}.lookup.schema`,
        message: `Lookup schema '${hint.lookup.schema}' does not exist in OpenAPI contract.`,
      });
    }
    if (!operations.has(hint.lookup.searchOperationId)) {
      diagnostics.push({
        severity: 'error',
        code: 'LOOKUP_OPERATION_UNKNOWN',
        path: `${path}.lookup.searchOperationId`,
        message: `Lookup searchOperationId '${hint.lookup.searchOperationId}' does not exist in OpenAPI contract.`,
      });
    }
  }
}

function validateBlock(
  block: Block,
  path: string,
  page: PageDefinition,
  operations: Map<string, ResolvedOperation>,
  knownSchemas: Set<string>,
  doc: OpenApiDocument,
  diagnostics: ValidationDiagnostic[],
): void {
  if (block.kind === 'content' && block.variant && !VALID_CONTENT_VARIANTS.has(block.variant)) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_BLOCK_VARIANT',
      path: `${path}.variant`,
      message: `Invalid content variant '${block.variant}'.`,
    });
  }
  if (block.kind === 'view' && block.variant && !VALID_VIEW_VARIANTS.has(block.variant)) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_BLOCK_VARIANT',
      path: `${path}.variant`,
      message: `Invalid view variant '${block.variant}'.`,
    });
  }
  if (block.kind === 'act' && block.variant && !VALID_ACT_VARIANTS.has(block.variant)) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_BLOCK_VARIANT',
      path: `${path}.variant`,
      message: `Invalid act variant '${block.variant}'.`,
    });
  }
  if (block.kind === 'custom' && (!block.customHook || !HOOK_ID_REGEX.test(block.customHook))) {
    diagnostics.push({
      severity: 'error',
      code: 'CUSTOM_HOOK_REQUIRED',
      path: `${path}.customHook`,
      message: "Block kind 'custom' requires a valid kebab-case 'customHook'.",
    });
  }
  if (block.schema && !knownSchemas.has(block.schema)) {
    diagnostics.push({
      severity: 'error',
      code: 'UNKNOWN_SCHEMA',
      path: `${path}.schema`,
      message: `Schema '${block.schema}' does not exist in OpenAPI contract.`,
    });
  }

  const op = block.operationId ? operations.get(block.operationId) : undefined;
  if (block.operationId && !op) {
    diagnostics.push({
      severity: 'error',
      code: 'UNKNOWN_OPERATION_ID',
      path: `${path}.operationId`,
      message: `Operation '${block.operationId}' does not exist in OpenAPI contract.`,
    });
  }
  if (block.kind === 'act' && !block.operationId && !block.allowedFlowsFrom) {
    diagnostics.push({
      severity: 'error',
      code: 'ACT_TARGET_REQUIRED',
      path,
      message: "Block kind 'act' requires either 'operationId' or 'allowedFlowsFrom'.",
    });
  }

  for (const [flowOpId, ux] of Object.entries(block.flowUx ?? {})) {
    if (!operations.has(flowOpId)) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_FLOW_UX_OPERATION',
        path: `${path}.flowUx.${flowOpId}`,
        message: `flowUx key '${flowOpId}' does not match any OpenAPI operationId.`,
      });
    }
    if (ux.shortcut && !SHORTCUT_REGEX.test(ux.shortcut)) {
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_SHORTCUT',
        path: `${path}.flowUx.${flowOpId}.shortcut`,
        message: `Invalid keyboard shortcut '${ux.shortcut}'.`,
      });
    }
  }

  for (const [actionKey, action] of Object.entries(block.actions ?? {})) {
    const actionOp = operations.get(action.operationId);
    if (!actionOp) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_OPERATION_ID',
        path: `${path}.actions.${actionKey}.operationId`,
        message: `Action operation '${action.operationId}' does not exist in OpenAPI contract.`,
      });
    }
    if (action.onSuccess) {
      validateReaction(
        action.onSuccess,
        `${path}.actions.${actionKey}.onSuccess`,
        actionOp,
        page,
        doc,
        diagnostics,
      );
    }
  }

  if (block.onSelect) {
    validateReaction(block.onSelect, `${path}.onSelect`, undefined, page, doc, diagnostics);
  }
  if (block.onSuccess) {
    validateReaction(block.onSuccess, `${path}.onSuccess`, op, page, doc, diagnostics);
  }
}

export function validateUiManifest(
  manifest: UiPortloomManifest,
  openApiDoc: OpenApiDocument,
): ManifestValidationResult {
  const diagnostics: ValidationDiagnostic[] = [];
  if (manifest.version !== '1.0') {
    diagnostics.push({
      severity: 'error',
      code: 'UNSUPPORTED_VERSION',
      path: 'version',
      message: `Expected version '1.0', got '${String(manifest.version)}'.`,
    });
  }
  if (!manifest.contract || typeof manifest.contract !== 'string') {
    diagnostics.push({
      severity: 'error',
      code: 'CONTRACT_REQUIRED',
      path: 'contract',
      message: "Manifest must specify 'contract' pointing to an OpenAPI YAML file.",
    });
  }

  const operations = resolveOperationMap(openApiDoc);
  const knownSchemas = new Set(getAllSchemaNames(openApiDoc));

  for (const [schemaName, presentation] of Object.entries(manifest.schemas ?? {})) {
    if (!knownSchemas.has(schemaName)) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_SCHEMA',
        path: `schemas.${schemaName}`,
        message: `Schema '${schemaName}' does not exist in OpenAPI contract.`,
      });
      continue;
    }
    const props = getSchemaPropertyNames(openApiDoc, schemaName);
    for (const [fieldName, hint] of Object.entries(presentation.fields ?? {})) {
      validateFieldHint(
        hint,
        fieldName,
        schemaName,
        props,
        `schemas.${schemaName}.fields.${fieldName}`,
        operations,
        knownSchemas,
        diagnostics,
      );
    }
  }

  for (const [wsName, ws] of Object.entries(manifest.workspaces ?? {})) {
    const wsPath = `workspaces.${wsName}`;
    if (ws.access !== undefined && ws.access !== 'public' && ws.access !== 'authenticated') {
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_WORKSPACE_ACCESS',
        path: `${wsPath}.access`,
        message: 'Workspace access must be public or authenticated.',
      });
    }
    if (ws.access === 'public' && ws.requiredScope !== undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'PUBLIC_WORKSPACE_SCOPE',
        path: `${wsPath}.requiredScope`,
        message: 'A public workspace cannot require an authenticated scope.',
      });
    }
    if (ws.createVariant !== undefined && ws.createVariant !== 'modal' && ws.createVariant !== 'inline') {
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_WORKSPACE_CREATE_VARIANT',
        path: `${wsPath}.createVariant`,
        message: 'Workspace create variant must be modal or inline.',
      });
    }
  }

  const compiled = desugarManifest(manifest);
  const routesSeen = new Map<string, string>();
  for (const [pageKey, page] of Object.entries(compiled.pages)) {
    if (!ROUTE_REGEX.test(page.route)) {
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_ROUTE',
        path: `pages.${pageKey}.route`,
        message: `Invalid route '${page.route}'.`,
      });
    }
    const prior = routesSeen.get(page.route);
    if (prior) {
      diagnostics.push({
        severity: 'error',
        code: 'DUPLICATE_ROUTE',
        path: `pages.${pageKey}.route`,
        message: `Route '${page.route}' duplicates route declared by page '${prior}'.`,
      });
    } else {
      routesSeen.set(page.route, pageKey);
    }

    for (const [slotName, slot] of Object.entries(page.load ?? {})) {
      if (!operations.has(slot.operationId)) {
        diagnostics.push({
          severity: 'error',
          code: 'UNKNOWN_OPERATION_ID',
          path: `pages.${pageKey}.load.${slotName}.operationId`,
          message: `Load slot '${slotName}' references unknown operation '${slot.operationId}'.`,
        });
      }
    }

    page.blocks.forEach((block, idx) => {
      validateBlock(
        block,
        `pages.${pageKey}.blocks[${idx}]`,
        page,
        operations,
        knownSchemas,
        openApiDoc,
        diagnostics,
      );
    });
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  return {
    valid: !hasErrors,
    diagnostics,
    compiled: hasErrors ? undefined : compiled,
  };
}

export function loadAndValidateManifest(
  uiYaml: string,
  openApiYaml: string,
): ManifestValidationResult & {
  manifest: UiPortloomManifest;
  openApi: OpenApiDocument;
} {
  const manifest = parseUiManifestYaml(uiYaml);
  const openApi = parseOpenApiYaml(openApiYaml);
  const result = validateUiManifest(manifest, openApi);
  return { ...result, manifest, openApi };
}
