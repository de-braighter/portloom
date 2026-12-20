import { signal } from '@angular/core';
import type { Router } from '@angular/router';
import { chalkRectPath, chalkRingHatchPath } from './site-blocks/chalk-svg.js';

export type SiteSkinId = 'blueprint' | 'midnight';

export const activeSkinSignal = signal<SiteSkinId>('blueprint');

let latchedSkin: SiteSkinId = 'blueprint';

function svgToCssUrl(svg: string): string {
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/**
 * Generates a subtle tileable SVG fractal-noise / paper-fiber grain overlay
 * giving the Prussian-blue cyanotype sheet authentic rag-paper texture.
 */
function buildCyanotypePaperGrainUri(): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240">` +
    `<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.78" numOctaves="3" stitchTiles="stitch"/>` +
    `<feColorMatrix type="matrix" values="0 0 0 0 0.95  0 0 0 0 0.92  0 0 0 0 0.84  0 0 0 0.045 0"/></filter>` +
    `<rect width="240" height="240" filter="url(#n)"/>` +
    `</svg>`;
  return svgToCssUrl(svg);
}

/**
 * 9-slice hand-drawn hatched chalk double-border (`220x72`, slice `12`)
 * for primary Blueprint buttons (`TRY THE PLAYGROUND`, active presets, submit CTAs).
 */
function buildChalkHatchedBorderUri(): string {
  const outer = chalkRectPath(2.8, 2.8, 214.4, 66.4, 1103, 1.15, 2.2);
  const inner = chalkRectPath(8.2, 8.2, 203.6, 55.6, 1171, 0.95, 1.7);
  const hatch = chalkRingHatchPath(220, 72, 2.8, 5.4, 5.2, 1237);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="72" viewBox="0 0 220 72" fill="none">` +
    `<g stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="${outer}" stroke="rgba(238,245,252,0.18)" stroke-width="3.8"/>` +
    `<path d="${hatch}" stroke="rgba(238,245,252,0.48)" stroke-width="1.2" stroke-dasharray="5 1.4 8 1.7 3 1.4"/>` +
    `<path d="${outer}" stroke="rgba(242,247,252,0.58)" stroke-width="1.55"/>` +
    `<path d="${outer}" stroke="rgba(252,254,255,0.92)" stroke-width="1.3" stroke-dasharray="6 1.7 10 2.0 3 1.5 8 1.4"/>` +
    `<path d="${inner}" stroke="rgba(240,246,252,0.54)" stroke-width="1.35"/>` +
    `<path d="${inner}" stroke="rgba(250,253,255,0.86)" stroke-width="1.15" stroke-dasharray="7 1.9 4 1.5 9 1.7"/>` +
    `</g></svg>`;
  return svgToCssUrl(svg);
}

/**
 * 9-slice hand-drawn single chalk border (`220x72`, slice `10`)
 * for secondary buttons (`READ THE DOCS`, `GITHUB ↗`, cards, chips).
 */
function buildChalkSingleBorderUri(): string {
  const rect = chalkRectPath(3.0, 3.0, 214.0, 66.0, 1307, 1.15, 2.2);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="72" viewBox="0 0 220 72" fill="none">` +
    `<g stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="${rect}" stroke="rgba(238,245,252,0.15)" stroke-width="3.6"/>` +
    `<path d="${rect}" stroke="rgba(240,246,252,0.52)" stroke-width="1.45"/>` +
    `<path d="${rect}" stroke="rgba(250,253,255,0.86)" stroke-width="1.25" stroke-dasharray="6 1.8 10 2.0 4 1.5 8 1.5"/>` +
    `</g></svg>`;
  return svgToCssUrl(svg);
}

/**
 * Seamless tileable horizontal hand-drawn chalk line (`360x10`)
 * for header/footer rules, metric band borders, and underlined action links.
 */
