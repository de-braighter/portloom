import type {
  AriaMicroStep,
  AriaTarget,
  JourneyDefinition,
  LoadedUiE2eContext,
  UiActorDefinition,
  UiE2eCase,
  UiE2eRunOptions,
  UiExpectation,
  ViewportSpec,
} from './types.js';
import { CdpBrowserSession } from './cdp-browser.js';
import { OpenApiContractSimulator } from './contract-simulator.js';

const DEFAULT_VIEWPORTS: Record<string, ViewportSpec> = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
};

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function buildInitScript(params: {
  apiBaseUrl: string;
  locale: string;
  actorName: string | undefined;
  actor: UiActorDefinition | undefined;
}): string {
  const sessionPayload =
    params.actorName && params.actorName !== 'anonymous' && params.actor
      ? JSON.stringify({
          authenticated: true,
          token: `e2e-token-${params.actorName}`,
          actor: {
            userId: params.actor.userId ?? '00000000-0000-4000-8000-000000000001',
            tenantId: params.actor.tenantId ?? '88888888-8888-4888-8888-888888888801',
            displayName: params.actor.displayName ?? params.actorName,
            roles: params.actor.roles ?? [],
            scopes: params.actor.scopes ?? [],
          },
          scopes: params.actor.scopes ?? [],
        })
      : null;

  return `(() => {
    try {
      localStorage.setItem('portloom.transport', 'http');
      localStorage.setItem('portloom.apiBaseUrl', ${JSON.stringify(params.apiBaseUrl)});
      localStorage.setItem('portloom.locale', ${JSON.stringify(params.locale)});
      if (!window.__portloomSessionInitialized) {
        window.__portloomSessionInitialized = true;
        ${
          sessionPayload
            ? `sessionStorage.setItem('portloom.session.v1', ${JSON.stringify(sessionPayload)});`
            : `sessionStorage.removeItem('portloom.session.v1');`
        }
      }
    } catch {}
  })();`;
}

/**
 * Framework-neutral UI & Full-Stack Browser E2E engine driving real headless Chromium
 * strictly through W3C ARIA roles and the `data-pl-*` Semantic DOM Contract.
 */
export class PortloomUiE2eEngine {
  private readonly ctx: LoadedUiE2eContext;
  private readonly options: UiE2eRunOptions;

  constructor(ctx: LoadedUiE2eContext, options: UiE2eRunOptions) {
    this.ctx = ctx;
    this.options = {
      ...options,
      uiBaseUrl: stripTrailingSlash(options.uiBaseUrl),
      apiBaseUrl: options.apiBaseUrl ? stripTrailingSlash(options.apiBaseUrl) : undefined,
      controlUrl: options.controlUrl ? stripTrailingSlash(options.controlUrl) : undefined,
    };
  }

  async runSuite(): Promise<Array<{ category: string; name: string; durationMs: number }>> {
    const simulator = this.options.apiBaseUrl ? undefined : new OpenApiContractSimulator(this.ctx);
    const effectiveApiUrl = this.options.apiBaseUrl ?? (await simulator!.start());
    const browser = await CdpBrowserSession.launch(this.options.headless ?? true);

    try {
      const cases = this.synthesizeCases(browser, simulator, effectiveApiUrl);
      const results: Array<{ category: string; name: string; durationMs: number }> = [];
      for (const c of cases) {
        const started = Date.now();
        await c.run();
        results.push({ category: c.category, name: c.name, durationMs: Date.now() - started });
      }
      return results;
    } finally {
      await browser.close();
      await simulator?.stop();
    }
  }

