import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import { getPathValue } from "../../kernel/json-logic.js";
import {
  decodeBase64ToBytes,
  patchOpenXmlWorkbook,
  type OpenXmlWorkbookPatchSpec
} from "../../kernel/openxml-workbook.js";
import type { EffectMetadata } from "../../kernel/ports.js";
import type { CompiledDocumentTemplatePlan, JsonObj } from "../../kernel/skeleton-types.js";
import {
  buildMinimalPdfBytes,
  interpolateDocumentTemplate,
  type DocumentTemplateRenderer
} from "./blob-claim-check.js";

interface PortloomDocModule {
  readonly build: (
    source: { readonly yaml: unknown; readonly image: (path: string) => unknown },
    data?: Record<string, unknown>,
    themeFile?: { readonly yaml: unknown; readonly image: (path: string) => unknown }
  ) => unknown;
  readonly readImage: (bytes: Uint8Array) => unknown;
  readonly renderPdf: (doc: unknown) => Promise<Uint8Array>;
  readonly renderDocx: (doc: unknown) => Promise<Uint8Array>;
  readonly renderXlsx: (doc: unknown) => Promise<Uint8Array>;
}

let cachedPortloomDocPromise: Promise<PortloomDocModule> | undefined;

async function loadPortloomDocModule(): Promise<PortloomDocModule> {
  if (!cachedPortloomDocPromise) {
    cachedPortloomDocPromise = (async () => {
      const candidates = [
        resolve(process.cwd(), "../doc/dist/index.js"),
        resolve(process.cwd(), "doc/dist/index.js"),
        resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../../../../doc/dist/index.js"),
        resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../../../../../doc/dist/index.js")
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return (await import(pathToFileURL(candidate).href)) as PortloomDocModule;
        }
      }
      throw new Error(
        "@portloom/doc renderer is not built (expected doc/dist/index.js — run 'npm run build' in doc/)"
      );
    })();
  }
  return cachedPortloomDocPromise;
}

function inferDocFormat(
  explicitFormat: string | undefined,
  mimeType: string
): "pdf" | "docx" | "xlsx" {
  const f = (explicitFormat ?? "").trim().toLowerCase();
  if (f === "pdf" || f === "docx" || f === "xlsx") return f;
  const m = mimeType.toLowerCase();
  if (m.includes("wordprocessingml") || m.endsWith("msword")) return "docx";
  if (m.includes("spreadsheetml") || m.includes("ms-excel")) return "xlsx";
  return "pdf";
}

export function createPortloomDocumentRenderer(): DocumentTemplateRenderer {
  return async (
    tpl: CompiledDocumentTemplatePlan,
    data: JsonObj,
    metadata: EffectMetadata
  ): Promise<Uint8Array> => {
    // 1. OpenXML (.xlsm / .xlsx) Form-Template In-Place Cell Patching
    if (tpl.workbookPatch) {
      const wp = tpl.workbookPatch;
      if (!wp.templateBase64) {
        throw new Error(
          `DocumentTemplate '${tpl.templateId}' workbookPatch has no loaded templateBase64`
        );
      }
      const templateBytes = decodeBase64ToBytes(wp.templateBase64);
      const rawSheets = getPathValue(data, wp.sheetsFrom);
      if (!rawSheets || typeof rawSheets !== "object" || Array.isArray(rawSheets)) {
        throw new Error(
          `DocumentTemplate '${tpl.templateId}' workbookPatch.sheetsFrom '${wp.sheetsFrom}' did not resolve to a sheet->cell object`
        );
      }
      const rawForce = wp.forceCellsFrom ? getPathValue(data, wp.forceCellsFrom) : undefined;
      const patchSpec: OpenXmlWorkbookPatchSpec = {
        sheets: rawSheets as Readonly<Record<string, Readonly<Record<string, string | number>>>>,
        ...(rawForce && typeof rawForce === "object" && !Array.isArray(rawForce)
          ? { forceCells: rawForce as Readonly<Record<string, readonly string[]>> }
          : {}),
        unlockedOnly: wp.unlockedOnly === true,
        forbidFormulaOverwrite: wp.forbidFormulaOverwrite !== false,
        fullCalcOnLoad: wp.fullCalcOnLoad !== false,
        formulaSafeStrings: wp.formulaSafeStrings !== false
      };
      const patched = patchOpenXmlWorkbook(templateBytes, patchSpec, (raw) =>
        new Uint8Array(deflateRawSync(raw))
      );
      return patched.bytes;
    }

    // 2. @portloom/doc Neutral Document Model -> PDF / DOCX / XLSX
    if (tpl.docDefinition) {
      const docMod = await loadPortloomDocModule();
      const baseDir = tpl.assetBaseDir ?? process.cwd();
      const loadImg = (imgPath: string) => {
        const abs = resolve(baseDir, imgPath);
        return docMod.readImage(new Uint8Array(readFileSync(abs)));
      };
      const builtDoc = docMod.build(
        { yaml: tpl.docDefinition, image: loadImg },
        data,
        tpl.docTheme ? { yaml: tpl.docTheme, image: loadImg } : undefined
      );
      const fmt = inferDocFormat(tpl.format, tpl.mimeType);
      if (fmt === "docx") return new Uint8Array(await docMod.renderDocx(builtDoc));
      if (fmt === "xlsx") return new Uint8Array(await docMod.renderXlsx(builtDoc));
      return new Uint8Array(await docMod.renderPdf(builtDoc));
    }

    // 3. Plain / Interpolated Text, UTF-8 BOM CSV, or Zero-Dep Minimal PDF-1.4
    let bodyText: string;
    if (tpl.contentFrom) {
      const extracted = getPathValue(data, tpl.contentFrom);
      bodyText = extracted === undefined || extracted === null ? "" : String(extracted);
    } else if (tpl.templateBody) {
      bodyText = interpolateDocumentTemplate(tpl.templateBody, data);
    } else {
      bodyText = Object.entries(data)
        .filter(([, v]) => typeof v !== "object")
        .map(([k, v]) => `${k}: ${String(v)}`)
        .join("\n");
    }

    if (tpl.mimeType.toLowerCase() === "application/pdf") {
      return buildMinimalPdfBytes(`${tpl.templateId} (${metadata.aggregateId})`, bodyText);
    }
    const finalText = tpl.utf8Bom ? `\uFEFF${bodyText}` : bodyText;
    return new Uint8Array(Buffer.from(finalText, "utf8"));
  };
}
