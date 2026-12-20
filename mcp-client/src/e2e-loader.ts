import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse as parseYaml } from 'yaml';
import { loadAndValidateManifest, parseUiManifestYaml } from './core/parser-validator.js';
import type {
  Block,
  CompiledUiManifest,
  FieldHint,
  NavigationItem,
  OpenApiDocument,
  Reaction,
  SemanticTone,
  UiPortloomManifest,
} from './core/types.js';

export interface UiActorDefinition {
  displayName?: string;
  userId?: string;
  tenantId?: string;
  scopes?: string[];
  roles?: string[];
  claims?: Record<string, unknown>;
}

export interface AriaTarget {
  role: string;
  name?: string;
  nameKey?: string;
}

export type AriaMicroStep =
  | { fill: { target: AriaTarget; value: string | number | boolean } }
  | { click: { target: AriaTarget } }
  | { select: { target: AriaTarget; option: string } }
  | { press: { key: string } }
  | {
      expectAria: {
        target: AriaTarget;
        visible?: boolean;
        value?: string;
        textContains?: string;
        checked?: boolean;
        expanded?: boolean;
        invalid?: boolean;
      };
    }
  | {
      expectEffect: {
        kind: 'clipboard' | 'download';
        contains?: string;
        filenamePattern?: string;
      };
    };

export interface UiExpectation {
  route?: string;
  pageKey?: string;
  pageState?: string;
  toastKey?: string;
  toastTone?: SemanticTone;
  dialogOpen?: boolean | string;
  allowedFlows?: string[];
  hiddenNav?: string[];
  badge?: {
    field: string;
    value: string;
    tone?: SemanticTone;
  };
  fieldInvalid?: string[];
  visualSnapshot?: boolean | string;
}

export interface OperationExchange {
  input?: unknown;
  status?: number;
  delay?: string;
  response?: unknown;
  expect?: UiExpectation;
}

export interface OperationWitness extends OperationExchange {
  variants?: Record<string, OperationExchange>;
  cases?: Record<string, OperationExchange>;
}

export interface UiWitnessesDefinition {
  defaultActor?: string;
  restrictedActor?: string;
  operations?: Record<string, OperationWitness>;
  hooks?: Record<string, { value?: unknown; steps: AriaMicroStep[] }>;
}

export interface JourneyStep {
  goto?: string;
  act?: {
    operationId: string;
    case?: string;
    input?: unknown;
    confirm?: 'accept' | 'dismiss';
  };
  filter?: Record<string, unknown>;
  hook?: {
    id: string;
    steps?: AriaMicroStep[];
  };
  advanceClock?: string;
  expect?: UiExpectation;
}

export interface JourneyDefinition {
  description?: string;
  startActor?: string;
  variantOverrides?: Record<string, string>;
  visualSnapshot?: boolean;
  steps: JourneyStep[];
}

export interface UiE2eManifest {
  version: '1.0';
  uiContract: string;
  locales?: string[];
  viewports?: Record<string, { width: number; height: number }>;
  actors?: Record<string, UiActorDefinition>;
  fixtures?: Record<string, unknown>;
  witnesses?: UiWitnessesDefinition;
  journeys?: Record<string, JourneyDefinition>;
}

export interface LoadedUiE2eContext {
  manifestPath: string;
  uiContractPath: string;
  openApiPath: string;
  manifest: UiE2eManifest;
  rawUiManifest: UiPortloomManifest;
  compiledUi: CompiledUiManifest;
  openApi: OpenApiDocument;
  resolvedFixtures: Record<string, unknown>;
  declaredI18nKeys: Set<string>;
}

const cachedValidators = new Map<string, ReturnType<Ajv2020['compile']>>();

function getSchemaValidator(schemaPath: string) {
  const abs = resolve(schemaPath);
  const existing = cachedValidators.get(abs);
  if (existing) {
    return existing;
  }
  const rawSchema = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    formats: {
      duration: /^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/,
    },
  });
  const compiled = ajv.compile(rawSchema);
  cachedValidators.set(abs, compiled);
  return compiled;
}

function resolvePayload(
  raw: unknown,
  rawFixtures: Record<string, unknown>,
  visiting: Set<string>,
): unknown {
  if (raw === null || raw === undefined) {
    return raw;
  }
  if (typeof raw === 'string') {
    if (Object.prototype.hasOwnProperty.call(rawFixtures, raw)) {
      return resolveNamedFixture(raw, rawFixtures, visiting);
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => resolvePayload(item, rawFixtures, visiting));
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    let result: Record<string, unknown> = {};
    if (typeof obj.from === 'string') {
      const parent = resolveNamedFixture(obj.from, rawFixtures, visiting);
      if (typeof parent !== 'object' || parent === null || Array.isArray(parent)) {
        throw new Error(`Fixture '${obj.from}' inherited via 'from' must resolve to an object.`);
      }
      result = structuredClone(parent as Record<string, unknown>);
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'from') continue;
      result[k] = resolvePayload(v, rawFixtures, visiting);
    }
    return result;
  }
  return raw;
}

