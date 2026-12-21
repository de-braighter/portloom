import { createRoot, type Root } from 'react-dom/client';
import {
  HttpTransportAdapter,
  PortloomClient,
  parseOpenApiYaml,
  parseUiManifestYaml,
  validateUiManifest,
  type HttpTransportOptions,
  type OpenApiDocument,
  type SessionState,
  type UiPortloomManifest,
} from '@portloom/client-core';
import { PlPage } from './components/PlPage.js';
import { PortloomProvider, type PortloomProviderProps } from './runtime.js';

export interface PortloomApplicationOptions extends Omit<PortloomProviderProps, 'client' | 'children'> {
  openapi: string | OpenApiDocument;
  manifest: string | UiPortloomManifest;
  element: Element | DocumentFragment;
  baseUrl?: string;
  transportOptions?: Omit<HttpTransportOptions, 'baseUrl'>;
  initialSession?: SessionState;
}

/** Mount a validated Portloom UI against a real HTTP contract. The caller owns the returned root. */
export function mountPortloomApplication({
  openapi,
  manifest,
  element,
  baseUrl = window.location.origin,
  transportOptions,
  initialSession,
  brandLabel,
  ...providerOptions
}: PortloomApplicationOptions): Root {
  const openApiDocument = typeof openapi === 'string' ? parseOpenApiYaml(openapi) : openapi;
  const uiManifest = typeof manifest === 'string' ? parseUiManifestYaml(manifest) : manifest;
  const validation = validateUiManifest(uiManifest, openApiDocument);
  if (!validation.valid || !validation.compiled) {
    throw new Error(`Invalid Portloom UI manifest:\n${JSON.stringify(validation.diagnostics, null, 2)}`);
  }

  const client = new PortloomClient({
    openApi: openApiDocument,
    manifest: validation.compiled,
    transport: new HttpTransportAdapter({ ...transportOptions, baseUrl }),
    initialSession,
  });
  const root = createRoot(element);
  root.render(
    <PortloomProvider {...providerOptions} client={client} brandLabel={brandLabel ?? openApiDocument.info.title}>
      <PlPage />
    </PortloomProvider>,
  );
  return root;
}
