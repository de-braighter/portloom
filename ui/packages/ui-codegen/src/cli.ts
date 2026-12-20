#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseOpenApiYaml, parseUiManifestYaml } from '@portloom/client-core';
import { generateUiArtifacts } from './generator.js';

function parseArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const manifestPath = parseArg(args, '--ui') ?? parseArg(args, '--manifest');
  const explicitOpenApiPath = parseArg(args, '--openapi');
  const outDir = parseArg(args, '--out');

  if (!manifestPath || !outDir) {
    console.error('Usage: portloom-ui-codegen --ui <ui.portloom.yaml> [--openapi <openapi.yaml>] --out <dir>');
    process.exit(1);
  }

  const absManifest = resolve(manifestPath);
  const uiYaml = await readFile(absManifest, 'utf8');
  const manifest = parseUiManifestYaml(uiYaml);

  const absOpenApi = explicitOpenApiPath
    ? resolve(explicitOpenApiPath)
    : resolve(dirname(absManifest), manifest.contract);
  const openApiYaml = await readFile(absOpenApi, 'utf8');
  const openApi = parseOpenApiYaml(openApiYaml);

  const files = generateUiArtifacts(openApi, manifest, { validate: true });
  const absOut = resolve(outDir);
  await mkdir(absOut, { recursive: true });

  for (const [name, content] of Object.entries(files)) {
    await writeFile(resolve(absOut, name), content, 'utf8');
  }

  console.log(`Generated ${Object.keys(files).length} TypeScript contract files in ${absOut}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
