import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse as parseYaml } from 'yaml';
import {
  loadAndValidateManifest,
  parseUiManifestYaml,
  type Block,
  type FieldHint,
  type NavigationItem,
  type Reaction,
  type UiPortloomManifest,
} from '@portloom/client-core';
import type {
  LoadedUiE2eContext,
  OperationExchange,
  OperationWitness,
  UiE2eManifest,
} from './types.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCHEMA_PATH = resolve(MODULE_DIR, '../../../../schemas/v1/ui-e2e-portloom.schema.json');

let cachedValidator: ReturnType<Ajv2020['compile']> | undefined;

function getSchemaValidator(schemaPath = DEFAULT_SCHEMA_PATH) {
  if (!cachedValidator) {
    const rawSchema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
    const ajv = new Ajv2020({
      allErrors: true,
      strict: false,
      formats: {
        duration: /^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/,
      },
    });
    cachedValidator = ajv.compile(rawSchema);
  }
  return cachedValidator;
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
      if (k === 'from') {
        continue;
      }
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
    for (const l of blk.links ?? []) {
      add(l.labelKey);
    }
    for (const s of blk.sections ?? []) {
      add(s.titleKey);
    }
    for (const fh of Object.values(blk.fields ?? {})) {
      visitFieldHint(fh);
    }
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
    for (const fh of Object.values(s.fields ?? {})) {
      visitFieldHint(fh);
    }
  }
  for (const p of Object.values(ui.pages ?? {})) {
    add(p.titleKey);
    for (const b of p.blocks) {
      visitBlock(b);
    }
    for (const d of Object.values(p.dialogs ?? {})) {
      add(d.titleKey);
      for (const b of d.blocks) {
        visitBlock(b);
      }
    }
  }
  for (const ws of Object.values(ui.workspaces ?? {})) {
    for (const sec of ws.sections ?? []) {
      add(sec.titleKey);
    }
    for (const rel of ws.related ?? []) {
      add(rel.titleKey);
    }
    for (const ux of Object.values(ws.flowUx ?? {})) {
      add(ux.labelKey);
      add(ux.confirmKey);
    }
  }
  return keys;
}

export function loadUiE2eManifest(
  manifestFilePath: string,
  schemaPath = DEFAULT_SCHEMA_PATH,
): LoadedUiE2eContext {
  const absPath = resolve(manifestFilePath);
  const rawYaml = readFileSync(absPath, 'utf8');
  const parsed = parseYaml(rawYaml);
  const validate = getSchemaValidator(schemaPath);
  const valid = validate(parsed);
  if (!valid) {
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

  // Resolve fixture references inside witnesses.operations and journeys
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
        gaps.push(`Missing action operation witness for '${act.operationId}' (${scope} action '${actKey}')`);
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
        gaps.push(`Missing Reaction.effectHook witness for '${blk.onSuccess.effectHook}' (${scope})`);
      }
    }
  };

  for (const [pageKey, page] of Object.entries(ctx.compiledUi.pages)) {
    for (const slot of Object.values(page.load ?? {})) {
      if (!opWitnesses[slot.operationId]) {
        gaps.push(`Missing load operation witness for '${slot.operationId}' (page '${pageKey}')`);
      }
    }
    for (const blk of page.blocks) {
      checkBlock(blk, `page '${pageKey}'`);
    }
    for (const [dlgKey, dlg] of Object.entries(page.dialogs ?? {})) {
      for (const blk of dlg.blocks) {
        checkBlock(blk, `page '${pageKey}' dialog '${dlgKey}'`);
      }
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
