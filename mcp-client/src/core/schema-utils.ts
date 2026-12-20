import type {
  ConditionRule,
  HttpMethod,
  JsonSchema,
  OpenApiDocument,
  OpenApiOperation,
  ResolvedOperation,
} from './types.js';

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export function extractSchemaNameFromRef(ref: string | undefined): string | undefined {
  if (!ref) {
    return undefined;
  }
  const componentsMatch = /^#\/components\/schemas\/([^/]+)$/.exec(ref);
  if (componentsMatch?.[1]) {
    return componentsMatch[1];
  }
  const typesMatch = /^#\/x-portloom\/types\/([^/]+)$/.exec(ref);
  if (typesMatch?.[1]) {
    return typesMatch[1];
  }
  return undefined;
}

export function resolveSchema(
  doc: OpenApiDocument,
  schemaOrRef: JsonSchema | string | undefined,
  seen: Set<string> = new Set(),
): { name?: string; schema?: JsonSchema } {
  if (!schemaOrRef) {
    return {};
  }
  if (typeof schemaOrRef === 'string') {
    const byComponent = doc.components?.schemas?.[schemaOrRef];
    if (byComponent) {
      const inner = resolveSchema(doc, byComponent, seen);
      return { name: schemaOrRef, schema: inner.schema ?? byComponent };
    }
    const byType = doc['x-portloom']?.types?.[schemaOrRef];
    if (byType) {
      const inner = resolveSchema(doc, byType, seen);
      return { name: schemaOrRef, schema: inner.schema ?? byType };
    }
    const refName = extractSchemaNameFromRef(schemaOrRef);
    if (refName) {
      return resolveSchema(doc, refName, seen);
    }
    return {};
  }
  if (schemaOrRef.$ref) {
    if (seen.has(schemaOrRef.$ref)) {
      return { name: extractSchemaNameFromRef(schemaOrRef.$ref), schema: schemaOrRef };
    }
    const nextSeen = new Set(seen);
    nextSeen.add(schemaOrRef.$ref);
    const refName = extractSchemaNameFromRef(schemaOrRef.$ref);
    if (!refName) {
      return { schema: schemaOrRef };
    }
    const target = doc.components?.schemas?.[refName] ?? doc['x-portloom']?.types?.[refName];
    if (!target) {
      return { name: refName };
    }
    const resolved = resolveSchema(doc, target, nextSeen);
    return { name: resolved.name ?? refName, schema: resolved.schema ?? target };
  }
  return { schema: schemaOrRef };
}

export function getAllSchemaNames(doc: OpenApiDocument): string[] {
  const names = new Set<string>();
  for (const key of Object.keys(doc.components?.schemas ?? {})) {
    names.add(key);
  }
  for (const key of Object.keys(doc['x-portloom']?.types ?? {})) {
    names.add(key);
  }
  return [...names];
}

export function getPathValue(source: unknown, path: string): unknown {
  if (source === null || source === undefined || !path) {
    return undefined;
  }
  const segments = path.split('.');
  let current: unknown = source;
  for (const segment of segments) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (typeof current === 'object' && !Array.isArray(current)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

export function getPathValuesAcrossArrays(source: unknown, path: string): unknown[] {
  const segments = path.split('.');
  const collect = (node: unknown, idx: number): unknown[] => {
    if (node === null || node === undefined) {
      return [];
    }
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const entry of node) {
        out.push(...collect(entry, idx));
      }
      return out;
    }
    if (idx >= segments.length) {
      return [node];
    }
    if (typeof node === 'object') {
      const seg = segments[idx]!;
      return collect((node as Record<string, unknown>)[seg], idx + 1);
    }
    return [];
  };
  return collect(source, 0);
}

export function interpolateTemplate(template: string | undefined, context: unknown): string {
  if (!template) {
    return '';
  }
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawPath: string) => {
    const val = getPathValue(context, rawPath.trim());
    if (val === null || val === undefined) {
      return '';
    }
    return String(val);
  });
}

