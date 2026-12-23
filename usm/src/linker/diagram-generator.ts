import type { ApplicationSkeleton, CompiledMachinePlan } from "../kernel/skeleton-types.js";

export interface GeneratedModuleDiagrams {
  readonly moduleId: string;
  readonly kind: ApplicationSkeleton["kind"];
  readonly hexagonTopology: string;
  readonly stateDiagrams: Readonly<Record<string, string>>;
  readonly markdownReport: string;
}

function sanitizeNodeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function generateMermaidDiagrams(skeleton: ApplicationSkeleton): GeneratedModuleDiagrams {
  const stateDiagrams: Record<string, string> = {};
  for (const [mId, machine] of Object.entries(skeleton.machines)) {
    stateDiagrams[mId] = buildStateDiagram(machine);
  }

  const hexagonTopology = buildHexagonTopology(skeleton);

  const mdSections: string[] = [
    `# USM Architecture & State Diagrams — \`${skeleton.moduleId}\` (\`${skeleton.kind}\`)`,
    "",
    `- **Source Hash:** \`${skeleton.sourceHash.slice(0, 16)}…\``,
    `- **Required Stores:** ${skeleton.requiredCapabilities.stores.map((s) => `\`${s}\``).join(", ") || "none"}`,
    `- **Required Effect Ports:** ${skeleton.requiredCapabilities.effectPorts.map((p) => `\`${p}\``).join(", ") || "none"}`,
    `- **Required Code Extensions:** ${skeleton.requiredCapabilities.extensions.map((e) => `\`${e}\``).join(", ") || "none (100% declarative)"}`,
    "",
    "## 1. Hexagon Port & Adapter Topology",
    "",
    "```mermaid",
    hexagonTopology,
    "```"
  ];

  for (const [mId, diag] of Object.entries(stateDiagrams)) {
    const label = mId === "__ui__" ? `${skeleton.moduleId} UI Statechart` : `${mId} Lifecycle`;
    mdSections.push("", `## 2. State Machine — \`${label}\``, "", "```mermaid", diag, "```");
  }

  return {
    moduleId: skeleton.moduleId,
    kind: skeleton.kind,
    hexagonTopology,
    stateDiagrams,
    markdownReport: mdSections.join("\n") + "\n"
  };
}

function buildStateDiagram(machine: CompiledMachinePlan): string {
  const lines: string[] = ["stateDiagram-v2"];
  const stateIds = Object.keys(machine.states);

  for (const st of stateIds) {
    const safe = sanitizeNodeId(st);
    if (safe !== st) {
      lines.push(`    state "${st}" as ${safe}`);
    }
  }

  lines.push(`    [*] --> ${sanitizeNodeId(machine.initialState)}`);

  if (machine.createTransition) {
    const emits = machine.createTransition.effects.map((e) => e.effectId).join(", ");
    const suffix = emits ? ` / emit ${emits}` : "";
    lines.push(
      `    [*] --> ${sanitizeNodeId(machine.createTransition.targetState)} : CREATE${suffix}`
    );
  }

  const seenEdges = new Set<string>();

  for (const [stId, node] of Object.entries(machine.states)) {
    const fromSafe = sanitizeNodeId(stId);
    const timerByIntent = new Map((node.timers ?? []).map((t) => [t.intent, t]));

    for (const alw of node.alwaysTransitions ?? []) {
      const alwSafe = sanitizeNodeId(alw.targetState);
      const alwEmits = alw.effects.map((e) => `emit:${e.effectId}`).join(", ");
      const alwLabel = alwEmits ? `[always] (${alwEmits})` : "[always]";
      const alwEdge = `    ${fromSafe} --> ${alwSafe} : ${alwLabel}`;
      if (!seenEdges.has(alwEdge)) {
        seenEdges.add(alwEdge);
        lines.push(alwEdge);
      }
    }

    for (const tr of Object.values(node.transitions)) {
      const tmr = timerByIntent.get(tr.intent);
      if (tr.decide) {
        for (const br of Object.values(tr.decide.branches)) {
          const bSafe = sanitizeNodeId(br.targetState);
          const bTags: string[] = [`decide:${br.outcomeKey}`];
          if (tr.advertisedOperationId) bTags.push(`op:${tr.advertisedOperationId}`);
          if (tmr) bTags.push(`SLA:${tmr.afterIso}`);
          for (const eff of [...tr.effects, ...br.effects]) {
            bTags.push(eff.kind === "outbox" ? `emit:${eff.effectId}` : `call:${eff.portId}`);
          }
          const bEdge = `    ${fromSafe} --> ${bSafe} : ${tr.intent} (${bTags.join(", ")})`;
          if (!seenEdges.has(bEdge)) {
            seenEdges.add(bEdge);
            lines.push(bEdge);
          }
        }
        continue;
      }
      const toSafe = sanitizeNodeId(tr.targetState);
      const tags: string[] = [];
      if (tr.advertisedOperationId) tags.push(`op:${tr.advertisedOperationId}`);
      if (tmr) tags.push(`SLA:${tmr.afterIso}`);
      if (tr.affordanceCheck) tags.push(`HATEOAS:${tr.affordanceCheck.operationId}`);
      for (const eff of tr.effects) {
        tags.push(eff.kind === "outbox" ? `emit:${eff.effectId}` : `call:${eff.portId}`);
      }
      const label = tags.length > 0 ? `${tr.intent} (${tags.join(", ")})` : tr.intent;
      const edge = `    ${fromSafe} --> ${toSafe} : ${label}`;
      if (!seenEdges.has(edge)) {
        seenEdges.add(edge);
        lines.push(edge);
      }

      for (const eff of tr.effects) {
        if (eff.onSuccessTargetState) {
          const succSafe = sanitizeNodeId(eff.onSuccessTargetState);
          const succEdge = `    ${toSafe} --> ${succSafe} : onSuccess (${eff.portId})`;
          if (!seenEdges.has(succEdge)) {
            seenEdges.add(succEdge);
            lines.push(succEdge);
          }
        }
        if (eff.onSuccessDecide) {
          for (const br of Object.values(eff.onSuccessDecide.branches)) {
            const succSafe = sanitizeNodeId(br.targetState);
            const succEdge = `    ${toSafe} --> ${succSafe} : onSuccess (${eff.portId} -> decide:${br.outcomeKey})`;
            if (!seenEdges.has(succEdge)) {
              seenEdges.add(succEdge);
              lines.push(succEdge);
            }
          }
        }
      }
    }

    if (node.final) {
      lines.push(`    ${fromSafe} --> [*]`);
    }
  }

  return lines.join("\n");
}

