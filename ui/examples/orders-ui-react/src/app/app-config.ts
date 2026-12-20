import {
  HttpTransportAdapter,
  PortloomClient,
  loadAndValidateManifest,
  type SessionState,
  type TransportAdapter,
} from '@portloom/client-core';
import ordersOpenApiYaml from '../../../orders-ui/contracts/orders.openapi.yaml?raw';
import ordersUiYaml from '../../../orders-ui/contracts/orders.ui.portloom.yaml?raw';
import trustMd from '../../../orders-ui/contracts/content/platform-trust-and-onboarding.md?raw';
import helpGuideMd from '../../../orders-ui/contracts/content/help-guide.md?raw';
import faqMd from '../../../orders-ui/contracts/content/faq.md?raw';
import { createRuntimeTranslator } from '../../../orders-ui/src/app/i18n.js';
import { createOrdersMockAdapter } from '../../../orders-ui/src/app/mock-seed.js';
import { COMPOSER_CUSTOM_BLOCKS } from './composer-widgets.js';

export const CONTENT_ASSETS: Record<string, string> = {
  './content/platform-trust-and-onboarding.md': trustMd,
  './content/help-guide.md': helpGuideMd,
  './content/faq.md': faqMd,
};

function selectTransport(
  openApi: ReturnType<typeof loadAndValidateManifest>['openApi'],
): TransportAdapter {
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

export function createOrdersReactRuntime() {
  const loaded = loadAndValidateManifest(ordersUiYaml, ordersOpenApiYaml);
  if (!loaded.valid || !loaded.compiled) {
    throw new Error(
      `Invalid Portloom UI manifest:\n${loaded.diagnostics
        .map((d) => `[${d.code}] ${d.path}: ${d.message}`)
        .join('\n')}`,
    );
  }

  const client = new PortloomClient({
    manifest: loaded.compiled,
    openApi: loaded.openApi,
    transport: selectTransport(loaded.openApi),
    initialSession: readStoredSession(),
  });

  client.onSessionChange((next) => {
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

  return {
    client,
    i18n: createRuntimeTranslator(),
    brandLabel: 'Portloom Orders',
    contentLoader: (ref: string) => CONTENT_ASSETS[ref] ?? `Missing content asset: ${ref}`,
    customHooks: {
      blocks: COMPOSER_CUSTOM_BLOCKS,
    },
  };
}
