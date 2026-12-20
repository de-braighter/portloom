import type { CompiledUiManifest, OpenApiDocument } from '@portloom/client-core';

export interface FlowTopologyItem {
  name: string;
  operationId?: string;
  stateIn: string[];
  toStates: string[];
  guards: string[];
  blockedReason?: string;
  decideHook?: string;
  loadCalls: string[];
  emits: string[];
  commits: string[];
}

export interface SliceTopology {
  name: string;
  bindingKind: string;
  bindingTarget: string;
  stateField?: string;
  initialState?: string;
  terminalStates: string[];
  states: string[];
  flows: FlowTopologyItem[];
}

export interface ChannelTopology {
  name: string;
  kind: string;
  guaranteed: string;
}

export interface TriggerTopology {
  kind: 'http' | 'message' | 'timer';
  id: string;
  detail: string;
  targetFlow: string;
}

export interface ExtractedTopology {
  slices: SliceTopology[];
  channels: ChannelTopology[];
  triggers: TriggerTopology[];
}

export interface SynthesizedE2eCheck {
  layer: 'Layer-0' | 'FSM' | 'Witness' | 'A11y-1.4.3' | 'Responsive';
  target: string;
  assertion: string;
}

interface RawPortloomSlice {
  templates?: string[];
  binding?: {
    relational?: { table?: string };
    document?: { collection?: string };
    http?: { upstream?: string };
  };
  state?: {
    field?: string;
    initial?: string;
    terminal?: string[];
  };
  flows?: Record<
    string,
    {
      when?: { stateIn?: string[]; guards?: string[]; blockedReason?: string };
      load?: Record<string, { call?: string }>;
      decide?: string;
      outcome?: {
        toState?: string;
        commit?: string;
        emit?: Array<{ channel?: string; eventType?: string }>;
      };
      on?: Record<
        string,
        {
          toState?: string;
          commit?: string;
          emit?: Array<{ channel?: string; eventType?: string }>;
        }
      >;
    }
  >;
}

interface RawPortloomRoot {
  channels?: Record<string, { kind?: string; guaranteed?: string }>;
  slices?: Record<string, RawPortloomSlice>;
  triggers?: {
    messages?: Array<{
      id?: string;
      channel?: string;
      eventType?: string;
      target?: { flow?: string };
    }>;
    timers?: Array<{
      id?: string;
      inStates?: string[];
      after?: string;
      atField?: string;
      target?: { flow?: string };
    }>;
  };
}

