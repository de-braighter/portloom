// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HttpTransportAdapter,
  PortloomClient,
  loadAndValidateManifest,
  type BinaryPayload,
  type TransportAdapter,
} from '@portloom/client-core';
import {
  PlPage,
  PortloomProvider,
  applyExclusiveCheckboxToggle,
  bootstrapWidgetKit,
  buildInitialFormState,
  executeReaction,
} from '@portloom/react';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const WIZARD_OPENAPI = `
openapi: 3.1.0
info: { title: InitializrTest, version: 1.0.0 }
paths:
  /api/drafts/current:
    get:
      operationId: readCurrentDraft
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/DraftDto"
    put:
      operationId: updateMetadata
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/MetadataInput"
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/DraftDto"
  /api/products/search:
    post:
      operationId: searchProducts
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                query: { type: string }
                sector:
                  type: string
                  enum: [software-engineering, ai-engineering]
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/ProductPage"
  /api/drafts/export:
    post:
      operationId: downloadZip
      responses:
        "200":
          description: zip
          content:
            application/zip:
              schema:
                type: string
                format: binary
components:
  schemas:
    DraftDto:
      type: object
      properties:
        id: { type: string }
        topology:
          type: string
          enum: [single-repo, poly-repo]
        stacks:
          type: array
          default: [typescript-node]
          items:
            type: string
            enum: [typescript-node, go, markdown]
        hasItems: { type: boolean }
        cliCommand: { type: string }
    MetadataInput:
      type: object
      required: [topology, stacks]
      properties:
        topology:
          type: string
          enum: [single-repo, poly-repo]
          default: single-repo
        stacks:
          type: array
          default: [typescript-node]
          items:
            type: string
            enum: [typescript-node, go, markdown]
    ProductDto:
      type: object
      properties:
        id: { type: string }
        title: { type: string }
        sector: { type: string }
    ProductPage:
      type: object
      properties:
        items:
          type: array
          items: { $ref: "#/components/schemas/ProductDto" }
        totalElements: { type: integer }
`;

const WIZARD_UI = `
version: "1.0"
contract: ./initializr.openapi.yaml
defaultRoute: /initializr
pages:
  initializr:
    route: /initializr
    access: public
    states:
      initial: step1
      values: [step1, step2, step3]
      queryParam: step
      meta:
        step1:
          labelKey: step.metadata
          badge: "01"
        step2:
          labelKey: step.shop
          badge: "02"
        step3:
          labelKey: step.cart
          badge: "03"
          enabledWhen:
            field: $self.hasItems
            equals: true
    load:
      self:
        operationId: readCurrentDraft
    blocks:
      - kind: act
        inStates: [step1]
        operationId: updateMetadata
        initialFrom: $self
        autoSubmit: true
        fields:
          topology:
            widget: radio-cards
            optionDescriptions:
              single-repo: Workbench and code share one repository.
              poly-repo: Umbrella control plane with sibling repositories.
          stacks:
            widget: checkbox-cards
            exclusiveOption: markdown
        onSuccess:
          effect: refresh-data
      - kind: view
        inStates: [step2]
        variant: cards
        operationId: searchProducts
        schema: ProductDto
        columns: [title, sector]
        quickFilters: [sector]
`;