function buildHexagonTopology(skeleton: ApplicationSkeleton): string {
  const lines: string[] = ["flowchart LR"];
  const coreId = `CORE_${sanitizeNodeId(skeleton.moduleId)}`;
  lines.push(
    `    ${coreId}["SkeletonMachine (${skeleton.moduleId})"]`
  );

  if (skeleton.kind === "BackendModule") {
    for (const route of skeleton.adapterPlans.httpRoutes ?? []) {
      const rId = `IN_HTTP_${sanitizeNodeId(route.operationId)}`;
      lines.push(`    ${rId}["${route.method} ${route.pathTemplate}"] -->|"${route.operationId}"| ${coreId}`);
    }
    for (const ev of skeleton.adapterPlans.eventTriggers ?? []) {
      const eId = `IN_EVT_${sanitizeNodeId(ev.eventName)}`;
      lines.push(`    ${eId}["Event: ${ev.eventName}"] -->|"Saga Trigger"| ${coreId}`);
    }
    for (const [mId, tablePlan] of Object.entries(skeleton.adapterPlans.persistence ?? {})) {
      const tId = `OUT_DB_${sanitizeNodeId(tablePlan.table)}`;
      lines.push(`    ${coreId} -->|"1:1 + DB-Delta (${mId})"| ${tId}[("Table: ${tablePlan.table}")]`);
    }
    for (const port of skeleton.requiredCapabilities.effectPorts) {
      const pId = `OUT_EFF_${sanitizeNodeId(port)}`;
      lines.push(`    ${coreId} -->|"EffectOutPort"| ${pId}["${port}"]`);
    }
  } else {
    for (const r of skeleton.adapterPlans.urlRoutes ?? []) {
      const rId = `IN_URL_${sanitizeNodeId(r.pathTemplate)}`;
      lines.push(`    ${rId}["Route: ${r.pathTemplate}"] <-->|"${r.state}"| ${coreId}`);
    }
    const surfRoot = skeleton.adapterPlans.surfaces?.root.archetype ?? "Workspace";
    const ovCount = skeleton.adapterPlans.surfaces?.overlays.length ?? 0;
    lines.push(
      `    SURF["Surfaces: ${surfRoot} + ${ovCount} Dialogs"] <-->|"12-Slot / MCP"| ${coreId}`
    );
    for (const [portKey, call] of Object.entries(skeleton.adapterPlans.openapiCalls ?? {})) {
      const cId = `OUT_API_${sanitizeNodeId(portKey)}`;
      lines.push(`    ${coreId} -->|"${call.method} ${call.pathTemplate}"| ${cId}["${portKey}"]`);
    }
  }

  return lines.join("\n");
}
