import type { Type } from '@angular/core';
import { ArchitectureComparisonComponent } from './architecture-comparison.component.js';
import { LiveYamlPlaygroundComponent } from './live-yaml-playground.component.js';
import { SchemaDownloadsComponent } from './schema-downloads.component.js';
import { SiteHeroComponent } from './site-hero.component.js';

export const SITE_CUSTOM_BLOCKS: Record<string, Type<unknown>> = {
  'site-hero': SiteHeroComponent,
  'architecture-comparison': ArchitectureComparisonComponent,
  'live-yaml-playground': LiveYamlPlaygroundComponent,
  'schema-downloads': SchemaDownloadsComponent,
};