function resolveNamedFixture(
  name: string,
  rawFixtures: Record<string, unknown>,
  visiting: Set<string>,
): unknown {
  if (visiting.has(name)) {
    throw new Error(`Cyclic 'from' fixture inheritance involving '${name}'.`);
  }
  if (!Object.prototype.hasOwnProperty.call(rawFixtures, name)) {
    throw new Error(`Unknown fixture '${name}'.`);
  }
  visiting.add(name);
  const resolved = resolvePayload(rawFixtures[name], rawFixtures, visiting);
  visiting.delete(name);
  return structuredClone(resolved);
}

function resolveExchange(
  ex: OperationExchange,
  rawFixtures: Record<string, unknown>,
): OperationExchange {
  return {
    ...ex,
    input: ex.input !== undefined ? resolvePayload(ex.input, rawFixtures, new Set()) : undefined,
    response:
      ex.response !== undefined ? resolvePayload(ex.response, rawFixtures, new Set()) : undefined,
  };
}

function collectI18nKeys(ui: UiPortloomManifest): Set<string> {
  const keys = new Set<string>();
  const add = (k: string | undefined) => {
    if (k && k.includes('.')) {
      keys.add(k);
    }
  };
  const visitNav = (items: NavigationItem[] | undefined) => {
    for (const item of items ?? []) {
      add(item.labelKey);
      visitNav(item.children);
    }
  };
  const visitFieldHint = (hint: FieldHint | undefined) => {
    if (!hint) return;
    add(hint.labelKey);
    add(hint.placeholderKey);
    add(hint.helpKey);
  };
  const visitReaction = (r: Reaction | undefined) => {
    if (!r) return;
    add(r.toastKey);
    if (r.cases) {
      for (const branch of Object.values(r.cases)) {
        visitReaction(branch);
      }
    }
  };
  const visitBlock = (blk: Block) => {
    add(blk.titleKey);
    add(blk.subtitleKey);
    add(blk.textKey);
    add(blk.submitLabelKey);
    add(blk.confirmKey);
    for (const l of blk.links ?? []) add(l.labelKey);
    for (const s of blk.sections ?? []) add(s.titleKey);
    for (const fh of Object.values(blk.fields ?? {})) visitFieldHint(fh);
    for (const ux of Object.values(blk.flowUx ?? {})) {
      add(ux.labelKey);
      add(ux.confirmKey);
    }
    for (const act of Object.values(blk.actions ?? {})) {
      add(act.labelKey);
      add(act.confirmKey);
      visitReaction(act.onSuccess);
    }
    visitReaction(blk.onSelect);
    visitReaction(blk.onSuccess);
  };

  visitNav(ui.navigation);
  for (const s of Object.values(ui.schemas ?? {})) {
    for (const fh of Object.values(s.fields ?? {})) visitFieldHint(fh);
  }
  for (const p of Object.values(ui.pages ?? {})) {
    add(p.titleKey);
    for (const b of p.blocks) visitBlock(b);
    for (const d of Object.values(p.dialogs ?? {})) {
      add(d.titleKey);
      for (const b of d.blocks) visitBlock(b);
    }
  }
  for (const ws of Object.values(ui.workspaces ?? {})) {
    add(`${ws.basePath.replace(/^\/+/, '').replace(/\/.*/, '')}.list.pageTitle`);
    for (const sec of ws.sections ?? []) add(sec.titleKey);
    for (const rel of ws.related ?? []) add(rel.titleKey);
    for (const ux of Object.values(ws.flowUx ?? {})) {
      add(ux.labelKey);
      add(ux.confirmKey);
    }
  }
  for (const wsName of Object.keys(ui.workspaces ?? {})) {
    add(`${wsName}.list.pageTitle`);
    add(`${wsName}.list.title`);
    add(`${wsName}.detail.pageTitle`);
    add(`${wsName}.detail.title`);
    add(`${wsName}.create.title`);
    add(`${wsName}.create.submit`);
    add(`${wsName}.create.success`);
  }
  return keys;
}