export function extractPortloomTopology(openApi: OpenApiDocument): ExtractedTopology {
  const root = (openApi as unknown as { 'x-portloom'?: RawPortloomRoot })['x-portloom'];
  const flowToOperation = new Map<string, string>();
  const triggers: TriggerTopology[] = [];

  for (const [pathKey, methods] of Object.entries(openApi.paths ?? {})) {
    for (const [method, op] of Object.entries(methods ?? {})) {
      if (!op || typeof op !== 'object') continue;
      const opObj = op as { operationId?: string; 'x-portloom'?: { flow?: string } };
      const flowRef = opObj['x-portloom']?.flow;
      if (flowRef && opObj.operationId) {
        flowToOperation.set(flowRef, opObj.operationId);
        triggers.push({
          kind: 'http',
          id: opObj.operationId,
          detail: `${method.toUpperCase()} ${pathKey}`,
          targetFlow: flowRef,
        });
      }
    }
  }

  for (const msg of root?.triggers?.messages ?? []) {
    if (msg.id && msg.target?.flow) {
      triggers.push({
        kind: 'message',
        id: msg.id,
        detail: `${msg.channel ?? 'channel'} · ${msg.eventType ?? 'event'}`,
        targetFlow: msg.target.flow,
      });
    }
  }

  for (const timer of root?.triggers?.timers ?? []) {
    if (timer.id && timer.target?.flow) {
      const wait = timer.after ?? (timer.atField ? `at ${timer.atField}` : 'timer');
      triggers.push({
        kind: 'timer',
        id: timer.id,
        detail: `${wait} in [${(timer.inStates ?? []).join(', ')}]`,
        targetFlow: timer.target.flow,
      });
    }
  }

  const channels: ChannelTopology[] = Object.entries(root?.channels ?? {}).map(([name, ch]) => ({
    name,
    kind: ch.kind ?? 'event-stream',
    guaranteed: ch.guaranteed ?? 'outbox',
  }));

  const slices: SliceTopology[] = Object.entries(root?.slices ?? {}).map(([sliceName, slice]) => {
    let bindingKind = 'stateless';
    let bindingTarget = 'in-memory / custom';
    if (slice.binding?.relational) {
      bindingKind = 'relational';
      bindingTarget = slice.binding.relational.table ?? 'table';
    } else if (slice.binding?.document) {
      bindingKind = 'document';
      bindingTarget = slice.binding.document.collection ?? 'collection';
    } else if (slice.binding?.http) {
      bindingKind = 'http';
      bindingTarget = slice.binding.http.upstream ?? 'upstream';
    }

    const stateSet = new Set<string>();
    if (slice.state?.initial) stateSet.add(slice.state.initial);
    for (const term of slice.state?.terminal ?? []) stateSet.add(term);

    const flows: FlowTopologyItem[] = Object.entries(slice.flows ?? {}).map(([flowName, flow]) => {
      const stateIn = flow.when?.stateIn ?? [];
      for (const st of stateIn) stateSet.add(st);

      const outcomes = flow.on ? Object.entries(flow.on) : flow.outcome ? [['DIRECT', flow.outcome] as const] : [];
      const toStates: string[] = [];
      const emits: string[] = [];
      const commits: string[] = [];

      for (const [label, out] of outcomes) {
        if (out.toState) {
          stateSet.add(out.toState);
          toStates.push(label === 'DIRECT' ? out.toState : `${label} → ${out.toState}`);
        }
        if (out.commit && out.commit !== 'none') {
          commits.push(out.commit);
        }
        for (const em of out.emit ?? []) {
          emits.push(`${em.channel ?? 'ch'}:${em.eventType ?? 'event'}`);
        }
      }

      return {
        name: flowName,
        operationId: flowToOperation.get(`${sliceName}.${flowName}`),
        stateIn,
        toStates,
        guards: flow.when?.guards ?? [],
        blockedReason: flow.when?.blockedReason,
        decideHook: flow.decide,
        loadCalls: Object.values(flow.load ?? {})
          .map((l) => l.call)
          .filter((c): c is string => Boolean(c)),
        emits: [...new Set(emits)],
        commits: [...new Set(commits)],
      };
    });

    return {
      name: sliceName,
      bindingKind,
      bindingTarget,
      stateField: slice.state?.field,
      initialState: slice.state?.initial,
      terminalStates: slice.state?.terminal ?? [],
      states: [...stateSet],
      flows,
    };
  });

  return { slices, channels, triggers };
}