export function evaluateConditionRule(
  rule: ConditionRule | undefined,
  context: unknown,
): boolean {
  if (!rule) {
    return true;
  }
  const value = getPathValue(context, rule.field);
  if (rule.equals !== undefined) {
    return value === rule.equals;
  }
  if (rule.notEquals !== undefined) {
    return value !== rule.notEquals;
  }
  if (rule.in !== undefined) {
    return rule.in.includes(value as string | number | boolean);
  }
  if (rule.isPresent !== undefined) {
    const present =
      value !== undefined &&
      value !== null &&
      value !== '' &&
      (!Array.isArray(value) || value.length > 0);
    return rule.isPresent ? present : !present;
  }
  return true;
}

export function extractRouteParamNames(routePattern: string): string[] {
  const params: string[] = [];
  const regex = /:([a-zA-Z][a-zA-Z0-9_]*)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(routePattern)) !== null) {
    if (match[1]) {
      params.push(match[1]);
    }
  }
  return params;
}

export function matchRoutePattern(
  routePattern: string,
  pathname: string,
): Record<string, string> | undefined {
  const paramNames: string[] = [];
  const regexSource =
    '^' +
    routePattern
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/:([a-zA-Z][a-zA-Z0-9_]*)/g, (_m, name: string) => {
        paramNames.push(name);
        return '([^/]+)';
      }) +
    '$';
  const match = new RegExp(regexSource).exec(pathname);
  if (!match) {
    return undefined;
  }
  const params: Record<string, string> = {};
  paramNames.forEach((name, idx) => {
    params[name] = decodeURIComponent(match[idx + 1] ?? '');
  });
  return params;
}

export function isSafeInternalRoute(url: string | undefined): url is string {
  return Boolean(url && url.startsWith('/') && !url.startsWith('//'));
}

export function extractOpenApiPathParams(pathTemplate: string): string[] {
  const params: string[] = [];
  const regex = /\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(pathTemplate)) !== null) {
    if (match[1]) {
      params.push(match[1]);
    }
  }
  return params;
}

export function substitutePathParams(
  pathTemplate: string,
  params: Record<string, string> | undefined,
): string {
  if (!params) {
    return pathTemplate;
  }
  return pathTemplate.replace(/\{([^}]+)\}/g, (match, name: string) => {
    const value = params[name];
    return value !== undefined ? encodeURIComponent(value) : match;
  });
}

function resolveScopes(op: OpenApiOperation): string[] {
  if (!op.security || op.security.length === 0) {
    return [];
  }
  const scopes = new Set<string>();
  for (const requirement of op.security) {
    for (const values of Object.values(requirement)) {
      for (const s of values) {
        scopes.add(s);
      }
    }
  }
  return [...scopes];
}

function findSuccessResponse(op: OpenApiOperation): {
  status: number;
  schema?: JsonSchema;
} {
  const responses = op.responses ?? {};
  const preferred = ['200', '201', '202', '204'];
  for (const code of preferred) {
    const resp = responses[code];
    if (resp) {
      const schema = resp.content?.['application/json']?.schema;
      return { status: Number(code), schema };
    }
  }
  for (const [code, resp] of Object.entries(responses)) {
    if (code.startsWith('2')) {
      return { status: Number(code), schema: resp.content?.['application/json']?.schema };
    }
  }
  return { status: 200 };
}

