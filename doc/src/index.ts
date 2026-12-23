// The public surface: build a document model from YAML and data, then hand it to a renderer.
export { build, Expressions, type Options, type Source } from "./build.ts";
export { readImage } from "./image.ts";
export { jsonOf } from "./json.ts";
export type { Block, Cell, Doc, Renderer, Theme } from "./model.ts";
export { renderDocx } from "./render/docx.ts";
export { renderPdf } from "./render/pdf.ts";
export { renderXlsx } from "./render/xlsx.ts";