export function synthesizeE2eMatrix(
  compiled: CompiledUiManifest,
  openApi: OpenApiDocument,
): SynthesizedE2eCheck[] {
  const checks: SynthesizedE2eCheck[] = [];
  const topology = extractPortloomTopology(openApi);

  // Layer-0 route access & scope checks
  for (const [pageKey, page] of Object.entries(compiled.pages)) {
    const access = page.access ?? 'authenticated';
    if (access === 'public') {
      checks.push({
        layer: 'Layer-0',
        target: `${page.route} (${pageKey})`,
        assertion: 'Anonymous user can load public route directly without redirect.',
      });
    } else if (access === 'anonymous-only') {
      checks.push({
        layer: 'Layer-0',
        target: `${page.route} (${pageKey})`,
        assertion: `Authenticated actor redirects to '${compiled.defaultRoute}'.`,
      });
    } else {
      checks.push({
        layer: 'Layer-0',
        target: `${page.route} (${pageKey})`,
        assertion: `Unauthenticated user redirects to '${compiled.unauthenticatedRoute}?returnUrl=${page.route}'.`,
      });
    }

    if (page.requiredScopes && page.requiredScopes.length > 0) {
      checks.push({
        layer: 'Layer-0',
        target: `${page.route} scopes`,
        assertion: `Actor missing [${page.requiredScopes.join(', ')}] is denied route access and nav item is hidden.`,
      });
    }

    if (page.states) {
      checks.push({
        layer: 'FSM',
        target: `${pageKey}.states`,
        assertion: `Initial state '${page.states.initial}' transitions across [${page.states.values.join(', ')}].`,
      });
    }

    for (const blk of page.blocks) {
      if (blk.kind === 'act' && blk.operationId && (!blk.variant || blk.variant === 'inline')) {
        checks.push({
          layer: 'Witness',
          target: `form:${blk.operationId}`,
          assertion: 'Empty submit marks required fields aria-invalid="true" without dispatching invalid payload.',
        });
      }
      if (blk.kind === 'act' && blk.onSuccess?.switchOn && blk.onSuccess.cases) {
        checks.push({
          layer: 'Witness',
          target: `switchOn:${blk.onSuccess.switchOn}`,
          assertion: `Verifies exhaustive reaction branches [${Object.keys(blk.onSuccess.cases).join(', ')}].`,
        });
      }
      if (blk.kind === 'custom' && blk.customHook) {
        checks.push({
          layer: 'Witness',
          target: `hook:${blk.customHook}`,
          assertion: `Runs ARIA micro-steps strictly inside [data-pl-hook="${blk.customHook}"].`,
        });
      }
    }
  }

  // Backend FSM / guard / blockedReason / timer checks
  for (const slice of topology.slices) {
    for (const flow of slice.flows) {
      if (flow.stateIn.length > 0 && flow.toStates.length > 0) {
        checks.push({
          layer: 'FSM',
          target: `${slice.name}.${flow.name}`,
          assertion: `Allowed in [${flow.stateIn.join(', ')}] → [${flow.toStates.join(', ')}]; rejects invalid states with 409.`,
        });
      }
      if (flow.blockedReason) {
        checks.push({
          layer: 'FSM',
          target: `${slice.name}.${flow.name} (_blockedFlows)`,
          assertion: `Exposes disabled reason "${flow.blockedReason}" in UI flow-bar & response envelope.`,
        });
      }
      for (const guard of flow.guards) {
        checks.push({
          layer: 'Witness',
          target: `guard:${guard}`,
          assertion: 'Requires pass and fail witnesses verifying 200 vs 400 ProblemDetail.',
        });
      }
      if (flow.decideHook) {
        checks.push({
          layer: 'Witness',
          target: `decide:${flow.decideHook}`,
          assertion: `Exercises every branch [${flow.toStates.join(', ')}].`,
        });
      }
    }
  }

  for (const tr of topology.triggers) {
    if (tr.kind === 'timer') {
      checks.push({
        layer: 'FSM',
        target: `timer:${tr.id}`,
        assertion: `Advancing deterministic clock fires '${tr.targetFlow}' (${tr.detail}).`,
      });
    } else if (tr.kind === 'message') {
      checks.push({
        layer: 'Witness',
        target: `message:${tr.id}`,
        assertion: `Outbox event on '${tr.detail}' triggers '${tr.targetFlow}' idempotently.`,
      });
    }
  }

  // Quality matrix (Semantic A11y & WCAG 1.4.3 Contrast + Responsive)
  checks.push({
    layer: 'A11y-1.4.3',
    target: 'Semantic A11y & WCAG 1.4.3 (4.5:1) Contrast Audit',
    assertion: 'Verifies <main data-pl-page>, zero duplicate IDs, accessible names, and >= 4.5:1 normal / 3.0:1 large-text WCAG 1.4.3 contrast.',
  });
  checks.push({
    layer: 'Responsive',
    target: 'Desktop (1280×800) & Mobile (390×844)',
    assertion: 'Asserts zero horizontal overflow, zero console errors, and zero raw i18n/template leaks.',
  });

  return checks;
}
