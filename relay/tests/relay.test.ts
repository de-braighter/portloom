import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { executeFullRelayRun } from '../src/cli.ts';

test('Olympic Polyglot Relay & Cross-Matrix Sweep (M x N) pass over shared H2 PgServer/TCP DB', { timeout: 300000 }, async () => {
  const result = await executeFullRelayRun();

  const expectedBackends = ['java', 'go', 'rust', 'python', 'node'];
  for (const backendId of expectedBackends) {
    assert.ok(result.activeBackendIds.includes(backendId), `Expected backend '${backendId}' to be active (got [${result.activeBackendIds.join(', ')}])`);
  }

  const expectedClients = [
    'angular',
    'react',
    'vue',
    ...(process.platform === 'win32' ? ['win32-uiclient'] : []),
    'tui',
    'mcp-client',
    'http-direct',
  ];
  for (const clientId of expectedClients) {
    assert.ok(result.activeClientIds.includes(clientId), `Expected client '${clientId}' to be active (got [${result.activeClientIds.join(', ')}])`);
  }

  for (const stage of result.olympic.stages) {
    assert.equal(
      stage.passed,
      true,
      `Olympic Relay stage ${stage.stage} (${stage.title}) failed: ${stage.detail ?? ''} | ${stage.assertions.join(', ')}`,
    );
  }
  assert.equal(result.olympic.passed, true, 'Suite A (Olympic Polyglot Relay) must pass');

  // Strict regression check: EVERY matrix cell must pass with zero exemptions.
  for (const cell of result.matrix.cells) {
    assert.equal(
      cell.passed,
      true,
      `Matrix cell (${cell.clientId} x ${cell.backendId}) failed: ${cell.error ?? ''}`,
    );
  }
  assert.equal(result.matrix.passed, true, 'Suite B (Cross-Matrix Compatibility Sweep) must pass');

  assert.ok(existsSync(result.reportPath), 'MATRIX-REPORT.md must exist');
  const reportText = readFileSync(result.reportPath, 'utf8');
  assert.ok(reportText.includes('Suite A — Olympic Polyglot Relay'));
  assert.ok(reportText.includes('Suite B — Cross-Matrix Compatibility Sweep'));
});
