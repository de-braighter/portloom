#!/usr/bin/env node
// Command line: portloom-doc <name.doc.portloom.yaml> [--data file] [--to pdf,docx,xlsx,json] [--out folder] [--core]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { build, Expressions } from "./build.ts";
import { jsonOf } from "./json.ts";
import { readImage } from "./image.ts";
import type { Renderer } from "./model.ts";
import { renderDocx } from "./render/docx.ts";
import { renderPdf } from "./render/pdf.ts";
import { renderXlsx } from "./render/xlsx.ts";
const renderJson: Renderer = async (doc) => new TextEncoder().encode(`${JSON.stringify(jsonOf(doc), null, 1)}\n`); // the model itself, for a renderer elsewhere
const RENDERERS = new Map<string, Renderer>([["pdf", renderPdf], ["docx", renderDocx], ["xlsx", renderXlsx], ["json", renderJson]]); // a new format is one entry

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { data: { type: "string" }, to: { type: "string", default: "pdf,docx,xlsx" }, out: { type: "string", default: "." }, core: { type: "boolean", default: false } } });
  const file = positionals[0];
  if (!file) throw new Error("Usage: portloom-doc <name.doc.portloom.yaml> [--data file] [--to pdf,docx,xlsx,json] [--out folder] [--core]");
  const read = (path: string) => parse(readFileSync(path, "utf8"));
  const near = (path: string) => read(resolve(dirname(file), path));
  const source = read(file);
  const data = values.data ? read(values.data) : typeof source?.data === "string" ? near(source.data) : undefined;
  const themePath = typeof source?.theme === "string" ? resolve(dirname(file), source.theme) : undefined;
  const beside = (path: string) => (image: string) => readImage(readFileSync(resolve(dirname(path), image)), image);
  const doc = build({ yaml: source, image: beside(file) }, data, themePath ? { yaml: read(themePath), image: beside(themePath) } : undefined, { expressions: values.core ? Expressions.core : Expressions.computed });
  mkdirSync(values.out, { recursive: true });
  for (const format of values.to.split(",")) {
    const render = RENDERERS.get(format);
    if (!render) throw new Error(`Format "${format}" is unknown, allowed: ${[...RENDERERS.keys()].join(", ")}`);
    const target = join(values.out, `${basename(file).replace(/(\.doc\.portloom)?\.ya?ml$/, "")}.${format}`);
    writeFileSync(target, await render(doc));
    console.log(target);
  }
} catch (e) { console.error((e as Error).message); process.exitCode = 1; }
