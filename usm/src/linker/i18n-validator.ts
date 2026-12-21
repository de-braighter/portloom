import type {
  ApplicationSkeleton,
  CompiledEffectPlan,
  CompiledInvariant,
  CompiledSurfaceNode
} from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";

export interface I18nValidationOptions {
  readonly includeUiLabels?: boolean;
}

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
    const walkSurface = (node: CompiledSurfaceNode | undefined): void => {
      if (!node) return;
      for (const trig of node.triggers ?? []) {
        keys.add(`${skeleton.moduleId}.transitions.${trig.intent}`);
      }
      if (node.model && skeleton.models[node.model]) {
        const hidden = new Set(node.uiDelta?.hidden ?? []);
        const explicitList = node.uiDelta?.fields ?? node.uiDelta?.columns;
        const fieldNames = explicitList ?? Object.keys(skeleton.models[node.model]!.fields);
        for (const fName of fieldNames) {
          if (hidden.has(fName)) continue;
          keys.add(`${skeleton.moduleId}.${node.model}.${fName}.label`);
        }
      }
      walkSurface(node.content);
      for (const reg of Object.values(node.regions ?? {})) {
        walkSurface(reg);
      }
      for (const step of node.steps ?? []) {
        for (const trig of step.triggers ?? []) {
          keys.add(`${skeleton.moduleId}.transitions.${trig.intent}`);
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
