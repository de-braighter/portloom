import { type ApplicationConfig } from '@angular/core';
import { provideRouter } from '@angular/router';
import { PortloomClient, loadAndValidateManifest } from '@portloom/client-core';
import {
  WIDGET_KIT,
  buildPortloomRoutes,
  providePortloom,
  type WidgetKit,
} from '@portloom/angular';
import { BOOTSTRAP_WIDGET_KIT } from '@portloom/angular-bootstrap';
import siteOpenApiYaml from '../../contracts/site.openapi.yaml?raw';
import siteUiYaml from '../../contracts/site.ui.portloom.yaml?raw';
import manifestoMd from '../../contracts/content/manifesto.md?raw';
import quickstartMd from '../../contracts/content/quickstart.md?raw';
import primitivesMd from '../../contracts/content/primitives.md?raw';
import stacksMd from '../../contracts/content/stacks.md?raw';
import referenceMd from '../../contracts/content/reference.md?raw';
import { SITE_CUSTOM_BLOCKS } from './site-blocks/site-custom-blocks.js';
import { SiteContentComponent } from './site-content.component.js';
import { translateSiteEn } from './site-i18n.js';
import { createSiteMockAdapter } from './site-mock-seed.js';
import { SiteShellComponent } from './site-shell.component.js';

const CONTENT_ASSETS: Record<string, string> = {
  './content/manifesto.md': manifestoMd,
  './content/quickstart.md': quickstartMd,
  './content/primitives.md': primitivesMd,
  './content/stacks.md': stacksMd,
  './content/reference.md': referenceMd,
};

const loaded = loadAndValidateManifest(siteUiYaml, siteOpenApiYaml);
if (!loaded.valid || !loaded.compiled) {
  throw new Error(
    `Invalid site.ui.portloom.yaml:\n${loaded.diagnostics
      .map((d) => `[${d.code}] ${d.path}: ${d.message}`)
      .join('\n')}`,
  );
}

const siteClient = new PortloomClient({
  manifest: loaded.compiled,
  openApi: loaded.openApi,
  transport: createSiteMockAdapter(loaded.openApi),
});

const SITE_WIDGET_KIT: WidgetKit = {
  ...BOOTSTRAP_WIDGET_KIT,
  shell: SiteShellComponent,
  content: SiteContentComponent,
};

export const appConfig: ApplicationConfig = {
  providers: [
    provideRouter(buildPortloomRoutes(loaded.compiled)),
    providePortloom({
      client: siteClient,
      i18n: translateSiteEn,
      brandLabel: 'Portloom',
      contentLoader: (ref) => CONTENT_ASSETS[ref] ?? `Missing content asset: ${ref}`,
      customHooks: {
        blocks: SITE_CUSTOM_BLOCKS,
      },
    }),
    { provide: WIDGET_KIT, useValue: SITE_WIDGET_KIT },
  ],
};