export function loadUiE2eManifest(
  manifestFilePath: string,
  schemaPath: string,
): LoadedUiE2eContext {
  const absPath = resolve(manifestFilePath);
  const rawYaml = readFileSync(absPath, 'utf8');
  const parsed = parseYaml(rawYaml);
  const validate = getSchemaValidator(schemaPath);
  if (!validate(parsed)) {
    const details = (validate.errors ?? [])
      .map((e) => `${e.instancePath || '/'}: ${e.message ?? 'invalid'}`)
      .join('\n  - ');
    throw new Error(`Invalid ui-e2e.portloom.yaml (${absPath}):\n  - ${details}`);
  }

  const manifest = structuredClone(parsed) as UiE2eManifest;
  const rawFixtures = manifest.fixtures ?? {};
  const resolvedFixtures: Record<string, unknown> = {};
  for (const key of Object.keys(rawFixtures)) {
    resolvedFixtures[key] = resolveNamedFixture(key, rawFixtures, new Set());
  }

  if (manifest.witnesses?.operations) {
    const resolvedOps: Record<string, OperationWitness> = {};
    for (const [opId, opWit] of Object.entries(manifest.witnesses.operations)) {
      const next: OperationWitness = resolveExchange(opWit, rawFixtures);
      if (opWit.variants) {
        next.variants = Object.fromEntries(
          Object.entries(opWit.variants).map(([k, v]) => [k, resolveExchange(v, rawFixtures)]),
        );
      }
      if (opWit.cases) {
        next.cases = Object.fromEntries(
          Object.entries(opWit.cases).map(([k, v]) => [k, resolveExchange(v, rawFixtures)]),
        );
      }
      resolvedOps[opId] = next;
    }
    manifest.witnesses.operations = resolvedOps;
  }

  if (manifest.journeys) {
    for (const journey of Object.values(manifest.journeys)) {
      for (const step of journey.steps) {
        if (step.act?.input !== undefined) {
          step.act.input = resolvePayload(step.act.input, rawFixtures, new Set());
        }
      }
    }
  }

  const uiContractPath = resolve(dirname(absPath), manifest.uiContract);
  const uiYamlText = readFileSync(uiContractPath, 'utf8');
  const rawUiManifest = parseUiManifestYaml(uiYamlText);
  const openApiPath = resolve(dirname(uiContractPath), rawUiManifest.contract);
  const openApiYamlText = readFileSync(openApiPath, 'utf8');

  const loadedUi = loadAndValidateManifest(uiYamlText, openApiYamlText);
  if (!loadedUi.valid || !loadedUi.compiled) {
    const msgs = loadedUi.diagnostics.map((d) => `[${d.code}] ${d.path}: ${d.message}`).join('\n');
    throw new Error(`Governing ui.portloom.yaml failed validation:\n${msgs}`);
  }

  return {
    manifestPath: absPath,
    uiContractPath,
    openApiPath,
    manifest,
    rawUiManifest,
    compiledUi: loadedUi.compiled,
    openApi: loadedUi.openApi,
    resolvedFixtures,
    declaredI18nKeys: collectI18nKeys(rawUiManifest),
  };
}

export function verifyUiWitnessCoverage(ctx: LoadedUiE2eContext): string[] {
  const gaps: string[] = [];
  const opWitnesses = ctx.manifest.witnesses?.operations ?? {};
  const hookWitnesses = ctx.manifest.witnesses?.hooks ?? {};

  const checkBlock = (blk: Block, scope: string) => {
    if (blk.operationId && !opWitnesses[blk.operationId]) {
      gaps.push(`Missing operation witness for '${blk.operationId}' (${scope})`);
    }
    if (blk.kind === 'custom' && blk.customHook && !hookWitnesses[blk.customHook]) {
      gaps.push(`Missing custom block hook witness for '${blk.customHook}' (${scope})`);
    }
    for (const [actKey, act] of Object.entries(blk.actions ?? {})) {
      if (!opWitnesses[act.operationId]) {
        gaps.push(
          `Missing action operation witness for '${act.operationId}' (${scope} action '${actKey}')`,
        );
      }
    }
    if (blk.onSuccess?.switchOn && blk.onSuccess.cases && blk.operationId) {
      const opWit = opWitnesses[blk.operationId];
      for (const caseKey of Object.keys(blk.onSuccess.cases)) {
        if (!opWit?.cases?.[caseKey]) {
          gaps.push(
            `Missing Reaction.switchOn case witness '${blk.operationId}#${caseKey}' (${scope})`,
          );
        }
      }
    }
    if (blk.onSuccess?.effect === 'custom-hook' && blk.onSuccess.effectHook) {
      if (!hookWitnesses[blk.onSuccess.effectHook]) {
        gaps.push(
          `Missing Reaction.effectHook witness for '${blk.onSuccess.effectHook}' (${scope})`,
        );
      }
    }
  };

  for (const [pageKey, page] of Object.entries(ctx.compiledUi.pages)) {
    for (const slot of Object.values(page.load ?? {})) {
      if (!opWitnesses[slot.operationId]) {
        gaps.push(`Missing load operation witness for '${slot.operationId}' (page '${pageKey}')`);
      }
    }
    for (const blk of page.blocks) checkBlock(blk, `page '${pageKey}'`);
    for (const [dlgKey, dlg] of Object.entries(page.dialogs ?? {})) {
      for (const blk of dlg.blocks) checkBlock(blk, `page '${pageKey}' dialog '${dlgKey}'`);
    }
  }

  for (const [schemaName, schemaHint] of Object.entries(ctx.rawUiManifest.schemas ?? {})) {
    for (const [fieldName, fh] of Object.entries(schemaHint.fields ?? {})) {
      if (fh.widget === 'custom' && fh.customHook && !hookWitnesses[fh.customHook]) {
        gaps.push(
          `Missing custom widget hook witness for '${fh.customHook}' (${schemaName}.${fieldName})`,
        );
      }
      if (fh.lookup && !opWitnesses[fh.lookup.searchOperationId]) {
        gaps.push(
          `Missing lookup searchOperationId witness for '${fh.lookup.searchOperationId}' (${schemaName}.${fieldName})`,
        );
      }
    }
  }

  return gaps;
}
