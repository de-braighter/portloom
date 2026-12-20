import type { ActResult, PageSnapshot } from './agent-session.js';
import { OpenApiContractSimulator } from './contract-simulator.js';
import {
  verifyUiWitnessCoverage,
  type AriaMicroStep,
  type LoadedUiE2eContext,
  type UiActorDefinition,
  type UiExpectation,
} from './e2e-loader.js';
import { DYNAMIC_OP_TOOL_PREFIX } from './mcp-server.js';
import { McpStdioClient } from './mcp-stdio-client.js';

export interface McpE2eCaseResult {
  category: string;
  name: string;
  durationMs: number;
}

export interface McpUiE2eRunnerOptions {
  serverEntryPath: string;
  apiBaseUrl?: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function collectVisibleStrings(snapshot: PageSnapshot): string[] {
  const strings: string[] = [snapshot.pageTitle];
  for (const nav of snapshot.navigation) strings.push(nav.label);
  for (const toast of snapshot.toasts) strings.push(toast.message);
  for (const blk of snapshot.blocks) {
    if (blk.title) strings.push(blk.title);
    if (blk.subtitle) strings.push(blk.subtitle);
    if (blk.text) strings.push(blk.text);
    if (blk.submitLabel) strings.push(blk.submitLabel);
    if (blk.confirmMessage) strings.push(blk.confirmMessage);
    for (const l of blk.links ?? []) strings.push(l.label);
    for (const f of blk.fields ?? []) {
      strings.push(f.label);
      if (f.placeholder) strings.push(f.placeholder);
      if (f.help) strings.push(f.help);
    }
    for (const sec of blk.detail?.sections ?? []) {
      if (sec.title) strings.push(sec.title);
      for (const f of sec.fields) strings.push(f.label);
    }
    for (const act of blk.actions ?? []) {
      strings.push(act.label);
      if (act.confirmMessage) strings.push(act.confirmMessage);
    }
  }
  for (const f of snapshot.allowedFlows) {
    strings.push(f.label);
    if (f.confirmMessage) strings.push(f.confirmMessage);
  }
  return strings;
}

function auditSnapshotHygiene(snapshot: PageSnapshot, declaredI18nKeys: Set<string>): void {
  const strings = collectVisibleStrings(snapshot);
  const violations: string[] = [];

  for (const s of strings) {
    if (/\{\{[^}]+\}\}/.test(s)) {
      violations.push(`Template leak detected in '${s}'`);
    }
    if (declaredI18nKeys.has(s.trim())) {
      violations.push(`Raw i18n key leak detected: '${s}'`);
    }
  }

  assert(
    violations.length === 0,
    `Hygiene violations on ${snapshot.route} (page=${snapshot.pageKey}, locale=${snapshot.locale}):\n  - ${violations.join('\n  - ')}`,
  );
}

function assertExpectation(snapshot: PageSnapshot, exp: UiExpectation): void {
  if (exp.route !== undefined) {
    assert(snapshot.route === exp.route, `Expected route '${exp.route}', got '${snapshot.route}'.`);
  }
  if (exp.pageKey !== undefined) {
    assert(
      snapshot.pageKey === exp.pageKey,
      `Expected pageKey '${exp.pageKey}', got '${snapshot.pageKey}'.`,
    );
  }
  if (exp.pageState !== undefined) {
    assert(
      snapshot.pageState === exp.pageState,
      `Expected pageState '${exp.pageState}', got '${String(snapshot.pageState)}'.`,
    );
  }
  if (exp.toastKey !== undefined) {
    const toast = snapshot.toasts.find((t) => t.key === exp.toastKey);
    assert(toast, `Expected toast '${exp.toastKey}', got ${JSON.stringify(snapshot.toasts)}.`);
    if (exp.toastTone !== undefined) {
      assert(
        toast.tone === exp.toastTone,
        `Expected toast tone '${exp.toastTone}', got '${toast.tone}'.`,
      );
    }
  }
  if (exp.hiddenNav !== undefined) {
    for (const hiddenRoute of exp.hiddenNav) {
      assert(
        snapshot.hiddenNavigation.includes(hiddenRoute),
        `Expected '${hiddenRoute}' in hiddenNavigation, got ${JSON.stringify(snapshot.hiddenNavigation)}.`,
      );
      assert(
        !snapshot.navigation.some((n) => n.to === hiddenRoute),
        `Expected '${hiddenRoute}' NOT in visible navigation.`,
      );
    }
  }
  if (exp.allowedFlows !== undefined) {
    assert(
      JSON.stringify(snapshot.flowBar.allowedFlows) === JSON.stringify(exp.allowedFlows),
      `Expected flowBar.allowedFlows ${JSON.stringify(exp.allowedFlows)}, got ${JSON.stringify(snapshot.flowBar.allowedFlows)}.`,
    );
  }
  if (exp.badge !== undefined) {
    const found = snapshot.badges.find((b) => b.field === exp.badge!.field);
    assert(found, `Expected badge '${exp.badge.field}', got ${JSON.stringify(snapshot.badges)}.`);
    assert(
      found.value === exp.badge.value,
      `Expected badge '${exp.badge.field}'='${exp.badge.value}', got '${found.value}'.`,
    );
    if (exp.badge.tone !== undefined) {
      assert(
        found.tone === exp.badge.tone,
        `Expected badge tone '${exp.badge.tone}', got '${String(found.tone)}'.`,
      );
    }
  }
}

