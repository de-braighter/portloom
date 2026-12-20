import { type ApplicationConfig } from '@angular/core';
import { provideRouter } from '@angular/router';
import {
  HttpTransportAdapter,
  PortloomClient,
  loadAndValidateManifest,
  type SessionState,
  type TransportAdapter,
} from '@portloom/client-core';
import { buildPortloomRoutes, providePortloom } from '@portloom/angular';
import { provideBootstrapWidgetKit } from '@portloom/angular-bootstrap';
import ordersOpenApiYaml from '../../contracts/orders.openapi.yaml?raw';
import ordersUiYaml from '../../contracts/orders.ui.portloom.yaml?raw';
import trustMd from '../../contracts/content/platform-trust-and-onboarding.md?raw';
import helpGuideMd from '../../contracts/content/help-guide.md?raw';
import faqMd from '../../contracts/content/faq.md?raw';
import { createRuntimeTranslator } from './i18n.js';
import { createOrdersMockAdapter } from './mock-seed.js';
import { COMPOSER_CUSTOM_BLOCKS } from './composer-widgets.js';

const CONTENT_ASSETS: Record<string, string> = {
  './content/platform-trust-and-onboarding.md': trustMd,
  './content/help-guide.md': helpGuideMd,
  './content/faq.md': faqMd,
};

function selectTransport(openApi: ReturnType<typeof loadAndValidateManifest>['openApi']): TransportAdapter {
  const params = new URLSearchParams(
    typeof globalThis.location !== 'undefined' ? globalThis.location.search : '',
  );
  const storedTransport =
    typeof globalThis.localStorage !== 'undefined'
      ? globalThis.localStorage.getItem('portloom.transport')
      : null;
  const storedApiBaseUrl =
    typeof globalThis.localStorage !== 'undefined'
      ? globalThis.localStorage.getItem('portloom.apiBaseUrl')
      : null;
  const mode =
    params.get('transport') ??
    storedTransport ??
    (import.meta.env.VITE_PORTLOOM_TRANSPORT as string | undefined) ??
    'mock';

  if (mode === 'http') {
    const baseUrl =
      params.get('apiBaseUrl') ??
      storedApiBaseUrl ??
      (import.meta.env.VITE_PORTLOOM_API_BASE_URL as string | undefined) ??
      'http://localhost:8080';
    return new HttpTransportAdapter({ baseUrl });
  }
  return createOrdersMockAdapter(openApi);
}

const loaded = loadAndValidateManifest(ordersUiYaml, ordersOpenApiYaml);
if (!loaded.valid || !loaded.compiled) {
  throw new Error(
    `Invalid Portloom UI manifest:\n${loaded.diagnostics.map((d) => `[${d.code}] ${d.path}: ${d.message}`).join('\n')}`,
  );
}

function readStoredSession(): SessionState | undefined {
  try {
    const raw =
      typeof globalThis.sessionStorage !== 'undefined'
        ? globalThis.sessionStorage.getItem('portloom.session.v1')
        : null;
    return raw ? (JSON.parse(raw) as SessionState) : undefined;
  } catch {
    return undefined;
  }
}

const portloomClient = new PortloomClient({
  manifest: loaded.compiled,
  openApi: loaded.openApi,
  transport: selectTransport(loaded.openApi),
  initialSession: readStoredSession(),
});

portloomClient.onSessionChange((next) => {
  try {
    if (typeof globalThis.sessionStorage !== 'undefined') {
      if (next.authenticated) {
        globalThis.sessionStorage.setItem('portloom.session.v1', JSON.stringify(next));
      } else {
        globalThis.sessionStorage.removeItem('portloom.session.v1');
      }
    }
  } catch {
    // Ignore storage quota errors
  }
});

export const appConfig: ApplicationConfig = {
  providers: [
    provideRouter(buildPortloomRoutes(loaded.compiled)),
    providePortloom({
      client: portloomClient,
      i18n: createRuntimeTranslator(),
      brandLabel: 'Portloom Orders',
      contentLoader: (ref) => CONTENT_ASSETS[ref] ?? `Missing content asset: ${ref}`,
      customHooks: {
        blocks: COMPOSER_CUSTOM_BLOCKS,
      },
    }),
    provideBootstrapWidgetKit(),
  ],
};
