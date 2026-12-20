import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { parse } from 'yaml';

const schemaRoot = new URL('../schemas/v1/', import.meta.url);
const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
const readSchema = (name) => JSON.parse(readFileSync(new URL(name, schemaRoot), 'utf8'));
const profileSchema = ajv.compile(readSchema('resource-profile.schema.json'));
const backendSchema = ajv.compile(readSchema('x-portloom.schema.json'));
const uiSchema = ajv.compile(readSchema('ui-portloom.schema.json'));
const operationBindingSchema = ajv.getSchema('https://portloom.de-braighter.cloud/schemas/v1/x-portloom.schema.json#/$defs/OperationBindingExtension');

const PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const RESERVED_FIELDS = new Set(['id', 'version']);
const SQL_KEYWORDS = new Set('select from where table order group key index create alter drop insert update delete values set join left right inner outer primary foreign references unique check constraint default null not and or as union distinct limit offset having by into schema user grant revoke view transaction commit rollback database returning case when then else end current_date current_timestamp'.split(' '));
const RESERVED_FLOWS = new Set(['create', 'read', 'search', 'update', 'delete', 'upsert']);
const uuid = {type: 'string', format: 'uuid'};
const integer = {type: 'integer'};
const problemSchema = {
  type: 'object', required: ['type', 'title', 'status', 'detail', 'errorCode'],
  properties: {
    type: {type: 'string'}, title: {type: 'string'}, status: integer,
    detail: {type: 'string'}, errorCode: {type: 'string'},
  },
};

function validate(validator, value, description) {
  if (validator(value)) return;
  const issues = validator.errors.map(({instancePath, message, params}) =>
    `${instancePath || '/'} ${message}${params.additionalProperty ? `: ${params.additionalProperty}` : ''}`);
  throw new Error(`${description}: ${issues.join('; ')}`);
}

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

function add(map, name, value, kind) {
  ensure(!Object.hasOwn(map, name), `Duplicate ${kind}: ${name}`);
  map[name] = value;
}

function pascal(name) {
  return name.replace(/(?:^|[-_])([a-zA-Z0-9])/g, (_, character) => character.toUpperCase());
}

function sqlColumn(name) {
  return Array.from(name, (character, index) => /[A-Z]/.test(character)
    ? `${index > 0 && name[index - 1] !== '_' ? '_' : ''}${character.toLowerCase()}` : character).join('');
}

function validateField(resourceName, name, field) {
  const location = `${resourceName}.${name}`;
  const stringField = field.type === 'string';
  const numericField = field.type === 'number' || field.type === 'integer';
  ensure(stringField || !['enum','minLength','maxLength'].some(key => Object.hasOwn(field,key)), `${location}: string constraints require a string field`);
  ensure(numericField || !['minimum','maximum'].some(key => Object.hasOwn(field,key)), `${location}: numeric constraints require a numeric field`);
  ensure(field.minimum === undefined || field.maximum === undefined || field.minimum <= field.maximum, `${location}: minimum exceeds maximum`);
  ensure(field.minLength === undefined || field.maxLength === undefined || field.minLength <= field.maxLength, `${location}: minLength exceeds maxLength`);
  if (field.type === 'integer') ensure([field.minimum,field.maximum].every(value => value === undefined || Number.isSafeInteger(value)), `${location}: integer bounds must be safe integers`);
}

function rejectColumnCollisions(resourceName, names) {
  const columns = new Set(RESERVED_FIELDS);
  for (const name of names) {
    const column = sqlColumn(name);
    ensure(!columns.has(column) && !RESERVED_FIELDS.has(name.toLowerCase()), `${resourceName}: reserved or duplicate SQL column ${name} (${column})`);
    ensure(!SQL_KEYWORDS.has(column), `${resourceName}: SQL keyword cannot be a column: ${name}`);
    columns.add(column);
  }
}

function pathsOverlap(left, right) {
  const a = left.split('/');
  const b = right.split('/');
  return a.length === b.length && a.every((part, index) => part === b[index] || /^\{[^}]+\}$/.test(part) || /^\{[^}]+\}$/.test(b[index]));
}