function assertHookAriaSteps(snapshot: PageSnapshot, hookId: string, steps: AriaMicroStep[]): void {
  const block = snapshot.blocks.find((b) => b.kind === 'custom' && b.customHook === hookId);
  assert(block, `Custom block hook '${hookId}' not found on page '${snapshot.pageKey}'.`);
  const nodes = block.ariaNodes ?? [];
  for (const step of steps) {
    if ('expectAria' in step) {
      const target = step.expectAria.target;
      const match = nodes.find(
        (n) => n.role === target.role && (!target.name || n.name.includes(target.name)),
      );
      if (step.expectAria.visible === false) {
        assert(!match, `Expected ARIA node role='${target.role}' name='${target.name ?? ''}' NOT visible in '${hookId}'.`);
      } else {
        assert(
          match,
          `Missing ARIA node role='${target.role}' name='${target.name ?? ''}' in hook '${hookId}'. Available: ${JSON.stringify(nodes)}`,
        );
      }
      if (step.expectAria.textContains && match) {
        const hay = `${match.name} ${match.text ?? ''}`;
        assert(
          hay.includes(step.expectAria.textContains),
          `ARIA node in '${hookId}' did not contain '${step.expectAria.textContains}'.`,
        );
      }
    }
  }
}

function buildActorSessionJson(actorName: string | undefined, actor: UiActorDefinition | undefined): string | undefined {
  if (!actorName || actorName === 'anonymous' || !actor) {
    return undefined;
  }
  return JSON.stringify({
    authenticated: true,
    token: `mcp-e2e-token-${actorName}`,
    actor: {
      userId: actor.userId ?? '00000000-0000-4000-8000-000000000001',
      tenantId: actor.tenantId ?? '88888888-8888-4888-8888-888888888801',
      displayName: actor.displayName ?? actorName,
      roles: actor.roles ?? [],
      scopes: actor.scopes ?? [],
    },
    scopes: actor.scopes ?? [],
  });
}

/**
 * Runs every check declared in an unchanged `ui-e2e.portloom.yaml` exclusively over
 * stdio JSON-RPC 2.0 MCP calls against a real spawned `portloom-mcp-server` process
 * talking HTTP to `OpenApiContractSimulator` (or a live backend).
 */
export class PortloomMcpUiE2eRunner {
  private readonly ctx: LoadedUiE2eContext;
  private readonly options: McpUiE2eRunnerOptions;

  constructor(ctx: LoadedUiE2eContext, options: McpUiE2eRunnerOptions) {
    this.ctx = ctx;
    this.options = options;
  }

  private async spawnMcp(params: {
    apiUrl: string;
    locale?: string;
    actorName?: string;
    actor?: UiActorDefinition;
  }): Promise<McpStdioClient> {
    const args = [
      this.options.serverEntryPath,
      '--ui',
      this.ctx.uiContractPath,
      '--openapi',
      this.ctx.openApiPath,
      '--api',
      params.apiUrl,
      '--locale',
      params.locale ?? 'en',
    ];
    const sessionJson = buildActorSessionJson(params.actorName, params.actor);
    if (sessionJson) {
      args.push('--session-json', sessionJson);
    }
    return McpStdioClient.spawnServer(args);
  }

