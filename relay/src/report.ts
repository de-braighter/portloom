import type {
  BackendDescriptor,
  ClientDescriptor,
  CrossMatrixReport,
  OlympicRelayReport,
  RunningBackend,
} from './types.ts';

export function buildMatrixReportMarkdown(params: {
  timestampIso: string;
  dbName: string;
  pgPort: number;
  tcpPort: number;
  jwksUrl: string;
  stubsUrl: string;
  backendInventory: BackendDescriptor[];
  activeBackends: RunningBackend[];
  clientInventory: ClientDescriptor[];
  olympic: OlympicRelayReport;
  matrix: CrossMatrixReport;
}): string {
  const lines: string[] = [];
  const overallPass = params.olympic.passed && params.matrix.passed;

  lines.push('# Portloom Polyglot Relay & Cross-Matrix Report (`M × N`)');
  lines.push('');
  lines.push(`- **Overall Verdict:** ${overallPass ? '**PASS**' : '**FAIL**'}`);
  lines.push(`- **Timestamp (UTC):** \`${params.timestampIso}\``);
  lines.push(`- **Host Runtime:** Node \`${process.version}\` · Platform \`${process.platform}-${process.arch}\``);
  lines.push(`- **Shared Database:** H2 \`${params.dbName}\` (PostgreSQL Wire Port \`${params.pgPort}\`, TCP JDBC Port \`${params.tcpPort}\`, \`MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE\`)`);
  lines.push(`- **Security:** RS256 OIDC/JWKS Issuer (\`${params.jwksUrl}\`)`);
  lines.push(`- **Upstreams:** Stub Server (\`${params.stubsUrl}\`) — \`GET /customers/{id}\`, \`POST /v2/credit-checks\` (\`Idempotency-Key\`)`);
  lines.push(`- **Contracts:** Unmodified \`orders.openapi.yaml\` & \`orders.ui.portloom.yaml\``);
  lines.push('');

  lines.push('## 1. Backend Adapter Registry (Auto-Discovery)');
  lines.push('');
  lines.push('> **Note on Startup Measurements:** `Startup (ms)` records single-run local process readiness time from `spawn()` until `PORTLOOM_HTTP_URL` / `PORTLOOM_CONTROL_URL` emission and `/openapi.json` health readiness on the host machine.');
  lines.push('');
  lines.push('| Backend ID | Language / Stack | Status | Startup (ms) | Endpoint / Reason |');
  lines.push('| :--- | :--- | :--- | ---: | :--- |');
  for (const b of params.backendInventory) {
    const running = params.activeBackends.find((ab) => ab.id === b.id);
    const startup = running ? running.startupMs.toFixed(1) : '—';
    const detail = running ? `\`${running.httpUrl}\` (Control: \`${running.controlUrl}\`)` : (b.reason ?? '—');
    lines.push(`| \`${b.id}\` | ${b.language} | **${b.status}** | ${startup} | ${escapeCell(detail)} |`);
  }
  lines.push('');

  lines.push('## 2. Client Driver Registry (Auto-Discovery)');
  lines.push('');
  lines.push('| Client ID | Kind | Status | Description / Reason |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const c of params.clientInventory) {
    const detail = c.status === 'ACTIVE' ? c.label : (c.reason ?? c.label);
    lines.push(`| \`${c.id}\` | \`${c.kind}\` | **${c.status}** | ${escapeCell(detail)} |`);
  }
  lines.push('');

  lines.push('## 3. Suite A — Olympic Polyglot Relay');
  lines.push('');
  lines.push(`- **Relay Order ID:** \`${params.olympic.orderId}\``);
  lines.push(`- **Auto-Approve Order ID:** \`${params.olympic.autoApproveOrderId || '—'}\``);
  lines.push(`- **Total Duration:** \`${params.olympic.totalDurationMs.toFixed(1)} ms\``);
  lines.push(`- **Status:** ${params.olympic.passed ? '**PASS**' : '**FAIL**'}`);
  lines.push('');
  lines.push('| Stage | Client | Backend | Operation | HTTP | Order Status | ETag | Latency (ms) | Verdict | Evidence / UI Proof |');
  lines.push('| ---: | :--- | :--- | :--- | ---: | :--- | :--- | ---: | :--- | :--- |');
  for (const s of params.olympic.stages) {
    const proof = [...s.assertions, s.detail ?? ''].filter(Boolean).join('; ');
    lines.push(
      `| ${s.stage} | \`${s.clientId}\` | \`${s.backendId}\` | \`${s.operation}\` | ${s.statusCode} | \`${s.orderStatus}\` | \`${s.etag ?? '—'}\` | ${s.latencyMs.toFixed(1)} | **${s.passed ? 'PASS' : 'FAIL'}** | ${escapeCell(proof)} |`,
    );
  }
  lines.push('');

  lines.push('### Cross-Backend Final Parity Sweep');
  lines.push('');
  lines.push('| Backend | HTTP | Status | Amount | Lines | ETag | `_allowedFlows` | Latency (ms) | Parity |');
  lines.push('| :--- | ---: | :--- | :--- | ---: | :--- | :--- | ---: | :--- |');
  for (const p of params.olympic.parity) {
    lines.push(
      `| \`${p.backendId}\` | ${p.httpStatus} | \`${p.orderStatus}\` | \`${p.amount} ${p.currency}\` | ${p.lineCount} | \`${p.etag ?? '—'}\` | \`${JSON.stringify(p.allowedFlows)}\` | ${p.latencyMs.toFixed(1)} | **${p.matchesCanonical ? 'IDENTICAL' : 'DIFF'}**${p.diff ? ` (${escapeCell(p.diff)})` : ''} |`,
    );
  }
  lines.push('');

  lines.push('### Upstream Calls & Outbox Events (Suite A)');
  lines.push('');
  lines.push(`- **Outbox Events:** ${params.olympic.outboxEventTypes.map((e) => `\`${e}\``).join(', ') || 'none'}`);
  lines.push(`- **Upstream Calls (${params.olympic.upstreamCalls.length}):**`);
  for (const call of params.olympic.upstreamCalls) {
    lines.push(`  - \`${call.opRef}\`: \`${call.method} ${call.path}\`${call.idempotencyKey ? ` · \`Idempotency-Key: ${call.idempotencyKey}\`` : ''}`);
  }
  lines.push('');

  lines.push('## 4. Suite B — Cross-Matrix Compatibility Sweep (`M × N`)');
  lines.push('');
  lines.push(`- **Total Duration:** \`${params.matrix.totalDurationMs.toFixed(1)} ms\``);
  lines.push(`- **Combinations:** ${params.matrix.cells.length} (${params.matrix.cells.filter((c) => c.passed).length} PASS, ${params.matrix.cells.filter((c) => !c.passed).length} FAIL)`);
  lines.push('');

  const backendIds = params.activeBackends.map((b) => b.id);
  const clientIds = [...new Set(params.matrix.cells.map((c) => c.clientId))];
  lines.push(`| Client \\ Backend | ${backendIds.map((id) => `\`${id}\``).join(' | ')} |`);
  lines.push(`| :--- | ${backendIds.map(() => ':---:').join(' | ')} |`);
  for (const cid of clientIds) {
    const row = backendIds.map((bid) => {
      const cell = params.matrix.cells.find((c) => c.clientId === cid && c.backendId === bid);
      if (!cell) return '—';
      return cell.passed
        ? `**PASS** (${cell.totalLatencyMs.toFixed(0)} ms)`
        : `**FAIL** (${escapeCell((cell.error ?? '').slice(0, 80))})`;
    });
    lines.push(`| \`${cid}\` | ${row.join(' | ')} |`);
  }
  lines.push('');

  lines.push('### Detailed Results per Combination');
  lines.push('');
  lines.push('| Client | Backend | Verdict | Create (ms) | Read (ms) | Submit (ms) | Stale 409 | Approve (ms) | Total (ms) | Verified Transitions |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
  for (const cell of params.matrix.cells) {
    lines.push(
      `| \`${cell.clientId}\` | \`${cell.backendId}\` | **${cell.passed ? 'PASS' : 'FAIL'}** | ${cell.createLatencyMs.toFixed(1)} | ${cell.readLatencyMs.toFixed(1)} | ${cell.submitLatencyMs.toFixed(1)} | ${cell.staleConflictStatus || '—'} | ${cell.approveLatencyMs.toFixed(1)} | ${cell.totalLatencyMs.toFixed(1)} | ${escapeCell(cell.transitionsChecked.join(' → ') + (cell.error ? ` · ERR: ${cell.error}` : ''))} |`,
    );
  }
  lines.push('');

  const failedCells = params.matrix.cells.filter((c) => !c.passed);
  if (failedCells.length > 0) {
    lines.push('## 5. Surfaced Cross-Language Findings (Unfiltered)');
    lines.push('');
    for (const cell of failedCells) {
      lines.push(`- **\`${cell.clientId}\` × \`${cell.backendId}\`:** ${escapeCell(cell.error ?? 'Unknown failure')}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function escapeCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
