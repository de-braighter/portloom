import type {
  CompiledUiManifest,
  OpenApiDocument,
  SemanticTone,
  UiPortloomManifest,
} from '@portloom/client-core';

export interface ViewportSpec {
  width: number;
  height: number;
}

export interface UiActorDefinition {
  displayName?: string;
  userId?: string;
  tenantId?: string;
  scopes?: string[];
  roles?: string[];
  claims?: Record<string, unknown>;
}

export interface AriaTarget {
  role:
    | 'button'
    | 'link'
    | 'textbox'
    | 'spinbutton'
    | 'combobox'
    | 'listbox'
    | 'option'
    | 'checkbox'
    | 'switch'
    | 'radio'
    | 'slider'
    | 'tab'
    | 'dialog'
    | 'alertdialog'
    | 'alert'
    | 'status'
    | 'region'
    | 'table'
    | 'row'
    | 'cell'
    | 'heading'
    | 'img';
  name?: string;
  nameKey?: string;
}

export type AriaMicroStep =
  | { fill: { target: AriaTarget; value: string | number | boolean } }
  | { click: { target: AriaTarget } }
  | { select: { target: AriaTarget; option: string } }
  | { press: { key: string } }
  | {
      expectAria: {
        target: AriaTarget;
        visible?: boolean;
        value?: string;
        textContains?: string;
        checked?: boolean;
        expanded?: boolean;
        invalid?: boolean;
      };
    }
  | {
      expectEffect: {
        kind: 'clipboard' | 'download';
        contains?: string;
        filenamePattern?: string;
      };
    };

export interface UiExpectation {
  route?: string;
  pageKey?: string;
  pageState?: string;
  toastKey?: string;
  toastTone?: SemanticTone;
  dialogOpen?: boolean | string;
  allowedFlows?: string[];
  hiddenNav?: string[];
  badge?: {
    field: string;
    value: string;
    tone?: SemanticTone;
  };
  fieldInvalid?: string[];
  visualSnapshot?: boolean | string;
}

export interface OperationExchange {
  input?: unknown;
  status?: number;
  delay?: string;
  response?: unknown;
  expect?: UiExpectation;
}

export interface OperationWitness extends OperationExchange {
  variants?: Record<string, OperationExchange>;
  cases?: Record<string, OperationExchange>;
}

export interface UiWitnessesDefinition {
  defaultActor?: string;
  restrictedActor?: string;
  operations?: Record<string, OperationWitness>;
  hooks?: Record<string, { value?: unknown; steps: AriaMicroStep[] }>;
}

export interface JourneyStep {
  goto?: string;
  act?: {
    operationId: string;
    case?: string;
    input?: unknown;
    confirm?: 'accept' | 'dismiss';
  };
  filter?: Record<string, unknown>;
  hook?: {
    id: string;
    steps?: AriaMicroStep[];
  };
  advanceClock?: string;
  expect?: UiExpectation;
}

export interface JourneyDefinition {
  description?: string;
  startActor?: string;
  variantOverrides?: Record<string, string>;
  visualSnapshot?: boolean;
  steps: JourneyStep[];
}

export interface UiE2eManifest {
  version: '1.0';
  uiContract: string;
  locales?: string[];
  viewports?: Record<string, ViewportSpec>;
  actors?: Record<string, UiActorDefinition>;
  fixtures?: Record<string, unknown>;
  witnesses?: UiWitnessesDefinition;
  journeys?: Record<string, JourneyDefinition>;
}

export interface LoadedUiE2eContext {
  manifestPath: string;
  manifest: UiE2eManifest;
  rawUiManifest: UiPortloomManifest;
  compiledUi: CompiledUiManifest;
  openApi: OpenApiDocument;
  resolvedFixtures: Record<string, unknown>;
  declaredI18nKeys: Set<string>;
}

export interface UiE2eRunOptions {
  manifestPath: string;
  uiBaseUrl: string;
  apiBaseUrl?: string;
  controlUrl?: string;
  headless?: boolean;
}

export interface UiE2eCase {
  category: string;
  name: string;
  run: () => Promise<void>;
}
