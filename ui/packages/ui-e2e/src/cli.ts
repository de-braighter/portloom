#!/usr/bin/env node
import { PortloomUiE2eEngine } from './browser-engine.js';
import { loadUiE2eManifest, verifyUiWitnessCoverage } from './loader.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let manifestPath: string | undefined;
  let uiBaseUrl: string | undefined;
  let apiBaseUrl: string | undefined;
  let controlUrl: string | undefined;
  let verifyOnly = false;
  let headless = true;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--manifest':
        manifestPath = args[++i];
        break;
      case '--ui-url':
        uiBaseUrl = args[++i];
        break;
      case '--api-url':
        apiBaseUrl = args[++i];
        break;
      case '--control-url':
        controlUrl = args[++i];
        break;
      case '--verify-coverage':
        verifyOnly = true;
        break;
      case '--headed':
        headless = false;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${args[i]}`);
    }
  }

  if (!manifestPath) {
    console.error(
      'Usage: portloom-ui-e2e --manifest <ui-e2e.portloom.yaml> [--verify-coverage] [--ui-url <url>] [--api-url <url>] [--control-url <url>]',
    );
    process.exit(2);
  }

  const ctx = loadUiE2eManifest(manifestPath);
  const gaps = verifyUiWitnessCoverage(ctx);
  if (gaps.length > 0) {
    console.error('UI witness coverage gaps detected:');
    for (const g of gaps) {
      console.error(`  - ${g}`);
    }
    process.exit(1);
  }

  if (verifyOnly) {
    console.log('OK: Schema valid and 100% UI operation & hook witness coverage verified.');
    return;
  }

  if (!uiBaseUrl) {
    console.error('--ui-url is required unless --verify-coverage is set.');
    process.exit(2);
  }

  const engine = new PortloomUiE2eEngine(ctx, {
    manifestPath,
    uiBaseUrl,
    apiBaseUrl,
    controlUrl,
    headless,
  });

  const results = await engine.runSuite();
  for (const r of results) {
    console.log(`PASS [${r.category}] ${r.name} (${r.durationMs}ms)`);
  }
  console.log(`Summary: ${results.length} UI E2E case(s) passed.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
