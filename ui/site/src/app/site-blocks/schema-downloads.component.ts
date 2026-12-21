import { Component, computed } from '@angular/core';
import { activeSkinSignal } from '../site-skin.js';
import { PlChalkBoxComponent } from './chalk-box.component.js';

interface ArtifactCard {
  name: string;
  href: string;
  badge: string;
  seed: number;
  hatched: boolean;
  description: string;
}

const ARTIFACT_CARDS: ArtifactCard[] = [
  {
    name: 'x-portloom.schema.json',
    href: '/schemas/v1/x-portloom.schema.json',
    badge: 'backend',
    seed: 2503,
    hatched: true,
    description: 'Draft 2020-12 schema for OpenAPI 3.1 x-portloom extensions (17 $defs).',
  },
  {
    name: 'ui-portloom.schema.json',
    href: '/schemas/v1/ui-portloom.schema.json',
    badge: 'ui',
    seed: 2521,
    hatched: true,
    description: 'Draft 2020-12 schema for ui.portloom.yaml manifests (16 $defs).',
  },
  {
    name: 'e2e-portloom.schema.json',
    href: '/schemas/v1/e2e-portloom.schema.json',
    badge: 'api-e2e',
    seed: 2539,
    hatched: false,
    description: 'Draft 2020-12 schema for e2e.portloom.yaml witness manifests (16 $defs).',
  },
  {
    name: 'ui-e2e-portloom.schema.json',
    href: '/schemas/v1/ui-e2e-portloom.schema.json',
    badge: 'ui-e2e',
    seed: 2557,
    hatched: false,
    description: 'Draft 2020-12 schema for ui-e2e.portloom.yaml browser manifests (18 $defs).',
  },
  {
    name: 'resource-profile.schema.json',
    href: '/schemas/v1/resource-profile.schema.json',
    badge: 'authoring',
    seed: 2567,
    hatched: false,
    description: 'Authoring macro compiled to the existing OpenAPI and UI contracts.',
  },
  {
    name: 'llms.txt',
    href: '/llms.txt',
    badge: 'ai index',
    seed: 2579,
    hatched: false,
    description: 'Concise AI-agent entry point linking docs and canonical schemas.',
  },
  {
    name: 'llms-full.txt',
    href: '/llms-full.txt',
    badge: 'ai full',
    seed: 2593,
    hatched: true,
    description: 'Single-URL handbook containing manifesto, quickstart, 4+4+Witness guide, and schemas.',
  },
];

@Component({
  selector: 'pl-schema-downloads',
  standalone: true,
  imports: [PlChalkBoxComponent],
  template: `
    <section class="mb-4" data-pl-custom="schema-downloads" aria-label="Downloadable schemas and AI agent bundles">
      @if (isBlueprint()) {
        <div class="row g-3">
          @for (card of cards; track card.name) {
            <div class="col-12 col-md-6 col-xl-4">
              <pl-chalk-box
                [variant]="card.hatched ? 'hatched' : 'single'"
                [seed]="card.seed"
                class="h-100"
              >
                <a
                  [href]="card.href"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="p-3 d-flex flex-column gap-2 text-decoration-none h-100"
                >
                  <div class="d-flex align-items-center justify-content-between gap-2 pb-1" data-pl-chalk-divider>
                    <span class="pl-chalk-head">{{ card.name }} ↗</span>
                    <span class="pl-chalk-label">{{ card.badge }}</span>
                  </div>
                  <div class="pl-bp-body small mb-0">{{ card.description }}</div>
                </a>
              </pl-chalk-box>
            </div>
          }
        </div>
      } @else {
        <div class="row g-2">
          @for (card of cards; track card.name) {
            <div class="col-12 col-md-6">
              <a
                [href]="card.href"
                target="_blank"
                rel="noopener noreferrer"
                class="pl-jq-subcard p-3 d-block text-decoration-none h-100 pl-site-download-card"
              >
                <div class="d-flex align-items-center justify-content-between gap-2 mb-1">
                  <span class="font-monospace small fw-semibold pl-ink-accent">{{ card.name }} ↗</span>
                  <span class="pl-jq-chip">{{ card.badge }}</span>
                </div>
                <div class="small pl-ink-secondary">{{ card.description }}</div>
              </a>
            </div>
          }
        </div>
      }
    </section>
  `,
})
export class SchemaDownloadsComponent {
  protected readonly cards = ARTIFACT_CARDS;
  protected readonly isBlueprint = computed(() => activeSkinSignal() === 'blueprint');
}
