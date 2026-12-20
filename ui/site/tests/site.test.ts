// @vitest-environment node
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  loadAndValidateManifest,
  parseOpenApiYaml,
  parseUiManifestYaml,
} from '@portloom/client-core';
import { CdpBrowserSession } from '@portloom/ui-e2e';
import { SITE_MESSAGES } from '../src/app/site-i18n.js';
import { PLAYGROUND_PRESETS } from '../src/app/site-blocks/playground-presets.js';
import {
  extractPortloomTopology,
  synthesizeE2eMatrix,
} from '../src/app/site-blocks/topology-analyzer.js';

const SITE_DIR = resolve(__dirname, '..');
const REPO_ROOT = resolve(SITE_DIR, '../..');
const SCHEMAS_DIR = resolve(REPO_ROOT, 'schemas/v1');
const DIST_DIR = resolve(SITE_DIR, 'dist');

const siteUiYaml = readFileSync(resolve(SITE_DIR, 'contracts/site.ui.portloom.yaml'), 'utf8');
const siteOpenApiYaml = readFileSync(resolve(SITE_DIR, 'contracts/site.openapi.yaml'), 'utf8');

const SCHEMA_FILES = [
  'x-portloom.schema.json',
  'ui-portloom.schema.json',
  'e2e-portloom.schema.json',
  'ui-e2e-portloom.schema.json',
  'resource-profile.schema.json',
] as const;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function createAjv() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addFormat('uri', /^https?:\/\/.+/);
  ajv.addFormat(
    'duration',
    /^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/,
  );
  return ajv;
}

function startStaticSpaServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const indexHtml = readFileSync(join(distDir, 'index.html'));
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const safeRel = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const candidate = join(distDir, safeRel);
    if (
      candidate.startsWith(distDir) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    ) {
      const ext = extname(candidate).toLowerCase();
      res.setHeader('Content-Type', MIME_BY_EXT[ext] ?? 'application/octet-stream');
      res.writeHead(200);
      res.end(readFileSync(candidate));
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.writeHead(200);
    res.end(indexHtml);
  });

  return new Promise((resolveReady) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveReady({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function auditSitePage(
  browser: CdpBrowserSession,
  declaredI18nKeys: string[],
): Promise<string[]> {
  const keysJson = JSON.stringify(declaredI18nKeys);
  const violations = await browser.evaluate<string[]>(`(() => {
    const issues = [];
    const main = document.querySelector('main[data-pl-page]');
    if (!main) {
      issues.push('Missing <main data-pl-page="..."> landmark.');
    }

    // Duplicate IDs (WCAG 4.1.1)
    const seenIds = new Set();
    for (const el of document.querySelectorAll('[id]')) {
      if (el.id) {
        if (seenIds.has(el.id)) issues.push('Duplicate DOM id="' + el.id + '"');
        seenIds.add(el.id);
      }
    }

    const isVisible = (el) => {
      if (!el || el.closest('[hidden]') || el.closest('dialog:not([open])') || el.classList.contains('visually-hidden')) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const accessibleName = (el) => {
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const txt = labelledBy
          .split(/\\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() || '')
          .join(' ')
          .trim();
        if (txt) return txt;
      }
      if (el.id) {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.textContent?.trim()) return lbl.textContent.trim();
      }
      const parentLbl = el.closest('label');
      if (parentLbl && parentLbl.textContent?.trim()) return parentLbl.textContent.trim();
      return (el.textContent || el.getAttribute('title') || '').trim();
    };

    for (const ctrl of document.querySelectorAll('input, select, textarea, button')) {
      if (!isVisible(ctrl)) continue;
      if (ctrl.tagName === 'INPUT' && ctrl.getAttribute('type') === 'hidden') continue;
      if (!accessibleName(ctrl)) {
        issues.push('Control missing accessible name: <' + ctrl.tagName.toLowerCase() + '>');
      }
    }

    // Color contrast check on visible buttons, nav links, and chips
    const parseRgba = (str) => {
      const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([0-9.]+))?\\)/.exec(str || '');
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
    };
    const effectiveBg = (el) => {
      let cur = el;
      while (cur && cur !== document.documentElement) {
        const c = parseRgba(window.getComputedStyle(cur).backgroundColor);
        if (c && c[3] >= 0.85) return c;
        cur = cur.parentElement;
      }
      return [8, 11, 18, 1];
    };
    const luminance = (rgb) => {
      const chan = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * chan(rgb[0]) + 0.7152 * chan(rgb[1]) + 0.0722 * chan(rgb[2]);
    };
    for (const el of document.querySelectorAll('button, a, label, th, [role="status"], [data-pl-tone], [data-pl-nav], .pl-jq-chip')) {
      if (!isVisible(el) || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue;
      const txt = (el.textContent || '').trim();
      if (!txt) continue;
      const cs = window.getComputedStyle(el);
      const fg = parseRgba(cs.color);
      const bg = effectiveBg(el);
      if (fg && bg && fg[3] >= 0.85) {
        const fontSize = parseFloat(cs.fontSize) || 16;
        const fontWeight = parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 400);
        const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
        const minRatio = isLargeText ? 3.0 : 4.5;
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        if (ratio < minRatio) {
          issues.push('Low contrast (' + ratio.toFixed(2) + ':1 < ' + minRatio.toFixed(1) + ':1) on "' + txt.slice(0, 32) + '"');
        }
      }
    }

    // Check unresolved Mustache templates ONLY outside code/pre/textarea (docs show YAML examples)
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.closest('pre, code, textarea, script, style')) continue;
      const txt = node.nodeValue || '';
      if (/\\{\\{[^}]+\\}\\}/.test(txt)) {
        issues.push('Unresolved Mustache template outside code block: "' + txt.trim().slice(0, 40) + '"');
      }
    }

    const bodyText = document.body?.innerText || '';
    const i18nKeys = ${keysJson};
    for (const k of i18nKeys) {
      if (bodyText.includes(k)) {
        issues.push('Untranslated raw I18nKey leaked: "' + k + '"');
      }
    }

    if (document.documentElement.scrollWidth > window.innerWidth + 4) {
      issues.push(
        'Horizontal overflow: scrollWidth=' +
          document.documentElement.scrollWidth +
          ' > innerWidth=' +
          window.innerWidth,
      );
    }

    return issues;
  })()`);

  const allIssues = [...violations];
  for (const err of browser.pageErrors) {
    allIssues.push(`Uncaught page error: ${err}`);
  }
  for (const err of browser.consoleErrors) {
    allIssues.push(`Console error: ${err}`);
  }
  return allIssues;
}

describe('@portloom/site contracts, artifacts, playground logic & headless Chromium audit', () => {
  it('validates site.ui.portloom.yaml and site.openapi.yaml with 0 diagnostics and Draft 2020-12 JSON Schema conformance', () => {
    const result = loadAndValidateManifest(siteUiYaml, siteOpenApiYaml);
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(Object.keys(result.compiled?.pages ?? {})).toEqual([
      'home',
      'playground',
      'manifesto',
      'docsQuickstart',
      'docsPrimitives',
      'docsStacks',
      'docsReference',
      'contact',
    ]);

    const ajv = createAjv();
    const uiSchema = JSON.parse(readFileSync(resolve(SCHEMAS_DIR, 'ui-portloom.schema.json'), 'utf8'));
    const xSchema = JSON.parse(readFileSync(resolve(SCHEMAS_DIR, 'x-portloom.schema.json'), 'utf8'));

    const validateUi = ajv.compile(uiSchema);
    const validateX = ajv.compile(xSchema);

    const parsedUi = parseUiManifestYaml(siteUiYaml);
    const parsedOpenApi = parseOpenApiYaml(siteOpenApiYaml) as unknown as { 'x-portloom': unknown };

    expect(validateUi(parsedUi), JSON.stringify(validateUi.errors)).toBe(true);
    expect(validateX(parsedOpenApi['x-portloom']), JSON.stringify(validateX.errors)).toBe(true);
  });

  it('validates all 3 live playground presets, derives topology & E2E matrix, and catches YAML errors with exact path & code', () => {
    for (const preset of PLAYGROUND_PRESETS) {
      const res = loadAndValidateManifest(preset.uiYaml, preset.openApiYaml);
      expect(res.valid, `Preset ${preset.id} invalid: ${JSON.stringify(res.diagnostics)}`).toBe(true);
      expect(res.diagnostics).toEqual([]);

      const topology = extractPortloomTopology(res.openApi);
      expect(topology.slices.length).toBeGreaterThanOrEqual(1);

      const matrix = synthesizeE2eMatrix(res.compiled!, res.openApi);
      expect(matrix.some((c) => c.layer === 'Layer-0')).toBe(true);
      expect(matrix.some((c) => c.layer === 'A11y-1.4.3')).toBe(true);
      expect(matrix.some((c) => c.layer === 'Responsive')).toBe(true);
    }

    // Broken operationId must report exact code & path
    const broken = PLAYGROUND_PRESETS[0]!.uiYaml.replace('loginWithPassword', 'doesNotExistOp');
    const badRes = loadAndValidateManifest(broken, PLAYGROUND_PRESETS[0]!.openApiYaml);
    expect(badRes.valid).toBe(false);
    expect(badRes.diagnostics.some((d) => d.code === 'UNKNOWN_OPERATION_ID' && d.path.includes('operationId'))).toBe(true);

    // Orders preset derives triggers & outbox channels
    const ordersPreset = PLAYGROUND_PRESETS.find((p) => p.id === 'orders-fsm')!;
    const ordersLoaded = loadAndValidateManifest(ordersPreset.uiYaml, ordersPreset.openApiYaml);
    const ordersTopo = extractPortloomTopology(ordersLoaded.openApi);
    expect(ordersTopo.channels.some((c) => c.name === 'orderEvents' && c.guaranteed === 'outbox')).toBe(true);
    expect(ordersTopo.triggers.some((t) => t.kind === 'message')).toBe(true);
    expect(ordersTopo.triggers.some((t) => t.kind === 'timer')).toBe(true);
  });

  it('ships canonical dist/schemas/v1/*.schema.json, dist/llms.txt, and dist/llms-full.txt', () => {
    expect(existsSync(DIST_DIR)).toBe(true);

    for (const file of SCHEMA_FILES) {
      const schemaPath = resolve(DIST_DIR, 'schemas/v1', file);
      expect(existsSync(schemaPath), `Missing ${schemaPath}`).toBe(true);
      const parsed = JSON.parse(readFileSync(schemaPath, 'utf8')) as { $id?: string; $schema?: string };
      expect(parsed.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(parsed.$id).toBe(`https://portloom.de-braighter.cloud/schemas/v1/${file}`);
      const canonicalSrc = readFileSync(resolve(SCHEMAS_DIR, file));
      expect(Buffer.compare(canonicalSrc, readFileSync(schemaPath))).toBe(0);
    }

    const llmsTxt = readFileSync(resolve(DIST_DIR, 'llms.txt'), 'utf8');
    expect(llmsTxt).toContain('de-braighter');
    expect(llmsTxt).toContain('https://portloom.de-braighter.cloud/llms-full.txt');
    for (const file of SCHEMA_FILES) {
      expect(llmsTxt).toContain(file);
    }

    const llmsFull = readFileSync(resolve(DIST_DIR, 'llms-full.txt'), 'utf8');
    expect(llmsFull.length).toBeGreaterThan(15000);
    expect(llmsFull).toContain('Projection');
    expect(llmsFull).toContain('AdapterBinding');
    expect(llmsFull).toContain('FieldHint');
    expect(llmsFull).toContain('x-portloom.schema.json');
    expect(llmsFull).toContain('ui-e2e-portloom.schema.json');
  });

  it(
    'passes real headless Chromium semantic A11y & WCAG 1.4.3 (4.5:1) contrast, responsive, and interactive Live YAML Playground checks across all 6 routes',
    async () => {
      const { server, baseUrl } = await startStaticSpaServer(DIST_DIR);
      const browser = await CdpBrowserSession.launch(true);
      const declaredKeys = Object.keys(SITE_MESSAGES);
      const routes = ['/', '/playground', '/manifesto', '/docs/quickstart', '/docs/primitives', '/docs/stacks', '/docs/reference', '/contact'];
      const viewports = [
        { name: 'desktop', width: 1280, height: 800 },
        { name: 'mobile', width: 390, height: 844 },
      ];

      try {
        for (const vp of viewports) {
          await browser.createFreshPage();
          await browser.setViewport(vp.width, vp.height);
          for (const route of routes) {
            await browser.goto(`${baseUrl}${route}`);
            const issues = await auditSitePage(browser, declaredKeys);
            expect(issues, `[${vp.name}] ${route} violations:\n${issues.join('\n')}`).toEqual([]);
          }
        }

        // Interactive Live YAML Playground test on Desktop: navigate from / CTA to dedicated /playground route
        await browser.createFreshPage();
        await browser.setViewport(1280, 800);
        await browser.goto(`${baseUrl}/`);

        // Feedback form belongs exclusively on /contact (not on /docs/quickstart)
        await browser.goto(`${baseUrl}/docs/quickstart`);
        expect(
          await browser.evaluate<boolean>(`Boolean(document.querySelector('#field-topic'))`),
        ).toBe(false);
        await browser.goto(`${baseUrl}/contact`);
        expect(
          await browser.evaluate<boolean>(`Boolean(document.querySelector('#field-email') && document.querySelector('#field-topic') && document.querySelector('#field-message'))`),
        ).toBe(true);
        await browser.goto(`${baseUrl}/`);

        // Showroom / must not have its own menu entry in primary nav (navigable via Brand)
        const homeMenuEntryExists = await browser.evaluate<boolean>(
          `Boolean(document.querySelector('header nav[aria-label="Primary navigation"] button[data-pl-nav="/"]'))`,
        );
        expect(homeMenuEntryExists).toBe(false);

        // Showroom / must not inline the playground anymore
        const playgroundOnHome = await browser.evaluate<boolean>(
          `Boolean(document.querySelector('[data-pl-custom="live-yaml-playground"]'))`,
        );
        expect(playgroundOnHome).toBe(false);

        // Click TRY THE PLAYGROUND CTA on / to navigate to /playground
        await browser.evaluate(`(() => {
          document.querySelector('[data-pl-custom="site-hero"] button[data-pl-nav="/playground"]')?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 250));
        const playgroundPath = await browser.evaluate<string>(`window.location.pathname`);
        expect(playgroundPath).toBe('/playground');

        // Verify clicking the Brand button navigates back to / and then return to /playground
        await browser.evaluate(`(() => {
          document.querySelector('header button.pl-site-brand[data-pl-nav="/"]')?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 200));
        expect(await browser.evaluate<string>(`window.location.pathname`)).toBe('/');
        await browser.goto(`${baseUrl}/playground`);

        const initialBadge = await browser.evaluate<string>(
          `document.querySelector('[data-pl-validation-badge]')?.textContent?.trim() || ''`,
        );
        expect(initialBadge).toContain('Contract Valid');

        const initialBlocked = await browser.evaluate<string>(
          `document.querySelector('[data-pl-playground-canvas] button[data-pl-operation="promoteChangeSet"]')?.getAttribute('data-pl-blocked-reason') || ''`,
        );
        expect(initialBlocked).toContain('Promote waits for a green gate');

        // Edit openapi.yaml live to change blockedReason and verify Live Preview updates!
        await browser.evaluate(`(() => {
          const tabs = [...document.querySelectorAll('[data-pl-custom="live-yaml-playground"] [role="tab"]')];
          tabs.find((t) => t.textContent?.includes('openapi.yaml'))?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 80));

        await browser.evaluate(`(() => {
          const ta = document.getElementById('pg-openapi-yaml-editor');
          ta.value = ta.value.replace('Promote waits for a green gate', 'Custom live gate reason');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await new Promise((r) => setTimeout(r, 350));

        const updatedBlocked = await browser.evaluate<string>(
          `document.querySelector('[data-pl-playground-canvas] button[data-pl-operation="promoteChangeSet"]')?.getAttribute('data-pl-blocked-reason') || ''`,
        );
        expect(updatedBlocked).toBe('Custom live gate reason');

        // Switch to State Machine & Topology tab
        await browser.evaluate(`(() => {
          const tabs = [...document.querySelectorAll('[data-pl-custom="live-yaml-playground"] [role="tab"]')];
          tabs.find((t) => t.textContent?.includes('State Machine'))?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 80));
        const topoPresent = await browser.evaluate<boolean>(
          `Boolean(document.querySelector('[data-pl-topology-view="true"]'))`,
        );
        expect(topoPresent).toBe(true);

        // Switch to Synthesized E2E Matrix tab
        await browser.evaluate(`(() => {
          const tabs = [...document.querySelectorAll('[data-pl-custom="live-yaml-playground"] [role="tab"]')];
          tabs.find((t) => t.textContent?.includes('Synthesized E2E'))?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 80));
        const e2eRows = await browser.evaluate<number>(
          `document.querySelectorAll('[data-pl-e2e-matrix="true"] tbody tr').length`,
        );
        expect(e2eRows).toBeGreaterThanOrEqual(4);

        // Switch back to Preview and break ui.portloom.yaml -> must show exact diagnostic!
        await browser.evaluate(`(() => {
          const tabs = [...document.querySelectorAll('[data-pl-custom="live-yaml-playground"] [role="tab"]')];
          tabs.find((t) => t.textContent?.includes('Live App Preview'))?.click();
          tabs.find((t) => t.textContent?.includes('ui.portloom.yaml'))?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 80));
        await browser.evaluate(`(() => {
          const ta = document.getElementById('pg-ui-yaml-editor');
          ta.value = ta.value.replace('getChangeSet', 'brokenOpId');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await new Promise((r) => setTimeout(r, 350));

        const diagText = await browser.evaluate<string>(
          `document.querySelector('[data-pl-diagnostics="true"]')?.textContent || ''`,
        );
        expect(diagText).toContain('UNKNOWN_OPERATION_ID');

        // Switch preset to Login + 2FA -> resets cleanly to valid contract
        await browser.evaluate(`(() => {
          document.querySelector('button[data-pl-preset="login-mfa"]')?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 250));
        const loginBadge = await browser.evaluate<string>(
          `document.querySelector('[data-pl-validation-badge]')?.textContent?.trim() || ''`,
        );
        expect(loginBadge).toContain('Contract Valid');
        const loginInputPresent = await browser.evaluate<boolean>(
          `Boolean(document.querySelector('[data-pl-playground-canvas] #field-email'))`,
        );
        expect(loginInputPresent).toBe(true);

        // Verify default / uses Technical Cyanotype Blueprint skin (data-pl-skin="blueprint" + SVG paper grain)
        const defaultSkinAttr = await browser.evaluate<string>(
          `document.documentElement.getAttribute('data-pl-skin') || ''`,
        );
        expect(defaultSkinAttr).toBe('blueprint');
        const defaultGrainProp = await browser.evaluate<string>(
          `document.documentElement.style.getPropertyValue('--pl-paper-grain') || ''`,
        );
        expect(defaultGrainProp).toContain('data:image/svg+xml');

        // Verify ?skin=midnight (preserved Liquid-Glass Midnight Studio skin)
        await browser.createFreshPage();
        await browser.setViewport(1280, 800);
        await browser.goto(`${baseUrl}/?skin=midnight`);
        const midnightSkinAttr = await browser.evaluate<string>(
          `document.documentElement.getAttribute('data-pl-skin') || ''`,
        );
        expect(midnightSkinAttr).toBe('midnight');
        const midnightHomeIssues = await auditSitePage(browser, declaredKeys);
        expect(midnightHomeIssues, `[midnight] / violations:\n${midnightHomeIssues.join('\n')}`).toEqual([]);

        // Verify navigation preserves ?skin=midnight without any header switcher button
        await browser.evaluate(`(() => {
          document.querySelector('header button[data-pl-nav="/docs/stacks"]')?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 250));
        const afterNavSearch = await browser.evaluate<string>(`window.location.search`);
        expect(afterNavSearch).toContain('skin=midnight');
        const midnightDocsIssues = await auditSitePage(browser, declaredKeys);
        expect(midnightDocsIssues, `[midnight] /docs/stacks violations:\n${midnightDocsIssues.join('\n')}`).toEqual([]);
      } finally {
        await browser.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
    60000,
  );
});