function ref(schema) {
  return {$ref: `#/components/schemas/${schema}`};
}

function objectSchema(properties, required, rejectUnknown = false) {
  return {type: 'object', ...(rejectUnknown ? {additionalProperties: false} : {}), ...(required.length ? {required} : {}), properties};
}

function jsonContent(schema) {
  return {'application/json': {schema: ref(schema)}};
}

function requestBody(schema) {
  return {required: true, content: jsonContent(schema)};
}

function response(schema, description, versioned) {
  return {description, ...(versioned ? {headers: {ETag: {schema: {type: 'string'}}}} : {}), content: jsonContent(schema)};
}

function errors(...codes) {
  return Object.fromEntries(codes.map(code => [String(code), {$ref: '#/components/responses/Problem'}]));
}

function idParameter() {
  return {name: 'id', in: 'path', required: true, schema: uuid};
}

function ifMatchParameter() {
  return {name: 'If-Match', in: 'header', schema: {type: 'string'}};
}

function queryParameters() {
  return [
    {name: 'page', in: 'query', schema: {type: 'integer', minimum: 0, default: 0}},
    {name: 'size', in: 'query', schema: {type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: PAGE_SIZE}},
  ];
}

function schemaNames(resourceName) {
  const singular = pascal(resourceName);
  return {record: `${singular}Dto`, create: `Create${singular}Dto`, filter: `${singular}SearchFilters`, page: `${singular}SearchPageDto`};
}

function operationNames(resourceName, resource) {
  const singular = pascal(resourceName);
  const plural = pascal(resource.path.split('/').at(-1));
  return {
    create: resource.create?.operationId ?? `create${singular}`,
    read: resource.read?.operationId ?? `get${singular}`,
    search: resource.search?.operationId ?? `search${plural}`,
  };
}

function lifecycle(resourceName, resource) {
  const flows = Object.entries(resource.flows ?? {});
  ensure(resource.state || (!flows.length && !Object.keys(resource.timers ?? {}).length), `${resourceName}: flows and timers require state`);
  if (!resource.state) return null;
  const field = resource.state.field ?? 'status';
  const initial = resource.state.initial;
  const terminal = resource.state.terminal ?? [];
  ensure(!RESERVED_FIELDS.has(field), `${resourceName}: reserved state field ${field}`);
  const values = new Set([initial, ...terminal]);
  const outgoing = new Map();
  for (const [flowName, flow] of flows) {
    ensure(!RESERVED_FLOWS.has(flowName), `${resourceName}: reserved flow ${flowName}`);
    values.add(flow.to);
    for (const source of flow.from) {
      ensure(!terminal.includes(source), `${resourceName}: terminal state ${source} cannot execute ${flowName}`);
      values.add(source);
      const destinations = outgoing.get(source) ?? [];
      destinations.push(flow.to);
      outgoing.set(source, destinations);
    }
  }
  const reachable = new Set([initial]);
  for (const source of reachable) {
    for (const destination of outgoing.get(source) ?? []) reachable.add(destination);
  }
  for (const value of values) {
    ensure(reachable.has(value), `${resourceName}: unreachable state ${value}`);
    ensure(terminal.includes(value) || outgoing.has(value), `${resourceName}: non-terminal state ${value} has no outgoing flow`);
  }
  return {field, initial, terminal, values: [...values]};
}

function resourceFields(resourceName, resource, state) {
  const inputFields = structuredClone(resource.fields);
  for (const [name, field] of Object.entries(inputFields)) {
    ensure(!RESERVED_FIELDS.has(name) && name !== state?.field, `${resourceName}: reserved field ${name}`);
    validateField(resourceName, name, field);
  }
  rejectColumnCollisions(resourceName,[...Object.keys(inputFields),...(state ? [state.field] : [])]);
  const required = resource.required ?? Object.keys(inputFields);
  for (const name of required) ensure(Object.hasOwn(inputFields, name), `${resourceName}: unknown required field ${name}`);
  const records = {id: uuid, ...inputFields};
  const recordRequired = ['id', ...required];
  if (state) {
    records[state.field] = {type: 'string', enum: state.values};
    recordRequired.push(state.field);
  }
  const filters = Object.fromEntries((resource.search?.filters ?? []).map(name => {
    ensure(Object.hasOwn(records, name), `${resourceName}: unknown search filter ${name}`);
    return [name, structuredClone(records[name])];
  }));
  return {inputFields, required, records, recordRequired, filters};
}

