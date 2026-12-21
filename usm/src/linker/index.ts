import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ApplicationSkeleton, JsonObj } from "../kernel/skeleton-types.js";
import { compileFromMemory } from "./browser-compiler.js";
import { verifyI18nCatalogDocument, type VerifiedI18nCatalogBundle } from "./i18n-validator.js";
import { compileAndVerifyRuleLibrary, type ValidatedRuleLibrary } from "./rule-library.js";

export * from "./browser-compiler.js";

export function verifyI18nCatalogFile(i18nYamlPath: string): VerifiedI18nCatalogBundle {
  const absPath = resolve(i18nYamlPath);
  const baseDir = dirname(absPath);
  const raw = parseYaml(readFileSync(absPath, "utf8")) as JsonObj;
  const moduleRelPaths = Array.isArray(raw["modules"])
    ? (raw["modules"] as readonly unknown[]).map((m) => String(m ?? "").trim()).filter(Boolean)
    : [];
  const compiledSkeletons = moduleRelPaths.map((relMod) => compileFromFile(resolve(baseDir, relMod)));
  return verifyI18nCatalogDocument(raw, compiledSkeletons, absPath);
}

export function compileFromFile(moduleYamlPath: string): ApplicationSkeleton {
  const absModPath = resolve(moduleYamlPath);
  const baseDir = dirname(absModPath);
  const modText = readFileSync(absModPath, "utf8");
  const moduleDoc = parseYaml(modText) as JsonObj;

  const contracts: Record<string, JsonObj> = {};
  const rawContracts = (moduleDoc["contracts"] as JsonObj | undefined) ?? {};
  for (const [alias, cVal] of Object.entries(rawContracts)) {
    const relPath = String((cVal as JsonObj)["openapi"]);
    const oaText = readFileSync(resolve(baseDir, relPath), "utf8");
    contracts[alias] = parseYaml(oaText) as JsonObj;
  }

  const ruleLibraries: Record<string, JsonObj> = {};
  const rawLibs = (moduleDoc["ruleLibraries"] as JsonObj | undefined) ?? {};
  for (const [alias, lVal] of Object.entries(rawLibs)) {
    const relPath = String((lVal as JsonObj)["source"]);
    const libText = readFileSync(resolve(baseDir, relPath), "utf8");
    ruleLibraries[alias] = parseYaml(libText) as JsonObj;
  }

  return compileFromMemory({ moduleDoc, contracts, ruleLibraries });
}

export function verifyRuleLibraryFile(ruleYamlPath: string): ValidatedRuleLibrary {
  const absPath = resolve(ruleYamlPath);
  const doc = parseYaml(readFileSync(absPath, "utf8")) as JsonObj;
  return compileAndVerifyRuleLibrary(doc, absPath);
}
