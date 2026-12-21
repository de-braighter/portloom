import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ApplicationSkeleton, JsonObj } from "../kernel/skeleton-types.js";
import { compileBackendModule } from "./backend-compiler.js";
import { SkeletonCompileError } from "./errors.js";
import { compileFrontendModule } from "./frontend-compiler.js";
import { compileAndVerifyRuleLibrary, type ValidatedRuleLibrary } from "./rule-library.js";
import { parseOpenApiContract, type ParsedOpenApiContract } from "./schema-folder.js";

export * from "./errors.js";
export * from "./rule-library.js";
export * from "./schema-folder.js";
export * from "./rule-inliner.js";
export * from "./backend-compiler.js";
export * from "./frontend-compiler.js";

export interface InMemoryBundleInput {
  readonly moduleDoc: JsonObj;
  readonly contracts?: Readonly<Record<string, JsonObj>>;
  readonly ruleLibraries?: Readonly<Record<string, JsonObj>>;
}

export function compileFromMemory(bundle: InMemoryBundleInput): ApplicationSkeleton {
  const rawMod = bundle.moduleDoc;
  const hash = createHash("sha256").update(JSON.stringify(bundle)).digest("hex");

  const libraries: Record<string, ValidatedRuleLibrary> = {};
  const rawLibImports = (rawMod["ruleLibraries"] as JsonObj | undefined) ?? {};
  for (const [alias, impVal] of Object.entries(rawLibImports)) {
    const imp = impVal as JsonObj;
    const srcKey = String(imp["source"] ?? alias);
    const libDoc = bundle.ruleLibraries?.[alias] ?? bundle.ruleLibraries?.[srcKey];
    if (!libDoc) {
      throw new SkeletonCompileError(
        "UNKNOWN_RULE_REFERENCE",
        `RuleLibrary '${alias}' ('${srcKey}') not provided in bundle`,
        `ruleLibraries.${alias}`
      );
    }
    libraries[alias] = compileAndVerifyRuleLibrary(libDoc, srcKey);
  }

  const contracts: Record<string, ParsedOpenApiContract> = {};
  const rawContracts = (rawMod["contracts"] as JsonObj | undefined) ?? {};
  for (const [alias, cVal] of Object.entries(rawContracts)) {
    const c = cVal as JsonObj;
    const openapiPath = String(c["openapi"] ?? alias);
    const oaDoc = bundle.contracts?.[alias] ?? bundle.contracts?.[openapiPath];
    if (!oaDoc) {
      throw new SkeletonCompileError(
        "UNKNOWN_CONTRACT_OR_OPERATION",
        `OpenAPI contract '${alias}' ('${openapiPath}') not provided in bundle`,
        `contracts.${alias}`
      );
    }
    contracts[alias] = parseOpenApiContract(
      alias,
      oaDoc,
      typeof c["affordanceField"] === "string" ? c["affordanceField"] : "_actions",
      typeof c["versionField"] === "string" ? c["versionField"] : "_version"
    );
  }

  if (rawMod["kind"] === "BackendModule") {
    return compileBackendModule(rawMod, contracts, libraries, hash);
  }
  if (rawMod["kind"] === "FrontendModule") {
    return compileFrontendModule(rawMod, contracts, libraries, hash);
  }
  throw new SkeletonCompileError(
    "INVALID_MODULE_HEADER",
    `Expected kind 'BackendModule' or 'FrontendModule', got '${String(rawMod["kind"])}'`
  );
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