export function resolveOperationMap(doc: OpenApiDocument): Map<string, ResolvedOperation> {
  const map = new Map<string, ResolvedOperation>();
  for (const [path, pathItem] of Object.entries(doc.paths ?? {})) {
    for (const method of METHODS) {
      const lower = method.toLowerCase() as Lowercase<HttpMethod>;
      const op = pathItem?.[lower];
      if (!op?.operationId) {
        continue;
      }
      const pathParams = new Set(extractOpenApiPathParams(path));
      const queryParams: string[] = [];
      for (const param of op.parameters ?? []) {
        if (param.in === 'path') {
          pathParams.add(param.name);
        } else if (param.in === 'query') {
          queryParams.push(param.name);
        }
      }

      const reqRaw = op.requestBody?.content?.['application/json']?.schema;
      const reqResolved = resolveSchema(doc, reqRaw);
      const { status, schema: resRaw } = findSuccessResponse(op);
      const resResolved = resolveSchema(doc, resRaw);

      let responseIsPaginated = false;
      let responseItemSchemaName: string | undefined;
      let responseItemSchema: JsonSchema | undefined;

      const itemsProp = resResolved.schema?.properties?.items;
      if (itemsProp && itemsProp.type === 'array' && itemsProp.items) {
        responseIsPaginated = true;
        const itemRes = resolveSchema(doc, itemsProp.items);
        responseItemSchemaName = itemRes.name;
        responseItemSchema = itemRes.schema;
      } else if (resResolved.schema?.type === 'array' && resResolved.schema.items) {
        responseIsPaginated = false;
        const itemRes = resolveSchema(doc, resResolved.schema.items);
        responseItemSchemaName = itemRes.name;
        responseItemSchema = itemRes.schema;
      }

      const ext = op['x-portloom'];
      map.set(op.operationId, {
        operationId: op.operationId,
        method,
        path,
        pathParams: [...pathParams],
        queryParams,
        requestSchemaName: reqResolved.name,
        requestSchema: reqResolved.schema,
        responseSchemaName: resResolved.name,
        responseSchema: resResolved.schema,
        responseIsPaginated,
        responseItemSchemaName,
        responseItemSchema,
        successStatus: status,
        requiredScopes: resolveScopes(op),
        includeAllowedFlows: Boolean(ext?.includeAllowedFlows ?? ext?.includeAllowedTransitions),
        portloom: ext,
      });
    }
  }
  return map;
}

export function inlineJsonSchemaRefs(
  doc: OpenApiDocument,
  schema: JsonSchema | undefined,
  seen: Set<string> = new Set(),
): Record<string, unknown> {
  if (!schema) {
    return { type: 'object', properties: {} };
  }
  const resolved = schema.$ref
    ? seen.has(schema.$ref)
      ? schema
      : resolveSchema(doc, schema, seen).schema ?? schema
    : schema;
  const nextSeen = schema.$ref ? new Set([...seen, schema.$ref]) : seen;
  const out: Record<string, unknown> = {};
  if (resolved.type) out.type = resolved.type;
  if (resolved.format) out.format = resolved.format;
  if (resolved.description) out.description = resolved.description;
  if (resolved.enum) out.enum = resolved.enum;
  if (resolved.const !== undefined) out.const = resolved.const;
  if (resolved.default !== undefined) out.default = resolved.default;
  if (resolved.minimum !== undefined) out.minimum = resolved.minimum;
  if (resolved.maximum !== undefined) out.maximum = resolved.maximum;
  if (resolved.minLength !== undefined) out.minLength = resolved.minLength;
  if (resolved.maxLength !== undefined) out.maxLength = resolved.maxLength;
  if (resolved.minItems !== undefined) out.minItems = resolved.minItems;
  if (resolved.maxItems !== undefined) out.maxItems = resolved.maxItems;
  if (resolved.uniqueItems !== undefined) out.uniqueItems = resolved.uniqueItems;
  if (resolved.pattern) out.pattern = resolved.pattern;
  if (resolved.required) out.required = resolved.required;
  if (resolved.additionalProperties !== undefined) {
    out.additionalProperties =
      typeof resolved.additionalProperties === 'boolean'
        ? resolved.additionalProperties
        : inlineJsonSchemaRefs(doc, resolved.additionalProperties, nextSeen);
  }
  if (resolved.items) {
    out.items = inlineJsonSchemaRefs(doc, resolved.items, nextSeen);
  }
  if (resolved.properties) {
    out.properties = Object.fromEntries(
      Object.entries(resolved.properties).map(([key, prop]) => [
        key,
        inlineJsonSchemaRefs(doc, prop, nextSeen),
      ]),
    );
  }
  return out;
}

export function humanizeIdentifier(identifier: string): string {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}