function buildChalkHorizontalLineUri(): string {
  const p1 = 'M 0 5 C 60 3.7, 120 6.2, 180 4.6 C 240 3.6, 300 6.1, 360 5';
  const p2 = 'M 0 5.3 C 70 6.1, 135 3.9, 195 5.4 C 255 6.0, 310 4.1, 360 5.3';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="10" viewBox="0 0 360 10" preserveAspectRatio="none" fill="none">` +
    `<g stroke-linecap="round">` +
    `<path d="${p1}" stroke="rgba(238,245,252,0.16)" stroke-width="4.0"/>` +
    `<path d="${p1}" stroke="rgba(240,246,252,0.50)" stroke-width="1.5"/>` +
    `<path d="${p2}" stroke="rgba(250,253,255,0.86)" stroke-width="1.25" stroke-dasharray="7 1.8 11 2.1 4 1.6 9 1.5"/>` +
    `</g></svg>`;
  return svgToCssUrl(svg);
}

/**
 * Seamless tileable vertical hand-drawn chalk line (`10x180`)
 * for metric band cell dividers and header brand pipe.
 */
function buildChalkVerticalLineUri(): string {
  const p1 = 'M 5 0 C 3.8 45, 6.2 90, 4.5 135 C 3.9 158, 5.8 170, 5 180';
  const p2 = 'M 5.3 0 C 6.1 50, 4.0 95, 5.5 140 C 5.9 162, 4.3 172, 5.3 180';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="180" viewBox="0 0 10 180" preserveAspectRatio="none" fill="none">` +
    `<g stroke-linecap="round">` +
    `<path d="${p1}" stroke="rgba(238,245,252,0.16)" stroke-width="4.0"/>` +
    `<path d="${p1}" stroke="rgba(240,246,252,0.48)" stroke-width="1.45"/>` +
    `<path d="${p2}" stroke="rgba(250,253,255,0.84)" stroke-width="1.25" stroke-dasharray="6 1.8 10 2.0 4 1.6 8 1.5"/>` +
    `</g></svg>`;
  return svgToCssUrl(svg);
}

interface BlueprintChalkAssets {
  grain: string;
  borderHatched: string;
  borderSingle: string;
  lineH: string;
  lineV: string;
}

let cachedAssets: BlueprintChalkAssets | undefined;

const CHALK_CSS_VARS = [
  '--pl-paper-grain',
  '--pl-chalk-border-hatched',
  '--pl-chalk-border-single',
  '--pl-chalk-line-h',
  '--pl-chalk-line-v',
] as const;

export function resolveSkinFromSearch(search: string): SiteSkinId {
  const raw = new URLSearchParams(search).get('skin')?.trim().toLowerCase();
  if (raw === 'midnight' || raw === 'glass' || raw === 'dark') {
    latchedSkin = 'midnight';
    return 'midnight';
  }
  if (raw === 'blueprint' || raw === 'blaupause' || raw === 'default') {
    latchedSkin = 'blueprint';
    return 'blueprint';
  }
  return latchedSkin;
}

export function applySkinFromLocation(): SiteSkinId {
  const search = typeof globalThis.location !== 'undefined' ? globalThis.location.search : '';
  const skin = resolveSkinFromSearch(search);
  activeSkinSignal.set(skin);

  const root = globalThis.document?.documentElement;
  if (!root) {
    return skin;
  }

  if (skin === 'blueprint') {
    if (!cachedAssets) {
      cachedAssets = {
        grain: buildCyanotypePaperGrainUri(),
        borderHatched: buildChalkHatchedBorderUri(),
        borderSingle: buildChalkSingleBorderUri(),
        lineH: buildChalkHorizontalLineUri(),
        lineV: buildChalkVerticalLineUri(),
      };
    }
    root.setAttribute('data-pl-skin', 'blueprint');
    root.style.setProperty('--pl-paper-grain', cachedAssets.grain);
    root.style.setProperty('--pl-chalk-border-hatched', cachedAssets.borderHatched);
    root.style.setProperty('--pl-chalk-border-single', cachedAssets.borderSingle);
    root.style.setProperty('--pl-chalk-line-h', cachedAssets.lineH);
    root.style.setProperty('--pl-chalk-line-v', cachedAssets.lineV);
  } else {
    root.setAttribute('data-pl-skin', 'midnight');
    for (const prop of CHALK_CSS_VARS) {
      root.style.removeProperty(prop);
    }
    if (
      typeof globalThis.location !== 'undefined' &&
      typeof globalThis.history?.replaceState === 'function' &&
      !new URLSearchParams(globalThis.location.search).has('skin')
    ) {
      const url = new URL(globalThis.location.href);
      url.searchParams.set('skin', 'midnight');
      globalThis.history.replaceState(
        globalThis.history.state,
        '',
        `${url.pathname}${url.search}${url.hash}`,
      );
    }
  }
  return skin;
}

export function navigatePreservingSkin(router: Router, route: string): Promise<boolean> {
  if (latchedSkin === 'midnight' && !route.includes('?')) {
    return router.navigateByUrl(`${route}?skin=midnight`);
  }
  return router.navigateByUrl(route);
}
