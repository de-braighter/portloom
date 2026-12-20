import type { Type } from '@angular/core';
import { ArchitectureComparisonComponent } from './architecture-comparison.component.js';
import {
  ContactHeroComponent,
  PrimitivesHeroComponent,
  QuickstartHeroComponent,
  ReferenceHeroComponent,
  StacksHeroComponent,
} from './doc-blueprint-heroes.component.js';
import { LiveYamlPlaygroundComponent } from './live-yaml-playground.component.js';
import { ManifestoEssayComponent } from './manifesto-essay.component.js';
import { ManifestoHeroComponent } from './manifesto-hero.component.js';
import { SchemaDownloadsComponent } from './schema-downloads.component.js';
import { SiteHeroComponent } from './site-hero.component.js';

export const SITE_CUSTOM_BLOCKS: Record<string, Type<unknown>> = {
  'site-hero': SiteHeroComponent,
  'architecture-comparison': ArchitectureComparisonComponent,
  'live-yaml-playground': LiveYamlPlaygroundComponent,
  'manifesto-hero': ManifestoHeroComponent,
  'manifesto-essay': ManifestoEssayComponent,
  'quickstart-hero': QuickstartHeroComponent,
  'primitives-hero': PrimitivesHeroComponent,
  'stacks-hero': StacksHeroComponent,
  'reference-hero': ReferenceHeroComponent,
  'contact-hero': ContactHeroComponent,
  'schema-downloads': SchemaDownloadsComponent,
};
