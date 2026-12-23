import type {
  ApplicationSkeleton,
  CompiledEffectPlan,
  CompiledInvariant,
  CompiledSurfaceNode,
  JsonObj
} from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";

export interface I18nValidationOptions {
  readonly includeUiLabels?: boolean;
}

export interface VerifiedI18nCatalogBundle {
  readonly catalog: string;
  readonly defaultLocale: string;
  readonly locales: readonly string[];
  readonly moduleIds: readonly string[];
  readonly requiredKeyCount: number;
  readonly totalCatalogKeyCount: number;
  readonly messages: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const ALLOWED_I18N_ROOT_KEYS = new Set([
  "$schema",
  "usmVersion",
  "kind",
  "catalog",
  "description",
  "defaultLocale",
  "locales",
  "includeUiLabels",
  "modules",
  "messages"
]);

export function extractRequiredI18nKeys(
  skeleton: ApplicationSkeleton,
  options?: I18nValidationOptions
): readonly string[] {
  const keys = new Set<string>();

  const collectInvariants = (invs: readonly CompiledInvariant[] | undefined): void => {
    for (const inv of invs ?? []) {
      if (inv.errorKey && inv.errorKey.trim().length > 0) {
        keys.add(inv.errorKey.trim());
      }
    }
  };

  const collectEffects = (effs: readonly CompiledEffectPlan[] | undefined): void => {
    for (const eff of effs ?? []) {
      if (eff.onSuccessNotify?.key && eff.onSuccessNotify.key.trim().length > 0) {
        keys.add(eff.onSuccessNotify.key.trim());
      }
    }
  };

  for (const machine of Object.values(skeleton.machines)) {
    if (machine.createTransition) {
      collectInvariants(machine.createTransition.invariants);
      collectEffects(machine.createTransition.effects);
      for (const br of Object.values(machine.createTransition.decide?.branches ?? {})) {
        collectEffects(br.effects);
      }
    }

    for (const stateNode of Object.values(machine.states)) {
      collectInvariants(stateNode.stateInvariants);
      collectEffects(stateNode.entryEffects);
      for (const alw of stateNode.alwaysTransitions ?? []) {
        collectEffects(alw.effects);
      }
      for (const trans of Object.values(stateNode.transitions)) {
        collectInvariants(trans.invariants);
        collectEffects(trans.effects);
        for (const br of Object.values(trans.decide?.branches ?? {})) {
          collectEffects(br.effects);
        }
      }
    }
  }

  for (const fp of Object.values(skeleton.fieldPolicies)) {
    if (fp.errorKey && fp.errorKey.trim().length > 0) {
      keys.add(fp.errorKey.trim());
    }
  }

  if (options?.includeUiLabels && skeleton.kind === "FrontendModule" && skeleton.adapterPlans.surfaces) {
    const addKeyIfNonEmpty = (k: string | undefined): void => {
      if (k && k.trim().length > 0) keys.add(k.trim());
    };

    const shell = skeleton.adapterPlans.surfaces.shell;
    if (shell) {
      addKeyIfNonEmpty(shell.titleKey);
      addKeyIfNonEmpty(shell.subtitleKey);
      if (shell.topBanner) {
        addKeyIfNonEmpty(shell.topBanner.strongKey);
        addKeyIfNonEmpty(shell.topBanner.textKey);
      }
      for (const b of shell.banners ?? []) {
        addKeyIfNonEmpty(b.summaryKey);
        addKeyIfNonEmpty(b.strongKey);
        addKeyIfNonEmpty(b.textKey);
        addKeyIfNonEmpty(b.metaKey);
      }
      for (const nav of shell.nav ?? []) {
        addKeyIfNonEmpty(nav.labelKey ?? `${skeleton.moduleId}.transitions.${nav.intent}`);
      }
    }

    const walkSurface = (node: CompiledSurfaceNode | undefined): void => {
      if (!node) return;
      addKeyIfNonEmpty(node.headingKey);
      addKeyIfNonEmpty(node.subtitleKey);
      addKeyIfNonEmpty(node.descriptionKey);
      addKeyIfNonEmpty(node.textKey);
      for (const trig of node.triggers ?? []) {
        addKeyIfNonEmpty(trig.labelKey ?? `${skeleton.moduleId}.transitions.${trig.intent}`);
      }
      if (node.model && skeleton.models[node.model]) {
        const hidden = new Set(node.uiDelta?.hidden ?? []);
        const groupFields = node.uiDelta?.groups?.flatMap((g) => g.fields);
        for (const grp of node.uiDelta?.groups ?? []) {
          addKeyIfNonEmpty(grp.headingKey);
        }
        const explicitList = node.uiDelta?.fields ?? groupFields ?? node.uiDelta?.columns;
        const archLower = node.archetype.toLowerCase();
        const autoEnumeratesFields =
          archLower === "form" ||
          archLower === "readview" ||
          archLower === "table" ||
          archLower === "cardlist";
        const fieldNames =
          explicitList ??
          (autoEnumeratesFields ? Object.keys(skeleton.models[node.model]!.fields) : []);
        for (const fName of fieldNames) {
          if (hidden.has(fName)) continue;
          keys.add(`${skeleton.moduleId}.${node.model}.${fName}.label`);
        }
      }
      walkSurface(node.content);
      for (const item of node.items ?? []) {
        walkSurface(item);
      }
      for (const tab of node.tabs ?? []) {
        addKeyIfNonEmpty(tab.labelKey ?? `${skeleton.moduleId}.tabs.${tab.id}`);
        for (const trig of tab.triggers ?? []) {
          addKeyIfNonEmpty(trig.labelKey ?? `${skeleton.moduleId}.transitions.${trig.intent}`);
        }
        walkSurface(tab.content);
      }
      for (const kpi of node.kpis ?? []) {
        addKeyIfNonEmpty(kpi.labelKey);
        addKeyIfNonEmpty(kpi.noteKey);
      }
      for (const reg of Object.values(node.regions ?? {})) {
        walkSurface(reg);
      }
      for (const step of node.steps ?? []) {
        for (const trig of step.triggers ?? []) {
          addKeyIfNonEmpty(trig.labelKey ?? `${skeleton.moduleId}.transitions.${trig.intent}`);
        }
        walkSurface(step.content);
      }
    };

    walkSurface(skeleton.adapterPlans.surfaces.root);
    for (const ov of skeleton.adapterPlans.surfaces.overlays) {
      walkSurface(ov);
    }
  }

  return [...keys].sort();
}

export function verifySkeletonI18nCatalog(
  skeleton: ApplicationSkeleton,
  catalogsByLocale: Readonly<Record<string, Readonly<Record<string, string>>>>,
  options?: I18nValidationOptions
): {
  readonly requiredKeys: readonly string[];
  readonly verifiedLocales: readonly string[];
} {
  const locales = Object.keys(catalogsByLocale);
  if (locales.length === 0) {
    throw new SkeletonCompileError(
      "MISSING_I18N_KEY",
      "At least one locale catalog must be provided for i18n verification",
      skeleton.moduleId
    );
  }

  const requiredKeys = extractRequiredI18nKeys(skeleton, options);
  const missingEntries: string[] = [];

  for (const locale of locales) {
    const dict = catalogsByLocale[locale] ?? {};
    for (const reqKey of requiredKeys) {
      const val = dict[reqKey];
      if (typeof val !== "string" || val.trim().length === 0) {
        missingEntries.push(`${locale}:${reqKey}`);
      }
    }
  }

  if (missingEntries.length > 0) {
    throw new SkeletonCompileError(
      "MISSING_I18N_KEY",
      `Missing i18n translation key(s) for module '${skeleton.moduleId}': ${missingEntries.join(", ")}`,
      skeleton.moduleId
    );
  }

  return {
    requiredKeys,
    verifiedLocales: locales
  };
}

export function verifyI18nCatalogDocument(
  raw: JsonObj,
  compiledSkeletons: readonly ApplicationSkeleton[],
  sourceLabel = "I18nCatalog"
): VerifiedI18nCatalogBundle {
  if (raw["usmVersion"] !== "1.0" || raw["kind"] !== "I18nCatalog") {
    throw new SkeletonCompileError(
      "INVALID_MODULE_HEADER",
      "Expected usmVersion='1.0' and kind='I18nCatalog'",
      sourceLabel
    );
  }
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_I18N_ROOT_KEYS.has(k)) {
      throw new SkeletonCompileError(
        "UNKNOWN_MANIFEST_PROPERTY",
        `Unknown property '${k}' in I18nCatalog`,
        `I18nCatalog.${k}`
      );
    }
  }

  const catalog = String(raw["catalog"] ?? "").trim();
  if (!catalog) {
    throw new SkeletonCompileError(
      "INVALID_MODULE_HEADER",
      "I18nCatalog requires non-empty 'catalog'",
      sourceLabel
    );
  }
  const locales = Array.isArray(raw["locales"])
    ? (raw["locales"] as readonly unknown[]).map((l) => String(l ?? "").trim()).filter(Boolean)
    : [];
  if (locales.length === 0) {
    throw new SkeletonCompileError(
      "MISSING_I18N_KEY",
      "I18nCatalog requires non-empty 'locales' array",
      catalog
    );
  }
  const defaultLocale =
    typeof raw["defaultLocale"] === "string" && raw["defaultLocale"].trim()
      ? raw["defaultLocale"].trim()
      : locales[0]!;
  if (!locales.includes(defaultLocale)) {
    throw new SkeletonCompileError(
      "MISSING_I18N_KEY",
      `defaultLocale '${defaultLocale}' must be included in locales [${locales.join(", ")}]`,
      catalog
    );
  }

  const rawMessages = (raw["messages"] as JsonObj | undefined) ?? {};
  const messages: Record<string, Record<string, string>> = {};
  const allDefinedKeys = new Set<string>();

  for (const loc of locales) {
    const locObj = rawMessages[loc];
    if (!locObj || typeof locObj !== "object" || Array.isArray(locObj)) {
      throw new SkeletonCompileError(
        "MISSING_I18N_KEY",
        `I18nCatalog '${catalog}' is missing messages dictionary for locale '${loc}'`,
        `${catalog}.messages.${loc}`
      );
    }
    const dict: Record<string, string> = {};
    for (const [k, v] of Object.entries(locObj as JsonObj)) {
      const strVal = typeof v === "string" ? v : String(v ?? "");
      dict[k] = strVal;
      allDefinedKeys.add(k);
    }
    messages[loc] = dict;
  }

  const asymmetricMissing: string[] = [];
  for (const key of [...allDefinedKeys].sort()) {
    for (const loc of locales) {
      const v = messages[loc]?.[key];
      if (typeof v !== "string" || v.trim().length === 0) {
        asymmetricMissing.push(`${loc}:${key}`);
      }
    }
  }
  if (asymmetricMissing.length > 0) {
    throw new SkeletonCompileError(
      "MISSING_I18N_KEY",
      `Asymmetric or empty translation key(s) in I18nCatalog '${catalog}': ${asymmetricMissing.join(", ")}`,
      catalog
    );
  }

  const includeUiLabels = raw["includeUiLabels"] !== false;
  const moduleIds: string[] = [];
  const unionRequiredKeys = new Set<string>();
  for (const skel of compiledSkeletons) {
    moduleIds.push(skel.moduleId);
    const res = verifySkeletonI18nCatalog(skel, messages, { includeUiLabels });
    for (const rk of res.requiredKeys) unionRequiredKeys.add(rk);
  }

  return {
    catalog,
    defaultLocale,
    locales,
    moduleIds,
    requiredKeyCount: unionRequiredKeys.size,
    totalCatalogKeyCount: allDefinedKeys.size,
    messages
  };
}