describe('Portloom wizard URL stepper, cards view, card choice fields, and clipboard/download reactions', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  it('initializes scalar string arrays cleanly and applies exclusiveOption toggle semantics', () => {
    const parsed = loadAndValidateManifest(WIZARD_UI, WIZARD_OPENAPI);
    expect(parsed.valid).toBe(true);

    const metadataSchema = parsed.openApi.components!.schemas!.MetadataInput!;
    const built = buildInitialFormState(
      'MetadataInput',
      metadataSchema,
      parsed.manifest,
      parsed.openApi,
    );
    expect(built.values.stacks).toEqual(['typescript-node']);

    const withGo = applyExclusiveCheckboxToggle(['typescript-node'], 'go', 'markdown');
    expect(withGo).toEqual(['typescript-node', 'go']);

    const onlyMarkdown = applyExclusiveCheckboxToggle(withGo, 'markdown', 'markdown');
    expect(onlyMarkdown).toEqual(['markdown']);

    const backToCode = applyExclusiveCheckboxToggle(onlyMarkdown, 'typescript-node', 'markdown');
    expect(backToCode).toEqual(['typescript-node']);
  });

  it('parses binary responses in HttpTransportAdapter and executes copy-to-clipboard & download-file reactions', async () => {
    const parsed = loadAndValidateManifest(WIZARD_UI, WIZARD_OPENAPI);
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x99]);
    const adapter = new HttpTransportAdapter({
      baseUrl: 'http://example.test',
      fetchFn: async () =>
        new Response(zipBytes, {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="specyard-workbench.zip"',
          },
        }),
    });

    const client = new PortloomClient({
      manifest: parsed.compiled!,
      openApi: parsed.openApi,
      transport: adapter,
    });
    const res = await client.invoke<BinaryPayload>('downloadZip');
    expect(res.data.contentType).toBe('application/zip');
    expect(res.data.filename).toBe('specyard-workbench.zip');
    expect(Array.from(res.data.blobBytes)).toEqual([0x50, 0x4b, 0x03, 0x04, 0x99]);

    const copied: string[] = [];
    const downloaded: Array<{ bytes: number[]; contentType: string; filename: string }> = [];

    await executeReaction(
      {
        effect: 'copy-to-clipboard',
        valueTemplate: 'npx @specyard/cli init {{$self.id}}',
      },
      {},
      {
        pageContext: { $self: { id: 'my-workbench' } },
        i18n: (k) => k,
        establishSession: () => undefined,
        clearSession: () => undefined,
        refreshData: () => undefined,
        setState: () => undefined,
        openDialog: () => undefined,
        closeDialog: () => undefined,
        showToast: () => undefined,
        navigate: () => undefined,
        copyToClipboard: (txt) => {
          copied.push(txt);
        },
      },
    );
    expect(copied).toEqual(['npx @specyard/cli init my-workbench']);

    await executeReaction(
      { effect: 'download-file' },
      res.data,
      {
        pageContext: {},
        i18n: (k) => k,
        establishSession: () => undefined,
        clearSession: () => undefined,
        refreshData: () => undefined,
        setState: () => undefined,
        openDialog: () => undefined,
        closeDialog: () => undefined,
        showToast: () => undefined,
        navigate: () => undefined,
        downloadFile: (bytes, contentType, filename) => {
          downloaded.push({ bytes: Array.from(bytes), contentType, filename });
        },
      },
    );
    expect(downloaded).toEqual([
      {
        bytes: [0x50, 0x4b, 0x03, 0x04, 0x99],
        contentType: 'application/zip',
        filename: 'specyard-workbench.zip',
      },
    ]);
  });

  it('syncs wizard states with URL queryParam, enforces enabledWhen on stepper, and renders cards view', async () => {
    const parsed = loadAndValidateManifest(WIZARD_UI, WIZARD_OPENAPI);
    expect(parsed.valid).toBe(true);

    const updateSpy = vi.fn();
    const transport: TransportAdapter = {
      kind: 'mock',
      execute: async (op, req) => {
        if (op.operationId === 'readCurrentDraft') {
          return {
            status: 200,
            data: {
              id: 'draft-1',
              topology: 'single-repo',
              stacks: ['typescript-node'],
              hasItems: false,
            } as never,
          };
        }
        if (op.operationId === 'updateMetadata') {
          updateSpy(req.body);
          return {
            status: 200,
            data: { ...(req.body as Record<string, unknown>), id: 'draft-1', hasItems: false } as never,
          };
        }
        return {
          status: 200,
          data: {
            items: [
              { id: 'box-1', title: 'Ports and Adapters', sector: 'software-engineering' },
              { id: 'box-2', title: 'Portable Agent Skills', sector: 'ai-engineering' },
            ],
            totalElements: 2,
          } as never,
        };
      },
      subscribe: () => ({ unsubscribe: () => undefined }),
    };

    const client = new PortloomClient({
      manifest: parsed.compiled!,
      openApi: parsed.openApi,
      transport,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <PortloomProvider
          client={client}
          widgetKit={bootstrapWidgetKit}
          initialUrl="/initializr?step=1"
        >
          <PlPage />
        </PortloomProvider>,
      );
    });

    const stepButtons = container.querySelectorAll<HTMLButtonElement>('[data-pl-step]');
    expect(stepButtons.length).toBe(3);
    expect(stepButtons[2]?.disabled).toBe(true);

    // Auto-submit fires on discrete checkbox-cards toggle
    const markdownCheckbox = container.querySelector<HTMLInputElement>(
      '#field-stacks-markdown',
    );
    expect(markdownCheckbox).toBeTruthy();
    await act(async () => {
      markdownCheckbox!.click();
    });
    expect(updateSpy).toHaveBeenCalledWith({
      topology: 'single-repo',
      stacks: ['markdown'],
    });

    // Clicking step 2 transitions state and renders cards view
    await act(async () => {
      stepButtons[1]!.click();
    });

    const cardsGrid = container.querySelector('[data-pl-cards="true"]');
    expect(cardsGrid).toBeTruthy();
    expect(container.querySelectorAll('[data-pl-card-id]').length).toBe(2);
  });
});
