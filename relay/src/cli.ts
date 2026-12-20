import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startAllAvailableBackends } from './backends.ts';
import { discoverClients } from './clients.ts';
import {
  resolveRelayPaths,
  startOidcJwtIssuer,
  startSharedDatabaseHost,
  startUpstreamStubServer,
} from './infra.ts';
import { buildMatrixReportMarkdown } from './report.ts';
import { runCrossMatrixSweep } from './suites/cross-matrix.ts';
import { runOlympicPolyglotRelay } from './suites/olympic-relay.ts';
import type { CrossMatrixReport, OlympicRelayReport } from './types.ts';

export interface RelayExecutionResult {
  olympic: OlympicRelayReport;
  matrix: CrossMatrixReport;
  reportPath: string;
  activeBackendIds: string[];
  activeClientIds: string[];
}

export async function executeFullRelayRun(): Promise<RelayExecutionResult> {
  const paths = resolveRelayPaths();
  console.log('[relay] Starting shared H2 PgServer/TCP DB, RS256 JWKS issuer, and upstream stub server...');
  const db = await startSharedDatabaseHost(paths);
  const jwt = await startOidcJwtIssuer();
  const stubs = await startUpstreamStubServer();

  const { active: activeBackends, inventory: backendInventory } = await startAllAvailableBackends({
    paths,
    db,
    jwt,
    stubs,
  });
  const { active: activeClients, inventory: clientInventory } = discoverClients(paths);

  console.log(
    `[relay] Active backends (${activeBackends.length}): ${activeBackends.map((b) => `${b.id}@${b.httpUrl}`).join(', ')}`,
  );
  console.log(
    `[relay] Active clients (${activeClients.length}): ${activeClients.map((c) => c.descriptor.id).join(', ')}`,
  );
  for (const b of backendInventory.filter((x) => x.status !== 'ACTIVE')) {
    console.log(`[relay] Backend ${b.id} [${b.status}]: ${b.reason ?? ''}`);
  }
  for (const c of clientInventory.filter((x) => x.status !== 'ACTIVE')) {
    console.log(`[relay] Client ${c.id} [${c.status}]: ${c.reason ?? ''}`);
  }

  try {
    if (activeBackends.length < 2) {
      throw new Error(`Expected >= 2 active backends (e.g. java + go), got ${activeBackends.length}.`);
    }

    console.log('[relay] Running Suite A — Olympic Polyglot Relay...');
    const olympic = await runOlympicPolyglotRelay({
      db,
      jwt,
      stubs,
      backends: activeBackends,
      clients: activeClients,
    });

    console.log('[relay] Running Suite B — Cross-Matrix Compatibility Sweep...');
    const matrix = await runCrossMatrixSweep({
      db,
      jwt,
      stubs,
      backends: activeBackends,
      clients: activeClients,
    });

    const markdown = buildMatrixReportMarkdown({
      timestampIso: new Date().toISOString(),
      dbName: db.dbName,
      pgPort: db.pgPort,
      tcpPort: db.tcpPort,
      jwksUrl: jwt.jwksUrl,
      stubsUrl: stubs.baseUrl,
      backendInventory,
      activeBackends,
      clientInventory,
      olympic,
      matrix,
    });
    const reportPath = join(paths.relayRoot, 'MATRIX-REPORT.md');
    writeFileSync(reportPath, markdown, 'utf8');
    console.log(`[relay] Report written to ${reportPath}`);

    return {
      olympic,
      matrix,
      reportPath,
      activeBackendIds: activeBackends.map((b) => b.id),
      activeClientIds: activeClients.map((c) => c.descriptor.id),
    };
  } finally {
    console.log('[relay] Tearing down clients, backends, and shared infrastructure...');
    for (const c of activeClients) {
      await c.close();
    }
    for (const b of activeBackends) {
      await b.stop();
    }
    await stubs.close();
    await jwt.close();
    await db.close();
  }
}

if (import.meta.main) {
  const result = await executeFullRelayRun();
  console.log(
    `[relay] Suite A: ${result.olympic.passed ? 'PASS' : 'FAIL'} | Suite B: ${result.matrix.cells.filter((c) => c.passed).length}/${result.matrix.cells.length} PASS`,
  );
  if (!result.olympic.passed || !result.matrix.passed) {
    process.exitCode = 1;
  }
}
