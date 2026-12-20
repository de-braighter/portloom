import { Component } from '@angular/core';

interface ArtifactCard {
  name: string;
  href: string;
  badge: string;
  description: string;
}

const ARTIFACT_CARDS: ArtifactCard[] = [
  {
    name: 'x-portloom.schema.json',
    href: '/schemas/v1/x-portloom.schema.json',
    badge: 'backend',
    description: 'Draft 2020-12 schema for OpenAPI 3.1 x-portloom extensions (17 $defs).',
  },
  {
    name: 'ui-portloom.schema.json',
    href: '/schemas/v1/ui-portloom.schema.json',
    badge: 'ui',
    description: 'Draft 2020-12 schema for ui.portloom.yaml manifests (16 $defs).',
  },
  {
    name: 'e2e-portloom.schema.json',
    href: '/schemas/v1/e2e-portloom.schema.json',
    badge: 'api-e2e',
    description: 'Draft 2020-12 schema for e2e.portloom.yaml witness manifests (16 $defs).',
  },
  {
    name: 'ui-e2e-portloom.schema.json',
    href: '/schemas/v1/ui-e2e-portloom.schema.json',
    badge: 'ui-e2e',
    description: 'Draft 2020-12 schema for ui-e2e.portloom.yaml browser manifests (18 $defs).',
  },
  {
    name: 'resource-profile.schema.json',
    href: '/schemas/v1/resource-profile.schema.json',
    badge: 'authoring',
    description: 'Authoring macro compiled to the existing OpenAPI and UI contracts.',
  },
  {
    name: 'llms.txt',
    href: '/llms.txt',
    badge: 'ai index',
    description: 'Concise AI-agent entry point linking docs and canonical schemas.',
  },
  {
    name: 'llms-full.txt',
    href: '/llms-full.txt',
    badge: 'ai full',
    description: 'Single-URL handbook containing manifesto, quickstart, 4+4+Witness guide, and schemas.',
  },
];

@Component({
  selector: 'pl-schema-downloads',
  standalone: true,
  template: `
    <section class="mb-4" data-pl-custom="schema-downloads" aria-label="Downloadable schemas and AI agent bundles">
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
                <span class="font-monospace small fw-semibold" style="color: #67e8f9">{{ card.name }} ↗</span>
                <span class="pl-jq-chip">{{ card.badge }}</span>
              </div>
              <div class="small" style="color: #cbd5e1">{{ card.description }}</div>
            </a>
          </div>
        }
      </div>
    </section>
  `,
})
export class SchemaDownloadsComponent {
  protected readonly cards = ARTIFACT_CARDS;
}