  private synthesizeCases(
    browser: CdpBrowserSession,
    simulator: OpenApiContractSimulator | undefined,
    apiBaseUrl: string,
  ): UiE2eCase[] {
    const cases: UiE2eCase[] = [];
    const manifest = this.ctx.manifest;
    const ui = this.ctx.compiledUi;
    const locales = manifest.locales ?? ['en'];
    const viewports = manifest.viewports ?? DEFAULT_VIEWPORTS;
    const defaultLocale = locales[0] ?? 'en';
    const defaultViewport = Object.values(viewports)[0] ?? { width: 1280, height: 800 };

    const defaultActorName =
      manifest.witnesses?.defaultActor ?? Object.keys(manifest.actors ?? {})[0];
    const defaultActor = defaultActorName ? manifest.actors?.[defaultActorName] : undefined;
    const restrictedActorName = manifest.witnesses?.restrictedActor;
    const restrictedActor = restrictedActorName ? manifest.actors?.[restrictedActorName] : undefined;

    // 1. UI-Layer-0: Access Control & Anonymous-Only / Authenticated Redirects
    cases.push({
      category: 'UI-Layer-0',
      name: 'Enforces route access guards (authenticated -> unauthenticatedRoute with returnUrl, anonymous-only -> defaultRoute, public open)',
      run: async () => {
        simulator?.reset();
        const authPage = Object.values(ui.pages).find(
          (p) => (p.access ?? 'authenticated') === 'authenticated' && !p.route.includes(':'),
        );
        if (authPage) {
          await this.preparePage(browser, apiBaseUrl, defaultLocale, defaultViewport, 'anonymous', undefined);
          await browser.goto(`${this.options.uiBaseUrl}${authPage.route}`);
          await this.assertExpectation(browser, { route: ui.unauthenticatedRoute });
          await this.assertCleanAudit(browser);
        }

        const anonOnlyPage = Object.values(ui.pages).find((p) => p.access === 'anonymous-only');
        if (anonOnlyPage && defaultActorName && defaultActor) {
          await this.preparePage(browser, apiBaseUrl, defaultLocale, defaultViewport, defaultActorName, defaultActor);
          await browser.goto(`${this.options.uiBaseUrl}${anonOnlyPage.route}`);
          await this.assertExpectation(browser, { route: ui.defaultRoute });
          await this.assertCleanAudit(browser);
        }

        const publicPage = Object.values(ui.pages).find(
          (p) => p.access === 'public' && !p.route.includes(':'),
        );
        if (publicPage) {
          await this.preparePage(browser, apiBaseUrl, defaultLocale, defaultViewport, 'anonymous', undefined);
          await browser.goto(`${this.options.uiBaseUrl}${publicPage.route}`);
          await this.assertExpectation(browser, { route: publicPage.route });
          await this.assertCleanAudit(browser);
        }
      },
    });

    // 2. UI-Layer-0: Scope Gating on Navigation & Restricted Routes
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
        cases.push({
          category: 'UI-Layer-0',
          name: `Hides unauthorized navigation items (${restrictedNavRoutes.join(', ')}) and blocks direct route access for '${restrictedActorName}'`,
          run: async () => {
            simulator?.reset();
            await this.preparePage(
              browser,
              apiBaseUrl,
              defaultLocale,
              defaultViewport,
              restrictedActorName,
              restrictedActor,
            );
            await browser.goto(`${this.options.uiBaseUrl}${ui.defaultRoute}`);
            await this.assertExpectation(browser, {
              route: ui.defaultRoute,
              hiddenNav: restrictedNavRoutes,
            });
            await this.assertCleanAudit(browser);

            // Direct navigation to restricted route must redirect back to defaultRoute
            await browser.goto(`${this.options.uiBaseUrl}${restrictedNavRoutes[0]}`);
            await this.assertExpectation(browser, { route: ui.defaultRoute });
          },
        });
      }
    }

    // 3. UI-Witness: ConditionRule Variants (visibleWhen)
    if (simulator) {
      for (const [opId, opWit] of Object.entries(manifest.witnesses?.operations ?? {})) {
        if (!opWit.variants) continue;
        const pageEntry = Object.entries(ui.pages).find(([, p]) =>
          Object.values(p.load ?? {}).some((s) => s.operationId === opId),
        );
        if (!pageEntry) continue;
        const [pageKey, page] = pageEntry;
        for (const variantName of Object.keys(opWit.variants)) {
          cases.push({
            category: 'UI-Witness',
            name: `Page '${pageKey}' renders ConditionRule variant '${opId}#${variantName}' cleanly without template leaks`,
            run: async () => {
              simulator.reset({ [opId]: variantName });
              const actorName = page.access === 'anonymous-only' || page.access === 'public' ? 'anonymous' : defaultActorName;
              const actor = actorName === defaultActorName ? defaultActor : undefined;
              await this.preparePage(browser, apiBaseUrl, defaultLocale, defaultViewport, actorName, actor);
              await browser.goto(`${this.options.uiBaseUrl}${page.route}`);
              await this.assertExpectation(browser, { pageKey });
              await this.assertCleanAudit(browser);
            },
          });
        }
      }
    }

    // 4. UI-Witness: Semantic Quality Matrix (locales × viewports: WCAG-AA, i18n/template leak, responsive overflow)
    for (const locale of locales) {
      for (const [vpName, vp] of Object.entries(viewports)) {
        cases.push({
          category: 'UI-Quality-Matrix',
          name: `Locale '${locale}' × Viewport '${vpName}' (${vp.width}x${vp.height}) passes WCAG-AA, contrast, 0 i18n/template leaks, and 0 responsive overflow`,
          run: async () => {
            simulator?.reset();
            // Audit unauthenticated / public pages
            for (const [pageKey, page] of Object.entries(ui.pages)) {
              if (page.route.includes(':')) continue;
              if (page.access === 'anonymous-only' || page.access === 'public') {
                await this.preparePage(browser, apiBaseUrl, locale, vp, 'anonymous', undefined);
                await browser.goto(`${this.options.uiBaseUrl}${page.route}`);
                await this.assertExpectation(browser, { pageKey });
                await this.assertCleanAudit(browser);
              }
            }
            // Audit authenticated workspace pages
            if (defaultActorName && defaultActor) {
              await this.preparePage(browser, apiBaseUrl, locale, vp, defaultActorName, defaultActor);
              for (const [pageKey, page] of Object.entries(ui.pages)) {
                if ((page.access ?? 'authenticated') !== 'authenticated') continue;
                const concreteRoute = this.materializePageRoute(page);
                if (!concreteRoute) continue;
                await browser.goto(`${this.options.uiBaseUrl}${concreteRoute}`);
                await this.assertExpectation(browser, { pageKey });
                await this.assertCleanAudit(browser);
              }
            }
          },
        });
      }
    }

    // 5. UI-Witness: Workspace Lookups, Master-Detail Related fixedFilter Isolation & Flow-Bar
    if (defaultActorName && defaultActor) {
      cases.push({
        category: 'UI-Witness',
        name: 'Resolves lookup labelTemplates, isolates master-detail related tables via fixedFilter, and renders exact _allowedFlows in flow-bar',
        run: async () => {
          simulator?.reset();
          await this.preparePage(
            browser,
            apiBaseUrl,
            defaultLocale,
            defaultViewport,
            defaultActorName,
            defaultActor,
          );

          // Check every workspace list & detail
          for (const [, ws] of Object.entries(this.ctx.rawUiManifest.workspaces ?? {})) {
            await browser.goto(`${this.options.uiBaseUrl}${ws.basePath}`);
            await this.assertCleanAudit(browser);

            const sampleRecord = this.findSampleFixtureForSchema(ws.schema);
            if (sampleRecord && typeof sampleRecord.id === 'string') {
              await browser.goto(`${this.options.uiBaseUrl}${ws.basePath}/${sampleRecord.id}`);
              await this.assertCleanAudit(browser);

              if (Array.isArray(sampleRecord._allowedFlows)) {
                await this.assertExpectation(browser, {
                  allowedFlows: sampleRecord._allowedFlows as string[],
                });
              }

              // If workspace has 'related' tables with fixedFilter, prove non-matching records from other parents are excluded
              if (ws.related && ws.related.length > 0) {
                for (const rel of ws.related) {
                  const allRelatedItems = this.findSearchItemsForOperation(rel.searchOperationId);
                  for (const item of allRelatedItems) {
                    const belongsToParent = Object.entries(rel.fixedFilter).every(([filterKey, pathExpr]) => {
                      if (pathExpr === '$self.id') {
                        return String(item[filterKey]) === String(sampleRecord.id);
                      }
                      return true;
                    });
                    if (!belongsToParent && item.amount !== undefined) {
                      const bodyText = await browser.evaluate<string>(`document.body.innerText`);
                      if (bodyText.includes(String(item.amount))) {
                        throw new Error(
                          `Master-detail related table leaked foreign record amount '${String(item.amount)}' onto ${ws.basePath}/${sampleRecord.id}`,
                        );
                      }
                    }
                  }
                }
              }
            }
          }
        },
      });
    }

    // 6. UI-Witness: Form Client-Boundary Validation (aria-invalid) & Action Toast Reactions
    cases.push({
      category: 'UI-Witness',
      name: 'Validates form boundaries (aria-invalid="true" without invalid dispatch) and triggers declared toastKey reactions',
      run: async () => {
        simulator?.reset();
        // Find an inline form page (e.g. /help submitSupportQuestion or /login loginWithPassword)
        for (const [, page] of Object.entries(ui.pages)) {
          if (page.route.includes(':')) continue;
          const inlineAct = page.blocks.find(
            (b) => b.kind === 'act' && b.operationId && (!b.variant || b.variant === 'inline'),
          );
          if (!inlineAct?.operationId) continue;
          const opWit = manifest.witnesses?.operations?.[inlineAct.operationId];
          if (!opWit) continue;

          const actorName =
            page.access === 'anonymous-only' || page.access === 'public'
              ? 'anonymous'
              : defaultActorName;
          const actor = actorName === defaultActorName ? defaultActor : undefined;

          await this.preparePage(browser, apiBaseUrl, defaultLocale, defaultViewport, actorName, actor);
          await browser.goto(`${this.options.uiBaseUrl}${page.route}`);

          // Submit empty form -> must mark required field(s) aria-invalid="true".
          // A runtime may mount the form after the page shell, so wait for the button and for the marks.
          const operation = `[data-pl-operation="${inlineAct.operationId}"]`;
          const submitted = await this.pollUntil(() =>
            browser.evaluate<boolean>(`(() => {
              const submitBtn = document.querySelector('${operation}')?.querySelector('button[type="submit"]');
              submitBtn?.click();
              return Boolean(submitBtn);
            })()`),
          );
          if (!submitted) {
            throw new Error(`Form for '${inlineAct.operationId}' did not render a submit button.`);
          }
          const marked = await this.pollUntil(() =>
            browser.evaluate<boolean>(`document.querySelector('${operation} [aria-invalid="true"]') !== null`),
          );
          if (!marked) {
            throw new Error(
              `Submitting empty form for '${inlineAct.operationId}' did not mark any control aria-invalid="true".`,
            );
          }

          // Now fill valid witness input and verify onSuccess reaction (toastKey / route / pageState)
          const exchange = opWit.cases
            ? Object.values(opWit.cases)[0]
            : opWit;
          if (exchange?.input && typeof exchange.input === 'object') {
            await this.fillAndSubmitOperation(browser, inlineAct.operationId, exchange.input as Record<string, unknown>);
            if (exchange.expect) {
              await this.assertExpectation(browser, exchange.expect);
            } else if (inlineAct.onSuccess?.toastKey) {
              await this.assertExpectation(browser, {
                toastKey: inlineAct.onSuccess.toastKey,
                toastTone: inlineAct.onSuccess.toastTone ?? 'success',
              });
            }
          }
        }
      },
    });

    // 7. UI-Witness: Custom Hooks via ARIA Micro-Steps
    for (const [hookId, hookWit] of Object.entries(manifest.witnesses?.hooks ?? {})) {
      cases.push({
        category: 'UI-Witness-Hook',
        name: `Executes declarative ARIA micro-steps for custom hook '${hookId}'`,
        run: async () => {
          simulator?.reset();
          await this.preparePage(
            browser,
            apiBaseUrl,
            defaultLocale,
            defaultViewport,
            defaultActorName,
            defaultActor,
          );
          const hostPage = Object.values(ui.pages).find((p) =>
            p.blocks.some((b) => b.customHook === hookId || Object.values(b.fields ?? {}).some((f) => f.customHook === hookId)),
          );
          const targetRoute =
            (hostPage ? this.materializePageRoute(hostPage) : undefined) ?? ui.defaultRoute;
          await browser.goto(`${this.options.uiBaseUrl}${targetRoute}`);
          await this.runAriaMicroSteps(browser, hookId, hookWit.steps);
        },
      });
    }

    // 8. UI-Journey: Opt-in Multi-Page User Journeys
    for (const [journeyName, journey] of Object.entries(manifest.journeys ?? {})) {
      cases.push({
        category: 'UI-Journey',
        name: journey.description ? `${journeyName} — ${journey.description}` : journeyName,
        run: async () => {
          await this.executeJourney(
            browser,
            simulator,
            apiBaseUrl,
            defaultLocale,
            defaultViewport,
            journey,
          );
        },
      });
    }

    return cases;
  }

  private async executeJourney(
    browser: CdpBrowserSession,
    simulator: OpenApiContractSimulator | undefined,
    apiBaseUrl: string,
    locale: string,
    viewport: ViewportSpec,
    journey: JourneyDefinition,
  ): Promise<void> {
    simulator?.reset(journey.variantOverrides ?? {});
    const startActorName =
      journey.startActor ?? this.ctx.manifest.witnesses?.defaultActor ?? 'anonymous';
    const startActor =
      startActorName !== 'anonymous' ? this.ctx.manifest.actors?.[startActorName] : undefined;

    await this.preparePage(browser, apiBaseUrl, locale, viewport, startActorName, startActor);

    for (const step of journey.steps) {
      if (step.goto) {
        await browser.goto(`${this.options.uiBaseUrl}${step.goto}`);
      } else if (step.act) {
        const opId = step.act.operationId;
        simulator?.hintNextCase(opId, step.act.case);
        const opWit = this.ctx.manifest.witnesses?.operations?.[opId];
        const caseEx = step.act.case ? opWit?.cases?.[step.act.case] : opWit;
        const inputObj = (step.act.input ?? caseEx?.input) as Record<string, unknown> | undefined;

        if (inputObj && typeof inputObj === 'object' && Object.keys(inputObj).length > 0) {
          await this.fillAndSubmitOperation(browser, opId, inputObj);
        } else {
          await this.triggerButtonOrFlowOperation(browser, opId, step.act.confirm);
        }
      } else if (step.filter) {
        for (const [field, value] of Object.entries(step.filter)) {
          await browser.evaluate(`(() => {
            const sel = document.querySelector('select[data-pl-quick-filter="${field}"]');
            if (!sel) throw new Error('Quick filter select not found for field: ${field}');
            sel.value = ${JSON.stringify(String(value ?? ''))};
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await browser.waitForUiQuiescence();
        }
      } else if (step.hook) {
        const steps =
          step.hook.steps ?? this.ctx.manifest.witnesses?.hooks?.[step.hook.id]?.steps ?? [];
        await this.runAriaMicroSteps(browser, step.hook.id, steps);
      } else if (step.advanceClock) {
        if (!this.options.controlUrl) {
          throw new Error(`Journey step 'advanceClock: ${step.advanceClock}' requires --control-url.`);
        }
        const res = await fetch(`${this.options.controlUrl}/__portloom/clock/advance`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ duration: step.advanceClock }),
        });
        if (!res.ok) {
          throw new Error(`Control-Port clock/advance returned HTTP ${res.status}`);
        }
        await browser.waitForUiQuiescence();
      }

      if (step.expect) {
        await this.assertExpectation(browser, step.expect);
      }
      await this.assertCleanAudit(browser);
    }

    if (journey.visualSnapshot) {
      const pngBase64 = await browser.captureScreenshotBase64();
      if (!pngBase64 || pngBase64.length < 100) {
        throw new Error('Failed to capture visualSnapshot PNG from headless Chromium.');
      }
    }
  }

  private async pollUntil(check: () => Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 40));
    }
    return true;
  }

  private async preparePage(
    browser: CdpBrowserSession,
    apiBaseUrl: string,
    locale: string,
    viewport: ViewportSpec,
    actorName: string | undefined,
    actor: UiActorDefinition | undefined,
  ): Promise<void> {
    const initScript = buildInitScript({ apiBaseUrl, locale, actorName, actor });
    await browser.createFreshPage(initScript);
    await browser.setViewport(viewport.width, viewport.height);
  }

  private async fillAndSubmitOperation(
    browser: CdpBrowserSession,
    operationId: string,
    input: Record<string, unknown>,
  ): Promise<void> {
    // If operation is mounted behind an overlay trigger button, open its dialog first
    await browser.evaluate(`(() => {
      const inlineForm = document.querySelector('[data-pl-operation="${operationId}"] form');
      if (!inlineForm) {
        const trigger = document.querySelector('button[data-pl-operation="${operationId}"]');
        trigger?.click();
      }
    })()`);
    await browser.waitForUiQuiescence();

    const payloadJson = JSON.stringify(input);
    await browser.evaluate(`(async () => {
      const data = ${payloadJson};
      const container =
        document.querySelector('dialog[open]') ||
        document.querySelector('[data-pl-operation="${operationId}"]') ||
        document;

      const setControlValue = (ctrl, val) => {
        if (!ctrl) return;
        if (ctrl.tagName === 'INPUT' && ctrl.type === 'checkbox') {
          if (ctrl.checked !== Boolean(val)) ctrl.click();
          return;
        }
        ctrl.focus();
        ctrl.value = String(val ?? '');
        ctrl.dispatchEvent(new Event('input', { bubbles: true }));
        ctrl.dispatchEvent(new Event('change', { bubbles: true }));
        ctrl.blur();
      };

      for (const [field, val] of Object.entries(data)) {
        if (Array.isArray(val)) {
          const fieldWrap = container.querySelector('[data-pl-field="' + field + '"]');
          if (!fieldWrap) continue;
          for (let idx = 0; idx < val.length; idx++) {
            const rowObj = val[idx];
            let firstCell = container.querySelector('[data-pl-field^="' + field + '.' + idx + '."]');
            if (!firstCell) {
              fieldWrap.querySelector('[data-pl-subtable-add="true"]')?.click();
              await new Promise((r) => setTimeout(r, 30));
            }
            if (rowObj && typeof rowObj === 'object') {
              for (const [subKey, subVal] of Object.entries(rowObj)) {
                const subCtrl = container.querySelector('[data-pl-field="' + field + '.' + idx + '.' + subKey + '"]');
                setControlValue(subCtrl, subVal);
              }
            }
          }
          continue;
        }

        const fieldWrap = container.querySelector('[data-pl-field="' + field + '"]');
        if (!fieldWrap) continue;
        const widget = fieldWrap.getAttribute('data-pl-widget');
        if (widget === 'lookup') {
          const inp = fieldWrap.querySelector('input');
          inp?.focus();
          inp?.dispatchEvent(new Event('focus'));
          await new Promise((r) => setTimeout(r, 80));
          const opt = fieldWrap.querySelector('[data-pl-option-value="' + String(val) + '"]');
          if (opt) {
            opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          } else {
            setControlValue(inp, val);
          }
          continue;
        }

        const ctrl = fieldWrap.querySelector('input, textarea, select');
        setControlValue(ctrl, val);
      }

      const submitBtn = container.querySelector('button[type="submit"]');
      if (!submitBtn) {
        throw new Error('Submit button not found for operation ${operationId}');
      }
      submitBtn.click();
    })()`);

    await browser.waitForUiQuiescence();
  }

  private async triggerButtonOrFlowOperation(
    browser: CdpBrowserSession,
    operationId: string,
    confirmAction?: 'accept' | 'dismiss',
  ): Promise<void> {
    await browser.evaluate(`(() => {
      const btn = document.querySelector('button[data-pl-operation="${operationId}"]');
      if (!btn) {
        throw new Error('Operation button not found for operationId="${operationId}"');
      }
      btn.click();
    })()`);
    await browser.waitForUiQuiescence();

    if (confirmAction) {
      await browser.evaluate(`(() => {
        const dlg = document.querySelector('dialog[open][data-pl-dialog="confirm"]');
        if (!dlg) {
          throw new Error('Expected open confirm dialog[data-pl-dialog="confirm"] after clicking ${operationId}');
        }
        const btn = dlg.querySelector('button[data-pl-confirm="${confirmAction}"]');
        if (!btn) {
          throw new Error('Confirm dialog button[data-pl-confirm="${confirmAction}"] not found');
        }
        btn.click();
      })()`);
      await browser.waitForUiQuiescence();
    }
  }

  private async runAriaMicroSteps(
    browser: CdpBrowserSession,
    hookId: string,
    steps: AriaMicroStep[],
  ): Promise<void> {
    for (const step of steps) {
      if ('click' in step) {
        await this.invokeAriaTarget(browser, hookId, step.click.target, 'click');
      } else if ('fill' in step) {
        await this.invokeAriaTarget(browser, hookId, step.fill.target, 'fill', String(step.fill.value));
      } else if ('select' in step) {
        await this.invokeAriaTarget(browser, hookId, step.select.target, 'fill', step.select.option);
      } else if ('expectAria' in step) {
        const exp = step.expectAria;
        const ok = await this.pollUntil(() =>
          this.invokeAriaTarget(browser, hookId, exp.target, 'check', exp.textContains),
        );
        if (!ok) {
          throw new Error(`ARIA expectation failed inside hook '${hookId}' for role='${exp.target.role}'`);
        }
      }
      await browser.waitForUiQuiescence();
    }
  }

  private async invokeAriaTarget(
    browser: CdpBrowserSession,
    hookId: string,
    target: AriaTarget,
    action: 'click' | 'fill' | 'check',
    arg?: string,
  ): Promise<boolean> {
    return browser.evaluate<boolean>(`(() => {
      const scope = document.querySelector('[data-pl-hook="${hookId}"]');
      if (!scope) throw new Error('Custom hook container [data-pl-hook="${hookId}"] not found');
      const roleSelectorMap = {
        button: 'button, [role="button"]',
        link: 'a, [role="link"]',
        textbox: 'input[type="text"], input:not([type]), textarea, [role="textbox"]',
        combobox: 'select, [role="combobox"]',
        checkbox: 'input[type="checkbox"], [role="checkbox"]',
        status: '[role="status"]',
        alert: '[role="alert"]',
        heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
        region: 'section, [role="region"]',
        table: 'table, [role="table"]',
      };
      const sel = roleSelectorMap[${JSON.stringify(target.role)}] || '[role="' + ${JSON.stringify(target.role)} + '"]';
      const candidates = [...scope.querySelectorAll(sel)];
      const match = ${JSON.stringify(target.name ?? '')}
        ? candidates.find((el) => (el.getAttribute('aria-label') || el.textContent || '').includes(${JSON.stringify(target.name ?? '')}))
        : candidates[0];
      if (!match) return false;
      if (${JSON.stringify(action)} === 'click') {
        match.click();
        return true;
      }
      if (${JSON.stringify(action)} === 'fill') {
        match.value = ${JSON.stringify(arg ?? '')};
        match.dispatchEvent(new Event('input', { bubbles: true }));
        match.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      if (${JSON.stringify(action)} === 'check') {
        return !${JSON.stringify(arg ?? '')} || (match.textContent || '').includes(${JSON.stringify(arg ?? '')});
      }
      return true;
    })()`);
  }

  private async assertExpectation(browser: CdpBrowserSession, exp: UiExpectation): Promise<void> {
    const deadline = Date.now() + 3500;
    let lastError = '';

    while (Date.now() < deadline) {
      const checkError = await browser.evaluate<string>(`(() => {
        const exp = ${JSON.stringify(exp)};
        if (exp.route && window.location.pathname !== exp.route) {
          return 'Expected route "' + exp.route + '", actual "' + window.location.pathname + '"';
        }
        const main = document.querySelector('main[data-pl-page]');
        if (exp.pageKey && (!main || main.getAttribute('data-pl-page') !== exp.pageKey)) {
          return 'Expected data-pl-page="' + exp.pageKey + '", actual "' + (main?.getAttribute('data-pl-page') ?? 'null') + '"';
        }
        if (exp.pageState && (!main || main.getAttribute('data-pl-state') !== exp.pageState)) {
          return 'Expected data-pl-state="' + exp.pageState + '", actual "' + (main?.getAttribute('data-pl-state') ?? 'null') + '"';
        }
        if (exp.toastKey) {
          const toast = document.querySelector('[data-pl-toast-key="' + exp.toastKey + '"]');
          if (!toast) {
            return 'Expected toast [data-pl-toast-key="' + exp.toastKey + '"]';
          }
          if (exp.toastTone && toast.getAttribute('data-pl-tone') !== exp.toastTone) {
            return 'Expected toast tone "' + exp.toastTone + '", actual "' + toast.getAttribute('data-pl-tone') + '"';
          }
        }
        if (exp.hiddenNav) {
          for (const navRoute of exp.hiddenNav) {
            if (document.querySelector('nav [data-pl-nav="' + navRoute + '"]')) {
              return 'Expected navigation link "' + navRoute + '" to be hidden';
            }
          }
        }
        if (exp.allowedFlows) {
          const btns = [...document.querySelectorAll('[data-pl-flow-bar="true"] button[data-pl-operation]:not([data-pl-blocked-reason])')];
          const actual = btns.map((b) => b.getAttribute('data-pl-operation'));
          if (JSON.stringify(actual) !== JSON.stringify(exp.allowedFlows)) {
            return 'Expected flow-bar allowedFlows ' + JSON.stringify(exp.allowedFlows) + ', actual ' + JSON.stringify(actual);
          }
        }
        if (exp.badge) {
          const badgeEl = document.querySelector('span[data-pl-field="' + exp.badge.field + '"][data-pl-tone]');
          if (!badgeEl) {
            return 'Expected badge span[data-pl-field="' + exp.badge.field + '"]';
          }
          const txt = (badgeEl.textContent || '').trim();
          if (txt !== exp.badge.value) {
            return 'Expected badge "' + exp.badge.field + '"="' + exp.badge.value + '", actual "' + txt + '"';
          }
          if (exp.badge.tone && badgeEl.getAttribute('data-pl-tone') !== exp.badge.tone) {
            return 'Expected badge tone "' + exp.badge.tone + '", actual "' + badgeEl.getAttribute('data-pl-tone') + '"';
          }
        }
        if (exp.fieldInvalid) {
          for (const f of exp.fieldInvalid) {
            const inv = document.querySelector('[data-pl-field="' + f + '"] [aria-invalid="true"]');
            if (!inv) {
              return 'Expected field "' + f + '" to carry aria-invalid="true"';
            }
          }
        }
        return '';
      })()`);

      if (!checkError) {
        return;
      }
      lastError = checkError;
      await new Promise((r) => setTimeout(r, 50));
    }

    throw new Error(lastError);
  }

  private async assertCleanAudit(browser: CdpBrowserSession): Promise<void> {
    const audit = await browser.auditWcagAndHygiene(this.ctx.declaredI18nKeys);
    if (audit.violations.length > 0) {
      throw new Error(
        `UI Hygiene / WCAG-AA violations on ${audit.route} (page=${String(audit.pageKey)}):\n  - ${audit.violations.join('\n  - ')}`,
      );
    }
  }

  private materializePageRoute(page: { route: string; load?: Record<string, { operationId: string }> }): string | undefined {
    const byWs = this.materializeRoute(page.route);
    if (byWs) {
      return byWs;
    }
    if (!page.route.includes(':')) {
      return page.route;
    }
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

  private materializeRoute(routePattern: string): string | undefined {
    if (!routePattern.includes(':')) {
      return routePattern;
    }
    const basePath = routePattern.split('/:')[0];
    const ws = Object.values(this.ctx.rawUiManifest.workspaces ?? {}).find(
      (w) => w.basePath === basePath,
    );
    if (!ws) return undefined;
    const sample = this.findSampleFixtureForSchema(ws.schema);
    if (sample && typeof sample.id === 'string') {
      return routePattern.replace(':id', encodeURIComponent(sample.id));
    }
    return undefined;
  }

  private findSampleFixtureForSchema(schemaName: string): Record<string, unknown> | undefined {
    const ws = Object.values(this.ctx.rawUiManifest.workspaces ?? {}).find(
      (w) => w.schema === schemaName,
    );
    if (ws) {
      const readWit = this.ctx.manifest.witnesses?.operations?.[ws.readOperationId];
      if (readWit?.response && typeof readWit.response === 'object' && !Array.isArray(readWit.response)) {
        return readWit.response as Record<string, unknown>;
      }
      const items = this.findSearchItemsForOperation(ws.searchOperationId);
      if (items.length > 0) return items[0];
    }
    return undefined;
  }

  private findSearchItemsForOperation(operationId: string): Array<Record<string, unknown>> {
    const wit = this.ctx.manifest.witnesses?.operations?.[operationId];
    const resp = wit?.response as Record<string, unknown> | undefined;
    if (resp && Array.isArray(resp.items)) {
      return resp.items as Array<Record<string, unknown>>;
    }
    return [];
  }
}
