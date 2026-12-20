import { inject, type InjectionKey } from 'vue';
import type { CompiledUiManifest, PageDefinition, SessionState } from '@portloom/client-core';

export interface ParsedUrl {
  pathname: string;
  search: string;
  queryParams: Record<string, string>;
}

export interface RouteMatch {
  pageKey: string;
  page: PageDefinition;
  params: Record<string, string>;
}

export type RouteGuardResult =
  | { allow: true }
  | { allow: false; redirectTo: string };

export interface PortloomRouterState {
  readonly pathname: string;
  readonly search: string;
  readonly fullPath: string;
  readonly params: Record<string, string>;
  readonly queryParams: Record<string, string>;
  readonly returnUrl?: string;
  readonly pageKey?: string;
  navigate: (to: string, options?: { replace?: boolean }) => void;
}

export function normalizePathname(raw: string): string {
  const withoutHash = raw.split('#')[0] ?? '/';
  if (!withoutHash || withoutHash === '') {
    return '/';
  }
  const withLeading = withoutHash.startsWith('/') ? withoutHash : `/${withoutHash}`;
  if (withLeading.length > 1 && withLeading.endsWith('/')) {
    return withLeading.slice(0, -1);
  }
  return withLeading;
}

export function parseUrl(rawUrl: string): ParsedUrl {
  const [rawPath = '/', rawSearch = ''] = rawUrl.split('?');
  const pathname = normalizePathname(rawPath);
  const search = rawSearch ? `?${rawSearch.split('#')[0] ?? ''}` : '';
  const queryParams: Record<string, string> = {};
  if (search) {
    const sp = new URLSearchParams(search);
    sp.forEach((value, key) => {
      queryParams[key] = value;
    });
  }
  return { pathname, search, queryParams };
}

export function matchRoutePattern(
  pattern: string,
  pathname: string,
): Record<string, string> | undefined {
  const patternParts = normalizePathname(pattern).split('/').filter(Boolean);
  const pathParts = normalizePathname(pathname).split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const pat = patternParts[i]!;
    const seg = pathParts[i]!;
    if (pat.startsWith(':')) {
      const key = pat.slice(1);
      params[key] = decodeURIComponent(seg);
    } else if (pat !== seg) {
      return undefined;
    }
  }
  return params;
}

export function matchPortloomRoute(
  manifest: CompiledUiManifest,
  pathname: string,
): RouteMatch | undefined {
  const normalized = normalizePathname(pathname);
  // Prefer static matches over parameterized routes for deterministic resolution.
  const entries = Object.entries(manifest.pages);
  for (const [pageKey, page] of entries) {
    if (!page.route.includes(':')) {
      const params = matchRoutePattern(page.route, normalized);
      if (params) {
        return { pageKey, page, params };
      }
    }
  }
  for (const [pageKey, page] of entries) {
    if (page.route.includes(':')) {
      const params = matchRoutePattern(page.route, normalized);
      if (params) {
        return { pageKey, page, params };
      }
    }
  }
  return undefined;
}

export function evaluateRouteGuard(
  manifest: CompiledUiManifest,
  page: PageDefinition,
  session: SessionState,
  fullPath: string,
): RouteGuardResult {
  const access = page.access ?? 'authenticated';
  if (access === 'public') {
    return { allow: true };
  }
  if (access === 'anonymous-only') {
    if (session.authenticated) {
      return { allow: false, redirectTo: manifest.defaultRoute };
    }
    return { allow: true };
  }
  if (!session.authenticated) {
    const encoded = encodeURIComponent(fullPath);
    return {
      allow: false,
      redirectTo: `${manifest.unauthenticatedRoute}?returnUrl=${encoded}`,
    };
  }
  if (page.requiredScopes && page.requiredScopes.length > 0) {
    const allowed = page.requiredScopes.every(
      (scope) => session.scopes.includes(scope) || session.scopes.includes('*'),
    );
    if (!allowed) {
      return { allow: false, redirectTo: manifest.defaultRoute };
    }
  }
  return { allow: true };
}

export const PortloomRouterKey: InjectionKey<PortloomRouterState> = Symbol('PortloomRouter');

export function usePortloomRouter(): PortloomRouterState {
  const ctx = inject(PortloomRouterKey);
  if (!ctx) {
    throw new Error('usePortloomRouter must be used inside <PortloomProvider>.');
  }
  return ctx;
}