function defineDtoSchemas(output, names, fields, resource) {
  add(output.schemas, names.record, objectSchema({
    ...fields.records, _allowedFlows: {type: 'array', items: {type: 'string'}, readOnly: true},
  }, fields.recordRequired), 'schema');
  if (resource.create) add(output.schemas, names.create, objectSchema(fields.inputFields, fields.required, true), 'schema');
  if (resource.search) {
    add(output.schemas, names.filter, objectSchema(fields.filters, [], true), 'schema');
    const page = {
      items: {type: 'array', items: ref(names.record)}, page: integer, size: integer,
      totalElements: integer, totalPages: integer, hasNext: {type: 'boolean'},
    };
    add(output.schemas, names.page, objectSchema(page, Object.keys(page)), 'schema');
  }
}

function flowDefinition(flow) {
  return {
    when: {stateIn: flow.from, ...(flow.guards?.length ? {guards: flow.guards} : {})},
    outcome: {commit: 'update', toState: flow.to},
  };
}

function buildSlice(resourceName, resource, names, fields, state, table) {
  const flows = Object.fromEntries(Object.entries(resource.flows ?? {}).map(([name, flow]) => [name, flowDefinition(flow)]));
  if (resource.create) {
    add(flows, 'create', {
      ...(resource.create.guards?.length ? {when: {guards: resource.create.guards}} : {}),
      outcome: {commit: 'insert', ...(state ? {toState: state.initial} : {})},
    }, `${resourceName} flow`);
  }
  const templates = [];
  if (resource.read) templates.push('crud.read');
  if (resource.search) templates.push('crud.search');
  return {
    ...(templates.length ? {templates} : {}),
    model: {fromSchema: names.record, include: Object.keys(fields.records)},
    binding: {relational: {table, primaryKey: 'id', optimisticLock: 'version'}},
    ...(state ? {state: {field: state.field, initial: state.initial, terminal: state.terminal}} : {}),
    flows,
  };
}

function addOperation(output, path, method, operation) {
  ensure(!output.operationIds.has(operation.operationId), `Duplicate operationId: ${operation.operationId}`);
  output.operationIds.add(operation.operationId);
  if (!Object.hasOwn(output.paths, path)) add(output.paths, path, {}, 'path');
  add(output.paths[path], method, {...operation, security: []}, `HTTP operation (${path})`);
  validate(operationBindingSchema, operation['x-portloom'], `Generated ${method} ${path} extension`);
}

function resourceBinding(resourceName, flow, includeAllowedFlows = true) {
  return {flow: `${resourceName}.${flow}`, ...(includeAllowedFlows ? {includeAllowedFlows: true} : {})};
}

function defineEndpoints(output, resourceName, resource, names, operations) {
  const target = `${resource.path}/{id}`;
  const recordResponse = response(names.record, 'Resource record', true);
  if (resource.create) addOperation(output, resource.path, 'post', {
    operationId: operations.create, 'x-portloom': resourceBinding(resourceName, 'create'),
    requestBody: requestBody(names.create), responses: {'201': recordResponse, ...errors(400)},
  });
  if (resource.read) addOperation(output, target, 'get', {
    operationId: operations.read, 'x-portloom': resourceBinding(resourceName, 'read'),
    parameters: [idParameter()], responses: {'200': recordResponse, ...errors(400, 404)},
  });
  if (resource.search) addOperation(output, `${resource.path}/search`, 'post', {
    operationId: operations.search,
    'x-portloom': {...resourceBinding(resourceName, 'search', false), maxPageSize: MAX_PAGE_SIZE, defaultSort: {field: 'id', direction: 'DESC'}},
    parameters: queryParameters(), requestBody: requestBody(names.filter),
    responses: {'200': response(names.page, 'Search result page', false), ...errors(400)},
  });
  const publicFlows = [];
  for (const [flowName, flow] of Object.entries(resource.flows ?? {})) {
    if (!flow.publish) continue;
    const operationId = flow.publish.operationId ?? flowName;
    publicFlows.push(operationId);
    addOperation(output, `${target}/${flow.publish.path}`, 'post', {
      operationId, 'x-portloom': resourceBinding(resourceName, flowName),
      parameters: [idParameter(), ifMatchParameter()], responses: {'200': recordResponse, ...errors(400, 404, 409)},
    });
  }
  return publicFlows;
}