  private materializePageRoute(page: {
    route: string;
    load?: Record<string, { operationId: string }>;
  }): string | undefined {
    if (!page.route.includes(':')) return page.route;
    for (const slot of Object.values(page.load ?? {})) {
      const wit = this.ctx.manifest.witnesses?.operations?.[slot.operationId];
      const resp = wit?.response as Record<string, unknown> | undefined;
      if (resp && typeof resp === 'object' && !Array.isArray(resp) && resp.id !== undefined) {
        return page.route.replace(/:([a-zA-Z0-9_]+)/g, (_m, pName: string) =>
          encodeURIComponent(String(resp[pName] ?? resp.id)),
        );
      }
    }
    return undefined;
  }

  async runSuite(): Promise<McpE2eCaseResult[]> {
    const simulator = this.options.apiBaseUrl ? undefined : new OpenApiContractSimulator(this.ctx);
    const apiUrl = this.options.apiBaseUrl ?? (await simulator!.start());
    const results: McpE2eCaseResult[] = [];

    const runCase = async (category: string, name: string, fn: () => Promise<void>) => {
      const started = Date.now();
      await fn();
      results.push({ category, name, durationMs: Date.now() - started });
    };

    const manifest = this.ctx.manifest;
    const ui = this.ctx.compiledUi;
    const locales = manifest.locales ?? ['en'];
    const defaultLocale = locales[0] ?? 'en';
    const defaultActorName = manifest.witnesses?.defaultActor ?? Object.keys(manifest.actors ?? {})[0];
    const defaultActor = defaultActorName ? manifest.actors?.[defaultActorName] : undefined;
    const restrictedActorName = manifest.witnesses?.restrictedActor;
    const restrictedActor = restrictedActorName ? manifest.actors?.[restrictedActorName] : undefined;

    try {
      // 1. 100% Witness Coverage
      await runCase('MCP-Witness-Coverage', '100% witness coverage with 0 gaps', async () => {
        const gaps = verifyUiWitnessCoverage(this.ctx);
        assert(gaps.length === 0, `Witness coverage gaps:\n  - ${gaps.join('\n  - ')}`);
      });

      // 2. Layer-0 Route Access & Scope Gating
      await runCase(
        'MCP-Layer-0',
        'Enforces route access guards (anonymous -> login w/ returnUrl, manager -> defaultRoute, public open)',
        async () => {
          simulator?.reset();
          const anonClient = await this.spawnMcp({ apiUrl, locale: defaultLocale, actorName: 'anonymous' });
          try {
            const authPage = Object.values(ui.pages).find(
              (p) => (p.access ?? 'authenticated') === 'authenticated' && !p.route.includes(':'),
            );
            if (authPage) {
              const res = await anonClient.callTool<PageSnapshot>('portloom_navigate', {
                route: authPage.route,
              });
              const snap = res.structuredContent!;
              assertExpectation(snap, { route: ui.unauthenticatedRoute });
              assert(snap.returnUrl === authPage.route, `Expected returnUrl='${authPage.route}', got '${String(snap.returnUrl)}'.`);
              auditSnapshotHygiene(snap, this.ctx.declaredI18nKeys);
            }

            const publicPage = Object.values(ui.pages).find(
              (p) => p.access === 'public' && !p.route.includes(':'),
            );
            if (publicPage) {
              const res = await anonClient.callTool<PageSnapshot>('portloom_navigate', {
                route: publicPage.route,
              });
              assertExpectation(res.structuredContent!, { route: publicPage.route });
              auditSnapshotHygiene(res.structuredContent!, this.ctx.declaredI18nKeys);
            }
          } finally {
            await anonClient.close();
          }

          if (defaultActorName && defaultActor) {
            const mgrClient = await this.spawnMcp({
              apiUrl,
              locale: defaultLocale,
              actorName: defaultActorName,
              actor: defaultActor,
            });
            try {
              const anonOnlyPage = Object.values(ui.pages).find((p) => p.access === 'anonymous-only');
              if (anonOnlyPage) {
                const res = await mgrClient.callTool<PageSnapshot>('portloom_navigate', {
                  route: anonOnlyPage.route,
                });
                assertExpectation(res.structuredContent!, { route: ui.defaultRoute });
                auditSnapshotHygiene(res.structuredContent!, this.ctx.declaredI18nKeys);
              }
            } finally {
              await mgrClient.close();
            }
          }
        },
      );

      if (restrictedActorName && restrictedActor) {
        const restrictedNavRoutes = ui.navigation
          .filter(
            (n) =>
              n.to &&
              n.requiredScope &&
              !(restrictedActor.scopes ?? []).includes(n.requiredScope),
          )
          .map((n) => n.to!);

        if (restrictedNavRoutes.length > 0) {
          await runCase(
            'MCP-Layer-0',
            `Hides unauthorized nav (${restrictedNavRoutes.join(', ')}) and blocks direct access for '${restrictedActorName}'`,
            async () => {
              simulator?.reset();
              const clerkClient = await this.spawnMcp({
                apiUrl,
                locale: defaultLocale,
                actorName: restrictedActorName,
                actor: restrictedActor,
              });
              try {
                const defRes = await clerkClient.callTool<PageSnapshot>('portloom_navigate', {
                  route: ui.defaultRoute,
                });
                assertExpectation(defRes.structuredContent!, {
                  route: ui.defaultRoute,
                  hiddenNav: restrictedNavRoutes,
                });
                auditSnapshotHygiene(defRes.structuredContent!, this.ctx.declaredI18nKeys);

                const blockedRes = await clerkClient.callTool<PageSnapshot>('portloom_navigate', {
                  route: restrictedNavRoutes[0]!,
                });
                assertExpectation(blockedRes.structuredContent!, { route: ui.defaultRoute });
                assert(
                  Boolean(blockedRes.structuredContent!.redirectReason?.includes('scope')),
                  'Expected scope redirectReason on restricted route navigation.',
                );
              } finally {
                await clerkClient.close();
              }
            },
          );
        }
      }

      // 3. ConditionRule Variants (maintenanceOn / maintenanceOff)
      if (simulator) {
        for (const [opId, opWit] of Object.entries(manifest.witnesses?.operations ?? {})) {
          if (!opWit.variants) continue;
          const pageEntry = Object.entries(ui.pages).find(([, p]) =>
            Object.values(p.load ?? {}).some((s) => s.operationId === opId),
          );
          if (!pageEntry) continue;
          const [pageKey, page] = pageEntry;
          for (const [variantName, variantEx] of Object.entries(opWit.variants)) {
            await runCase(
              'MCP-ConditionRule',
              `Page '${pageKey}' reflects ConditionRule variant '${opId}#${variantName}' cleanly`,
              async () => {
                simulator.reset({ [opId]: variantName });
                const client = await this.spawnMcp({
                  apiUrl,
                  locale: defaultLocale,
                  actorName: page.access === 'anonymous-only' || page.access === 'public' ? 'anonymous' : defaultActorName,
                  actor: page.access === 'anonymous-only' || page.access === 'public' ? undefined : defaultActor,
                });
                try {
                  const res = await client.callTool<PageSnapshot>('portloom_navigate', {
                    route: page.route,
                  });
                  const snap = res.structuredContent!;
                  assertExpectation(snap, { pageKey });
                  auditSnapshotHygiene(snap, this.ctx.declaredI18nKeys);

                  const respObj = (variantEx.response ?? {}) as Record<string, unknown>;
                  const callout = snap.blocks.find(
                    (b) => b.kind === 'content' && b.variant === 'callout' && b.tone === 'warning',
                  );
                  if (respObj.maintenanceActive === true) {
                    assert(callout, 'Expected warning callout visible when maintenanceActive=true.');
                    assert(
                      callout.text === String(respObj.bannerMessage ?? ''),
                      `Expected bannerMessage '${String(respObj.bannerMessage)}', got '${String(callout.text)}'.`,
                    );
                  } else if (respObj.maintenanceActive === false) {
                    assert(!callout, 'Expected warning callout hidden when maintenanceActive=false.');
                  }
                } finally {
                  await client.close();
                }
              },
            );
          }
        }
      }

      // 4. Multi-locale en/de i18n-leak & template-leak audit + MCP resources/read
      for (const locale of locales) {
        await runCase(
          'MCP-i18n-Matrix',
          `Locale '${locale}' renders all pages and resources without i18n or template leaks`,
          async () => {
            simulator?.reset();
            const anonClient = await this.spawnMcp({ apiUrl, locale, actorName: 'anonymous' });
            try {
              const resources = await anonClient.listResources();
              assert(
                resources.some((r) => r.uri === 'portloom://manifest'),
                'Missing portloom://manifest resource.',
              );
              const i18nRes = await anonClient.readResource(`portloom://i18n/${locale}`);
              assert(i18nRes.mimeType === 'application/json', 'Expected JSON i18n resource.');
              const helpMd = await anonClient.readResource('portloom://content/help-guide.md');
              assert(helpMd.text.includes('Getting Started'), 'Expected help-guide.md content.');

              for (const [pageKey, page] of Object.entries(ui.pages)) {
                if (page.route.includes(':')) continue;
                if (page.access === 'anonymous-only' || page.access === 'public') {
                  const res = await anonClient.callTool<PageSnapshot>('portloom_navigate', {
                    route: page.route,
                    locale,
                  });
                  assertExpectation(res.structuredContent!, { pageKey });
                  auditSnapshotHygiene(res.structuredContent!, this.ctx.declaredI18nKeys);
                }
              }
            } finally {
              await anonClient.close();
            }

            if (defaultActorName && defaultActor) {
              const mgrClient = await this.spawnMcp({
                apiUrl,
                locale,
                actorName: defaultActorName,
                actor: defaultActor,
              });
              try {
                for (const [pageKey, page] of Object.entries(ui.pages)) {
                  if ((page.access ?? 'authenticated') !== 'authenticated') continue;
                  const concrete = this.materializePageRoute(page);
                  if (!concrete) continue;
                  const res = await mgrClient.callTool<PageSnapshot>('portloom_navigate', {
                    route: concrete,
                    locale,
                  });
                  assertExpectation(res.structuredContent!, { pageKey });
                  auditSnapshotHygiene(res.structuredContent!, this.ctx.declaredI18nKeys);
                }
                const currentRes = await mgrClient.readResource('portloom://session/current');
                const parsedSnap = JSON.parse(currentRes.text) as PageSnapshot;
                assert(parsedSnap.locale === locale, `Expected resource snapshot locale='${locale}'.`);
              } finally {
                await mgrClient.close();
              }
            }
          },
        );
      }

      // 5. Custom Hook ARIA Interactions
      for (const [hookId, hookWit] of Object.entries(manifest.witnesses?.hooks ?? {})) {
        await runCase(
          'MCP-Custom-Hook',
          `Verifies semantic ARIA descriptors for custom hook '${hookId}'`,
          async () => {
            simulator?.reset();
            const client = await this.spawnMcp({
              apiUrl,
              locale: defaultLocale,
              actorName: defaultActorName,
              actor: defaultActor,
            });
            try {
              const hostPage = Object.values(ui.pages).find((p) =>
                p.blocks.some((b) => b.customHook === hookId),
              );
              const route = (hostPage ? this.materializePageRoute(hostPage) : undefined) ?? ui.defaultRoute;
              const res = await client.callTool<PageSnapshot>('portloom_navigate', { route });
              assertHookAriaSteps(res.structuredContent!, hookId, hookWit.steps);
            } finally {
              await client.close();
            }
          },
        );
      }

      // 6. Declared Multi-Page Journeys (deepLinkMfaReturnAndCancelConfirm)
      for (const [journeyName, journey] of Object.entries(manifest.journeys ?? {})) {
        await runCase(
          'MCP-Journey',
          journey.description ? `${journeyName} — ${journey.description}` : journeyName,
          async () => {
            simulator?.reset(journey.variantOverrides ?? {});
            const startActorName = journey.startActor ?? defaultActorName ?? 'anonymous';
            const startActor = startActorName !== 'anonymous' ? manifest.actors?.[startActorName] : undefined;
            const client = await this.spawnMcp({
              apiUrl,
              locale: defaultLocale,
              actorName: startActorName,
              actor: startActor,
            });
            try {
              for (const step of journey.steps) {
                let snapshot: PageSnapshot | undefined;
                if (step.goto) {
                  const res = await client.callTool<PageSnapshot>('portloom_navigate', {
                    route: step.goto,
                  });
                  snapshot = res.structuredContent!;
                } else if (step.act) {
                  const opId = step.act.operationId;
                  simulator?.hintNextCase(opId, step.act.case);
                  const opWit = manifest.witnesses?.operations?.[opId];
                  const caseEx = step.act.case ? opWit?.cases?.[step.act.case] : opWit;
                  const inputObj = (step.act.input ?? caseEx?.input) as Record<string, unknown> | undefined;
                  const confirm =
                    step.act.confirm === 'accept'
                      ? true
                      : step.act.confirm === 'dismiss'
                        ? false
                        : undefined;
                  const res = await client.callTool<ActResult>('portloom_act', {
                    operationId: opId,
                    ...(inputObj ? { input: inputObj } : {}),
                    ...(confirm !== undefined ? { confirm } : {}),
                  });
                  const actResult = res.structuredContent!;
                  if (step.act.confirm === 'dismiss') {
                    assert(actResult.confirmationDismissed === true, `Expected confirmationDismissed=true for '${opId}'.`);
                  } else {
                    assert(actResult.ok === true, `Expected ok=true for '${opId}', got ${JSON.stringify(actResult)}`);
                  }
                  snapshot = actResult.snapshot;
                } else if (step.filter) {
                  const res = await client.callTool<PageSnapshot>('portloom_filter', {
                    filters: step.filter,
                  });
                  snapshot = res.structuredContent!;
                } else if (step.hook) {
                  const steps = step.hook.steps ?? manifest.witnesses?.hooks?.[step.hook.id]?.steps ?? [];
                  const cur = await client.readResource('portloom://session/current');
                  snapshot = JSON.parse(cur.text) as PageSnapshot;
                  assertHookAriaSteps(snapshot, step.hook.id, steps);
                }

                if (snapshot) {
                  if (step.expect) {
                    assertExpectation(snapshot, step.expect);
                  }
                  auditSnapshotHygiene(snapshot, this.ctx.declaredI18nKeys);
                }
              }
            } finally {
              await client.close();
            }
          },
        );
      }

      // 7. Autonomous AI-Agent Composer Walkthrough (blockedFlows -> resolveConflict -> judge -> promote -> concept-map@135)
      if (defaultActorName && defaultActor && ui.pages.composer) {
        await runCase(
          'MCP-Agent-Composer',
          'Autonomous walkthrough on Composer · Pages (blockedFlows -> resolveConflict -> judgeChangeSet -> promoteChangeSet -> concept-map@135)',
          async () => {
            simulator?.reset();
            const client = await this.spawnMcp({
              apiUrl,
              locale: defaultLocale,
              actorName: defaultActorName,
              actor: defaultActor,
            });
            try {
              const nav = await client.callTool<PageSnapshot>('portloom_navigate', {
                route: '/composer/panel-chips',
              });
              const s0 = nav.structuredContent!;
              assert(s0.pageKey === 'composer', `Expected pageKey='composer', got '${s0.pageKey}'.`);
              assert(
                Boolean(s0.blockedFlows.promoteChangeSet?.blockedReason),
                'Expected blockedFlows.promoteChangeSet reason on CONFLICT state.',
              );
              assert(
                Boolean(s0.blockedFlows.judgeChangeSet?.blockedReason),
                'Expected blockedFlows.judgeChangeSet reason on CONFLICT state.',
              );
              auditSnapshotHygiene(s0, this.ctx.declaredI18nKeys);

              const tools0 = (await client.listTools()).map((t) => t.name);
              assert(!tools0.includes(`${DYNAMIC_OP_TOOL_PREFIX}promoteChangeSet`), 'promoteChangeSet must not be in tools/list while blocked.');
              assert(!tools0.includes(`${DYNAMIC_OP_TOOL_PREFIX}judgeChangeSet`), 'judgeChangeSet must not be in tools/list while blocked.');
              assert(tools0.includes(`${DYNAMIC_OP_TOOL_PREFIX}resolveChangeSetConflict`), 'resolveChangeSetConflict must be in tools/list.');

              // Attempting blocked promote directly must fail cleanly with FLOW_BLOCKED
              const blockedAttempt = await client.callTool<ActResult>('portloom_act', {
                operationId: 'promoteChangeSet',
              });
              assert(blockedAttempt.isError === true, 'Blocked promoteChangeSet must return isError=true.');
              assert(blockedAttempt.structuredContent?.errorCode === 'FLOW_BLOCKED', 'Expected FLOW_BLOCKED errorCode.');

              // Step 1: resolve conflict via custom block action
              const resolved = await client.callTool<ActResult>('portloom_custom_action', {
                actionKey: 'resolveConflict',
                input: { nodeId: 'app:explore', resolution: 'MERGE_IN_TEST' },
              });
              assert(resolved.structuredContent?.ok === true, 'Expected resolveConflict to succeed.');
              const s1 = resolved.structuredContent!.snapshot;
              assert(
                s1.flowBar.allowedFlows.includes('judgeChangeSet'),
                'Expected judgeChangeSet unlocked after resolveConflict.',
              );
              assert(
                Boolean(s1.blockedFlows.promoteChangeSet),
                'Expected promoteChangeSet still blocked until judged.',
              );
              const tools1 = (await client.listTools()).map((t) => t.name);
              assert(tools1.includes(`${DYNAMIC_OP_TOOL_PREFIX}judgeChangeSet`), 'judgeChangeSet tool must now appear in tools/list.');
              assert(!tools1.includes(`${DYNAMIC_OP_TOOL_PREFIX}promoteChangeSet`), 'promoteChangeSet must still be absent from tools/list.');

              // Step 2: judge using the dynamically exposed MCP tool
              const judged = await client.callTool<ActResult>(`${DYNAMIC_OP_TOOL_PREFIX}judgeChangeSet`, {});
              assert(judged.structuredContent?.ok === true, 'Expected judgeChangeSet to succeed.');
              const s2 = judged.structuredContent!.snapshot;
              assert(
                s2.flowBar.allowedFlows.includes('promoteChangeSet'),
                'Expected promoteChangeSet unlocked after judgeChangeSet.',
              );
              assert(
                Object.keys(s2.blockedFlows).length === 0,
                `Expected 0 blockedFlows after judgeChangeSet, got ${JSON.stringify(s2.blockedFlows)}.`,
              );
              const tools2 = (await client.listTools()).map((t) => t.name);
              assert(tools2.includes(`${DYNAMIC_OP_TOOL_PREFIX}promoteChangeSet`), 'promoteChangeSet tool must now appear in tools/list.');

              // Step 3: promote using the dynamically exposed MCP tool
              const promoted = await client.callTool<ActResult>(`${DYNAMIC_OP_TOOL_PREFIX}promoteChangeSet`, {});
              assert(promoted.structuredContent?.ok === true, 'Expected promoteChangeSet to succeed.');
              const s3 = promoted.structuredContent!.snapshot;
              const activeChange = s3.data.activeChange as Record<string, unknown>;
              assert(activeChange.status === 'PROMOTED', `Expected PROMOTED status, got '${String(activeChange.status)}'.`);
              assert(
                activeChange.productiveTarget === 'concept-map@135',
                `Expected productiveTarget='concept-map@135', got '${String(activeChange.productiveTarget)}'.`,
              );
              assert(s3.flowBar.allowedFlows.length === 0, 'Expected empty allowedFlows after promotion.');
              auditSnapshotHygiene(s3, this.ctx.declaredI18nKeys);

              // Ensure Authorization Bearer header was sent to HTTP simulator
              if (simulator) {
                const calls = simulator.getObservedRequests();
                assert(
                  calls.some((c) => c.operationId === 'promoteChangeSet' && c.authorization?.startsWith('Bearer ')),
                  'Expected Bearer token header on promoteChangeSet HTTP request.',
                );
                assert(
                  calls.some((c) => c.operationId === 'resolveChangeSetConflict' && Boolean(c.ifMatch)),
                  'Expected If-Match ETag header on resolveChangeSetConflict HTTP request.',
                );
              }
            } finally {
              await client.close();
            }
          },
        );
      }

      return results;
    } finally {
      await simulator?.stop();
    }
  }
}