function defineTimers(output, resourceName, resource) {
  for (const [id, timer] of Object.entries(resource.timers ?? {})) {
    const flow = Object.hasOwn(resource.flows ?? {}, timer.flow) ? resource.flows[timer.flow] : undefined;
    ensure(flow, `${resourceName}: timer ${id} references missing flow ${timer.flow}`);
    ensure(!output.timerIds.has(id), `Duplicate timer id: ${id}`);
    output.timerIds.add(id);
    output.timers.push({id, inStates: flow.from, after: timer.after, target: {flow: `${resourceName}.${timer.flow}`}});
  }
}

function fieldHints(resourceName, properties, stateField) {
  return {fields: Object.fromEntries(Object.keys(properties).map(name => [name, {
    labelKey: `${resourceName}.field.${name}`, ...(name === stateField ? {widget: 'badge'} : {}),
  }]))};
}

function actionHints(resourceName, publicFlows, overrides = {}) {
  for (const operationId of Object.keys(overrides)) {
    ensure(publicFlows.includes(operationId), `${resourceName}: unknown published operation ${operationId} in workspace actionLabels`);
  }
  const suffix = pascal(resourceName);
  return Object.fromEntries(publicFlows.map(operationId => {
    const actionName = operationId.endsWith(suffix) && operationId.length > suffix.length
      ? operationId.slice(0, -suffix.length) : operationId;
    const labelKey = Object.hasOwn(overrides, operationId)
      ? overrides[operationId] : `${resourceName}.action.${actionName}`;
    return [operationId, {labelKey}];
  }));
}

function defineWorkspace(output, resourceName, resource, names, operations, fields, state, publicFlows) {
  if (!resource.workspace) return;
  const workspace = resource.workspace;
  ensure(resource.read && resource.search, `${resourceName}: workspace requires read and search operations`);
  const columns = workspace.columns ?? Object.keys(fields.records);
  for (const column of columns) ensure(Object.hasOwn(fields.records, column), `${resourceName}: unknown workspace column ${column}`);
  const quickFilters = workspace.filters ?? [];
  for (const filter of quickFilters) {
    ensure(Object.hasOwn(fields.filters, filter), `${resourceName}: unknown workspace search filter ${filter}`);
    ensure(fields.filters[filter].enum?.length, `${resourceName}: workspace quick filter ${filter} requires an enum`);
  }
  ensure(!output.workspacePaths.has(workspace.path), `Duplicate workspace path: ${workspace.path}`);
  output.workspacePaths.add(workspace.path);
  const macro = {
    access: resource.access, basePath: workspace.path, schema: names.record, liveRefresh: false,
    readOperationId: operations.read, searchOperationId: operations.search,
    ...(resource.create ? {createOperationId: operations.create, createVariant: 'inline', createLabelKey: `${resourceName}.action.${operations.create}`} : {}),
    columns, quickFilters,
    sections: [{fields: Object.keys(fields.records).filter(name => name !== 'id')}],
    flowUx: actionHints(resourceName, publicFlows, workspace.actionLabels),
  };
  add(output.workspaces, resourceName, macro, 'workspace');
  add(output.hints, names.record, fieldHints(resourceName, fields.records, state?.field), 'schema hint');
  if (resource.create) add(output.hints, names.create, fieldHints(resourceName, fields.inputFields), 'schema hint');
  output.navigation.push({labelKey: `nav.${resource.path.split('/').at(-1)}`, to: workspace.path});
}

function compileResource(output, resourceName, resource) {
  ensure(!output.resourcePaths.has(resource.path), `Duplicate resource path: ${resource.path}`);
  output.resourcePaths.add(resource.path);
  const names = schemaNames(resourceName);
  const operations = operationNames(resourceName, resource);
  const state = lifecycle(resourceName, resource);
  const fields = resourceFields(resourceName, resource, state);
  const table = resource.table ?? resource.path.split('/').at(-1).replaceAll('-', '_');
  ensure(/^[a-zA-Z][a-zA-Z0-9_]*$/.test(table), `${resourceName}: table requires an explicit portable SQL identifier`);
  ensure(!SQL_KEYWORDS.has(table.toLowerCase()), `${resourceName}: SQL keyword cannot be a table: ${table}`);
  ensure(!output.tables.has(table.toLowerCase()), `Duplicate relational table: ${table}`);
  output.tables.add(table.toLowerCase());
  defineDtoSchemas(output, names, fields, resource);
  add(output.slices, resourceName, buildSlice(resourceName, resource, names, fields, state, table), 'slice');
  const publicFlows = defineEndpoints(output, resourceName, resource, names, operations);
  defineTimers(output, resourceName, resource);
  defineWorkspace(output, resourceName, resource, names, operations, fields, state, publicFlows);
}

/** Compile an authoring profile to portable, ordinary Portloom contracts without editing the input. */
export function compileResourceProfile(profile) {
  validate(profileSchema, profile, 'Invalid resource profile');
  const output = {
    slices: {}, paths: {}, schemas: {Problem: problemSchema}, timers: [], operationIds: new Set(), timerIds: new Set(), tables: new Set(), resourcePaths: new Set(),
    workspaces: {}, hints: {}, navigation: [], workspacePaths: new Set(),
  };
  for (const [name, resource] of Object.entries(profile.resources)) compileResource(output, name, resource);
  for (const workspace of output.workspacePaths) {
    ensure(workspace !== '/api' && !workspace.startsWith('/api/'), `Workspace ${workspace} overlaps the API namespace`);
    for (const path of Object.keys(output.paths)) {
      ensure(!pathsOverlap(workspace,path) && !pathsOverlap(`${workspace}/{id}`,path), `Workspace ${workspace} overlaps API path ${path}`);
    }
  }
  const extension = {version: '1.0', slices: output.slices, ...(output.timers.length ? {triggers: {timers: output.timers}} : {})};
  const openapi = {
    openapi: '3.1.0', info: {title: profile.title, version: '1.0.0'}, 'x-portloom': extension, paths: output.paths,
    components: {responses: {Problem: {description: 'Request failed', content: {'application/problem+json': {schema: ref('Problem')}}}}, schemas: output.schemas},
  };
  const ui = {
    version: '1.0', contract: './openapi.json', defaultRoute: output.navigation[0]?.to ?? '/',
    navigation: output.navigation, schemas: output.hints, workspaces: output.workspaces,
  };
  validate(backendSchema, extension, 'Generated x-portloom contract');
  validate(uiSchema, ui, 'Generated UI contract');
  return structuredClone({openapi, ui});
}

/** Write the two derived contracts to a dedicated output directory. */
export async function compileProfileFile(profilePath, outputDir) {
  const source = resolve(profilePath);
  const backendPath = resolve(outputDir, 'openapi.json');
  const uiPath = resolve(outputDir, 'ui.json');
  ensure(source !== backendPath && source !== uiPath, 'Output contracts must not overwrite the authored profile');
  const contracts = compileResourceProfile(parse(await readFile(source, 'utf8')));
  await mkdir(outputDir, {recursive: true});
  await writeFile(backendPath, `${JSON.stringify(contracts.openapi, null, 2)}\n`);
  await writeFile(uiPath, `${JSON.stringify(contracts.ui, null, 2)}\n`);
  return contracts;
}
