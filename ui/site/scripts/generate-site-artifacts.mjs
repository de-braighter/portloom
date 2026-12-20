import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const SITE_ROOT = resolve(__dirname, '..');
const SCHEMAS_SRC_DIR = resolve(SITE_ROOT, '../../schemas/v1');
const SCHEMAS_OUT_DIR = resolve(SITE_ROOT, 'public/schemas/v1');
const CONTENT_DIR = resolve(SITE_ROOT, 'contracts/content');
const PUBLIC_DIR = resolve(SITE_ROOT, 'public');
const CANONICAL_ORIGIN = 'https://portloom.de-braighter.cloud';

const SCHEMA_SPECS = [
  {
    file: 'x-portloom.schema.json',
    label: 'Backend Extension (`x-portloom` v1.0)',
    anchor: 'x-portloom-schema',
    summary: 'OpenAPI 3.1 extension defining Projections, AdapterBindings, Flows, and Triggers.',
  },
  {
    file: 'ui-portloom.schema.json',
    label: 'Consumer & UI Manifest (`ui.portloom.yaml` v1.0)',
    anchor: 'ui-portloom-schema',
    summary: 'Framework-neutral UI metamodel defining FieldHints, Pages, 4 Block kinds, Reactions, and Workspaces.',
  },
  {
    file: 'e2e-portloom.schema.json',
    label: 'API E2E Witness Manifest (`e2e.portloom.yaml` v1.0)',
    anchor: 'e2e-portloom-schema',
    summary: 'Black-box API verification manifest defining Actors, Fixtures, Witnesses, and Scenarios.',
  },
  {
    file: 'ui-e2e-portloom.schema.json',
    label: 'UI & Full-Stack E2E Manifest (`ui-e2e.portloom.yaml` v1.0)',
    anchor: 'ui-e2e-portloom-schema',
    summary: 'Browser verification manifest defining UI Actors, Fixtures, Operation/Hook Witnesses, and Journeys.',
  },
  {
    file: 'resource-profile.schema.json',
    label: 'Resource Profile (authoring macro v1.0)',
    anchor: 'resource-profile-schema',
    summary: 'Compact authoring profile compiled into the existing OpenAPI backend and UI contracts.',
  },
];

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function formatRef(ref) {
  if (typeof ref !== 'string') return '';
  if (ref.startsWith('#/$defs/')) {
    return `\`${ref.slice('#/$defs/'.length)}\``;
  }
  return `\`${ref}\``;
}

function resolveLocalRefName(ref) {
  if (typeof ref === 'string' && ref.startsWith('#/$defs/')) {
    return ref.slice('#/$defs/'.length);
  }
  return null;
}

function describeType(schema) {
  if (!schema || typeof schema !== 'object') return 'any';
  if (schema.$ref) return formatRef(schema.$ref);
  if (schema.const !== undefined) return `const \`${JSON.stringify(schema.const)}\``;
  if (Array.isArray(schema.enum)) {
    return `enum (${schema.enum.map((v) => `\`${v}\``).join(', ')})`;
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf
      .map((s) => (s.required && !s.type && !s.$ref ? `requires(${s.required.join('+')})` : describeType(s)))
      .join(' | ');
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf
      .map((s) => (s.required && !s.type && !s.$ref ? `variant(${s.required.join('+')})` : describeType(s)))
      .join(' | ');
  }
  if (schema.type === 'array') {
    const itemType = schema.items ? describeType(schema.items) : 'any';
    return `array<${itemType}>`;
  }
  if (Array.isArray(schema.type)) {
    return schema.type.join(' | ');
  }
  if (schema.type === 'object') {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      if (schema.additionalProperties.properties) {
        const keys = Object.keys(schema.additionalProperties.properties);
        const preview = keys.slice(0, 4).map((k) => `\`${k}\``).join(', ') + (keys.length > 4 ? ', …' : '');
        return `map<string, object (${preview})>`;
      }
      return `map<string, ${describeType(schema.additionalProperties)}>`;
    }
    if (schema.patternProperties && typeof schema.patternProperties === 'object') {
      const entries = Object.entries(schema.patternProperties).map(
        ([pat, sub]) => `/${pat}/ → ${describeType(sub)}`,
      );
      return `object (${entries.join(', ')})`;
    }
    return 'object';
  }
  return schema.type ?? 'any';
}

function describeConstraints(schema) {
  if (!schema || typeof schema !== 'object') return '—';
  const parts = [];
  if (schema.format) parts.push(`format: \`${schema.format}\``);
  if (schema.pattern) parts.push(`pattern: \`${schema.pattern}\``);
  if (schema.default !== undefined) parts.push(`default: \`${JSON.stringify(schema.default)}\``);
  if (schema.minimum !== undefined) parts.push(`min: ${schema.minimum}`);
  if (schema.maximum !== undefined) parts.push(`max: ${schema.maximum}`);
  if (schema.minLength !== undefined) parts.push(`minLen: ${schema.minLength}`);
  if (schema.maxLength !== undefined) parts.push(`maxLen: ${schema.maxLength}`);
  if (schema.minItems !== undefined) parts.push(`minItems: ${schema.minItems}`);
  if (schema.minProperties !== undefined) parts.push(`minProps: ${schema.minProperties}`);
  if (schema.uniqueItems) parts.push('uniqueItems');
  if (schema.additionalProperties === false) parts.push('strict');
  if (Array.isArray(schema.required) && schema.required.length > 0 && schema.type === 'object') {
    parts.push(`req: ${schema.required.map((r) => `\`${r}\``).join(', ')}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '—';
}

function describeCombinators(schema) {
  const notes = [];
  if (Array.isArray(schema.oneOf) && schema.oneOf.every((s) => Array.isArray(s.required) || s.not)) {
    const branches = schema.oneOf.map((branch) => {
      const req = Array.isArray(branch.required) ? branch.required.join(' + ') : 'variant';
      return `\`${req}\``;
    });
    notes.push(`**Exactly one of:** ${branches.join(', ')}`);
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.every((s) => Array.isArray(s.required))) {
    const branches = schema.anyOf.map((branch) => `\`${branch.required.join(' + ')}\``);
    notes.push(`**At least one of:** ${branches.join(', ')}`);
  }
  if (schema.not && Array.isArray(schema.not.required)) {
    notes.push(`**Mutually exclusive:** ${schema.not.required.map((k) => `\`${k}\``).join(', ')}`);
  }
  if (Array.isArray(schema.allOf)) {
    for (const rule of schema.allOf) {
      if (rule.if && rule.then) {
        const ifDesc = rule.if.properties
          ? Object.entries(rule.if.properties)
              .map(([k, v]) => `${k}=${JSON.stringify(v.const ?? v)}`)
              .join(', ')
          : (rule.if.required ?? []).join(', ');
        const thenReq = (rule.then.required ?? []).join(', ');
        const thenAny = Array.isArray(rule.then.anyOf)
          ? rule.then.anyOf.map((b) => (b.required ?? []).join('+')).join(' or ')
          : '';
        notes.push(
          `**Conditional:** when \`${ifDesc}\`, requires \`${thenReq || thenAny}\``,
        );
      }
    }
  }
  return notes;
}

function renderObjectPropertiesTable(schema) {
  const lines = [];
  const props = schema.properties ?? {};
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const propEntries = Object.entries(props);
  if (propEntries.length === 0) {
    return lines;
  }
  lines.push('| Property | Type | Required | Constraints / Default | Description |');
  lines.push('| :--- | :--- | :--- | :--- | :--- |');
  for (const [name, propSchema] of propEntries) {
    const isReq = requiredSet.has(name) ? '**yes**' : 'no';
    const desc = propSchema.description ? escapeCell(propSchema.description) : '—';
    lines.push(
      `| \`${escapeCell(name)}\` | ${escapeCell(describeType(propSchema))} | ${isReq} | ${escapeCell(describeConstraints(propSchema))} | ${desc} |`,
    );
  }
  lines.push('');
  return lines;
}

function renderNestedObjectSections(prefix, schema, defs = {}, visitedRefs = new Set(), depth = 0) {
  if (depth > 3 || !schema || typeof schema !== 'object') {
    return [];
  }
  const out = [];
  const props = schema.properties ?? {};
  for (const [propName, propSchema] of Object.entries(props)) {
    if (!propSchema || typeof propSchema !== 'object') continue;
    const pathLabel = prefix ? `${prefix}.${propName}` : propName;

    if (propSchema.type === 'object' && propSchema.properties) {
      out.push(`#### \`${pathLabel}\``);
      out.push('');
      if (propSchema.description) {
        out.push(propSchema.description);
        out.push('');
      }
      out.push(...renderObjectPropertiesTable(propSchema));
      out.push(...describeCombinators(propSchema).map((n) => `> ${n}\n`));
      out.push(...renderNestedObjectSections(pathLabel, propSchema, defs, visitedRefs, depth + 1));
    } else if (
      propSchema.type === 'array' &&
      propSchema.items &&
      propSchema.items.type === 'object' &&
      propSchema.items.properties
    ) {
      out.push(`#### \`${pathLabel}[]\``);
      out.push('');
      if (propSchema.description) {
        out.push(propSchema.description);
        out.push('');
      }
      out.push(...renderObjectPropertiesTable(propSchema.items));
      out.push(...describeCombinators(propSchema.items).map((n) => `> ${n}\n`));
      out.push(...renderNestedObjectSections(`${pathLabel}[]`, propSchema.items, defs, visitedRefs, depth + 1));
    } else if (
      propSchema.type === 'object' &&
      propSchema.additionalProperties &&
      typeof propSchema.additionalProperties === 'object'
    ) {
      const addProps = propSchema.additionalProperties;
      if (addProps.properties) {
        out.push(`#### \`${pathLabel}.<key>\``);
        out.push('');
        if (propSchema.description) {
          out.push(propSchema.description);
          out.push('');
        }
        out.push(...renderObjectPropertiesTable(addProps));
        out.push(...describeCombinators(addProps).map((n) => `> ${n}\n`));
        out.push(...renderNestedObjectSections(`${pathLabel}.<key>`, addProps, defs, visitedRefs, depth + 1));
      } else if (addProps.$ref) {
        const refName = resolveLocalRefName(addProps.$ref);
        const refSchema = refName ? defs[refName] : null;
        if (refName && refSchema && refSchema.properties && !visitedRefs.has(refName)) {
          out.push(`#### \`${pathLabel}.<key>\` (\`${refName}\`)`);
          out.push('');
          if (propSchema.description) {
            out.push(propSchema.description);
            out.push('');
          }
          out.push(...renderObjectPropertiesTable(refSchema));
          out.push(...describeCombinators(refSchema).map((n) => `> ${n}\n`));
        } else if (
          refName &&
          refSchema &&
          refSchema.type === 'object' &&
          refSchema.additionalProperties &&
          typeof refSchema.additionalProperties === 'object'
        ) {
          const innerRef = resolveLocalRefName(refSchema.additionalProperties.$ref);
          const innerSchema = innerRef ? defs[innerRef] : null;
          if (innerRef && innerSchema && innerSchema.properties && !visitedRefs.has(innerRef)) {
            out.push(`#### \`${pathLabel}.<key>.<subKey>\` (\`${innerRef}\`)`);
            out.push('');
            out.push(...renderObjectPropertiesTable(innerSchema));
          }
        }
      } else if (
        addProps.type === 'object' &&
        addProps.additionalProperties &&
        typeof addProps.additionalProperties === 'object'
      ) {
        const nestedAdd = addProps.additionalProperties;
        const innerRef = resolveLocalRefName(nestedAdd.$ref);
        const innerSchema = innerRef ? defs[innerRef] : nestedAdd.properties ? nestedAdd : null;
        if (innerSchema && innerSchema.properties && (!innerRef || !visitedRefs.has(innerRef))) {
          const suffix = innerRef ? ` (\`${innerRef}\`)` : '';
          out.push(`#### \`${pathLabel}.<key>.<subKey>\`${suffix}`);
          out.push('');
          out.push(...renderObjectPropertiesTable(innerSchema));
        }
      }
    } else if (
      propSchema.type === 'object' &&
      propSchema.patternProperties &&
      typeof propSchema.patternProperties === 'object'
    ) {
      for (const [pat, patSchema] of Object.entries(propSchema.patternProperties)) {
        if (!patSchema || typeof patSchema !== 'object') continue;
        if (patSchema.properties) {
          out.push(`#### \`${pathLabel}.<key>\` (\`/${pat}/\`)`);
          out.push('');
          out.push(...renderObjectPropertiesTable(patSchema));
          out.push(...describeCombinators(patSchema).map((n) => `> ${n}\n`));
          out.push(...renderNestedObjectSections(`${pathLabel}.<key>`, patSchema, defs, visitedRefs, depth + 1));
        } else if (patSchema.$ref) {
          const refName = resolveLocalRefName(patSchema.$ref);
          const refSchema = refName ? defs[refName] : null;
          if (refName && refSchema && refSchema.properties && !visitedRefs.has(refName)) {
            out.push(`#### \`${pathLabel}.<key>\` (\`${refName}\`, \`/${pat}/\`)`);
            out.push('');
            out.push(...renderObjectPropertiesTable(refSchema));
          }
        }
      }
    }
  }
  return out;
}

function renderSchemaMarkdown(spec, schema) {
  const canonicalUrl = `${CANONICAL_ORIGIN}/schemas/v1/${spec.file}`;
  const defs = schema.$defs ?? {};
  const defEntries = Object.entries(defs);
  const lines = [];

  lines.push(`## ${spec.label}`);
  lines.push('');
  lines.push(`**Canonical URL:** [\`${canonicalUrl}\`](${canonicalUrl})  `);
  lines.push(`**Draft:** \`JSON Schema Draft 2020-12\` · **Required root keys:** ${(schema.required ?? []).map((k) => `\`${k}\``).join(', ')} · **Definitions:** ${defEntries.length} \`$defs\``);
  lines.push('');
  if (schema.description) {
    lines.push(`> ${schema.description}`);
    lines.push('');
  }

  lines.push('### Root Properties');
  lines.push('');
  lines.push(...renderObjectPropertiesTable(schema));
  for (const note of describeCombinators(schema)) {
    lines.push(`> ${note}`);
    lines.push('');
  }
  lines.push(...renderNestedObjectSections('', schema, defs, new Set(), 0));

  lines.push(`### Type Definitions (\`$defs\`)`);
  lines.push('');
  lines.push('| Definition | Base Type | Summary |');
  lines.push('| :--- | :--- | :--- |');
  for (const [defName, defSchema] of defEntries) {
    const summary = defSchema.description
      ? escapeCell(defSchema.description)
      : escapeCell(describeConstraints(defSchema));
    lines.push(`| \`${defName}\` | ${escapeCell(describeType(defSchema))} | ${summary} |`);
  }
  lines.push('');

  for (const [defName, defSchema] of defEntries) {
    lines.push(`### \`${defName}\``);
    lines.push('');
    if (defSchema.description) {
      lines.push(defSchema.description);
      lines.push('');
    }
    if (defSchema.properties) {
      lines.push(...renderObjectPropertiesTable(defSchema));
      lines.push(...renderNestedObjectSections(defName, defSchema, defs, new Set([defName]), 0));
    } else {
      lines.push(`- **Type:** ${describeType(defSchema)}`);
      lines.push(`- **Constraints:** ${describeConstraints(defSchema)}`);
      lines.push('');
    }
    for (const note of describeCombinators(defSchema)) {
      lines.push(`> ${note}`);
      lines.push('');
    }
  }

  lines.push('---');
  lines.push('');
  return lines.join('\n');
}

function buildReferenceMarkdown(loadedSchemas) {
  const lines = [];
  lines.push('> Auto-generated from the four canonical contracts and resource-profile authoring schema in `schemas/v1/` before every build.');
  lines.push('');
  lines.push('## Schema Catalog');
  lines.push('');
  lines.push('| Specification | Schema File | `$defs` | Required Root Keys | Purpose |');
  lines.push('| :--- | :--- | :--- | :--- | :--- |');
  for (const { spec, schema } of loadedSchemas) {
    const url = `/schemas/v1/${spec.file}`;
    const defCount = Object.keys(schema.$defs ?? {}).length;
    const req = (schema.required ?? []).map((r) => `\`${r}\``).join(', ');
    lines.push(`| ${spec.label} | [\`${spec.file}\`](${url}) | ${defCount} | ${req} | ${escapeCell(spec.summary)} |`);
  }
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const { spec, schema } of loadedSchemas) {
    lines.push(renderSchemaMarkdown(spec, schema));
  }

  return `${lines.join('\n').trim()}\n`;
}

function buildLlmsTxt(loadedSchemas) {
  const schemaLinks = loadedSchemas
    .map(
      ({ spec }) =>
        `- [${spec.file}](${CANONICAL_ORIGIN}/schemas/v1/${spec.file}): ${spec.summary}`,
    )
    .join('\n');

  return `# Portloom

> Declare topology. Write only the delta. One OpenAPI 3.1 contract, 4 core backend primitives (+ context, upstreams & channels), 4 core UI primitives (+ shells & navigation), and zero generated controller/repository boilerplate. An open architecture project by de-braighter (https://de-braighter.cloud) · Repository: https://github.com/de-braighter/portloom · License: Apache-2.0.

Portloom is a language-neutral, driver-neutral, framework-neutral contract-first architecture governed by four strict runtime and verification JSON Schema Draft 2020-12 contracts. The resource profile is an authoring macro compiled into existing backend and UI contracts. Verified across a 5x7 polyglot cross-matrix (35/35 PASS) and an Olympic Polyglot Relay where all 5 backend processes run concurrently against one shared H2 database speaking the PostgreSQL wire protocol (PgServer) and JDBC: Rust (axum + tokio), Go 1.26, Python 3.13+, Node.js 24 / TypeScript, and Java 21 / Spring Boot 3 backends paired with Angular 19, React 19, Vue 3, a browser-free Windows Native Win32 (HWND) desktop binary, an ANSI/SSH Terminal TUI (orders-tui), and a Headless MCP AI-Agent client — all passing the exact same unchanged black-box E2E contracts.

## Full Single-URL Reference for AI Agents

- [llms-full.txt](${CANONICAL_ORIGIN}/llms-full.txt): Complete handbook including manifesto, 5-minute quickstart, 4+4+Witness primitives, polyglot runtimes, working YAML examples, and normative schema reference.

## Documentation Pages

- [Showroom](${CANONICAL_ORIGIN}/): Architecture overview, 5x7 polyglot proof matrix (35/35 PASS), and contract compression benchmarks.
- [Live YAML Playground](${CANONICAL_ORIGIN}/playground): Interactive zero-backend YAML validation, live rendered preview, state-machine topology, and synthesized E2E matrix.
- [Manifesto](${CANONICAL_ORIGIN}/manifesto): Why AI doesn't need faster shovels — it needs compressed architecture.
- [5-Minute Quickstart](${CANONICAL_ORIGIN}/docs/quickstart): Empty project to OpenAPI + x-portloom, pure hooks, ui.portloom.yaml, and e2e.portloom.yaml.
- [4+4+Witness Primitives](${CANONICAL_ORIGIN}/docs/primitives): Complete breakdown of Projection, AdapterBinding, Flow, Triggers, FieldHint, PageDefinition, Block, Reaction, supporting container keys, and macro desugaring.
- [Polyglot Runtimes & Skinning](${CANONICAL_ORIGIN}/docs/stacks): The 5x7 Polyglot Cross-Matrix (35/35 PASS across Rust, Go, Python, Node.js, Java 21 x Angular 19, React 19, Vue 3, Native Win32 HWND, Terminal TUI, Headless MCP AI-Agent), Olympic Relay, WIDGET_KIT, and the semantic data-pl-* DOM contract.
- [Normative Schema Reference](${CANONICAL_ORIGIN}/docs/reference): Auto-generated reference of the canonical contracts and resource-profile authoring schema.
- [Contact Us](${CANONICAL_ORIGIN}/contact): Open architecture community channels, GitHub issues, and dogfooded Portloom feedback form.

## Canonical JSON Schemas (Draft 2020-12)

${schemaLinks}
`;
}

function buildLlmsFullTxt(loadedSchemas, referenceMd) {
  const manifestoMd = readFileSync(resolve(CONTENT_DIR, 'manifesto.md'), 'utf8');
  const quickstartMd = readFileSync(resolve(CONTENT_DIR, 'quickstart.md'), 'utf8');
  const primitivesMd = readFileSync(resolve(CONTENT_DIR, 'primitives.md'), 'utf8');
  const stacksMd = readFileSync(resolve(CONTENT_DIR, 'stacks.md'), 'utf8');

  const compactSchemas = loadedSchemas
    .map(
      ({ spec, canonicalSchema }) =>
        `### ${spec.file}\nCanonical URL: ${CANONICAL_ORIGIN}/schemas/v1/${spec.file}\n\n\`\`\`json\n${JSON.stringify(canonicalSchema, null, 2)}\n\`\`\``,
    )
    .join('\n\n');

  return `# Portloom — Complete AI Agent Architecture Handbook (v1.0)

> Declare topology. Write only the delta. One OpenAPI 3.1 contract · 4 core backend primitives · 4 core UI primitives · Zero generated controller/repository boilerplate.
> An open architecture project by de-braighter (https://de-braighter.cloud) · Repository: https://github.com/de-braighter/portloom · License: Apache-2.0
> Canonical site: ${CANONICAL_ORIGIN}

---

# Part 1 — Manifesto

${manifestoMd.trim()}

---

# Part 2 — 5-Minute Quickstart

${quickstartMd.trim()}

---

# Part 3 — The 4+4+Witness Architecture

${primitivesMd.trim()}

---

# Part 4 — Polyglot Runtimes & UI Skinning

${stacksMd.trim()}

---

# Part 5 — Normative Schema Reference (Summary Tables)

${referenceMd.trim()}

---

# Part 6 — Canonical JSON Schemas (Draft 2020-12)

${compactSchemas}
`;
}

function main() {
  mkdirSync(SCHEMAS_OUT_DIR, { recursive: true });
  mkdirSync(CONTENT_DIR, { recursive: true });
  mkdirSync(PUBLIC_DIR, { recursive: true });

  const loadedSchemas = SCHEMA_SPECS.map((spec) => {
    const srcPath = resolve(SCHEMAS_SRC_DIR, spec.file);
    const raw = readFileSync(srcPath, 'utf8');
    const schema = JSON.parse(raw);
    const canonicalSchema = {
      ...schema,
      $id: `${CANONICAL_ORIGIN}/schemas/v1/${spec.file}`,
    };
    const formattedJson = `${JSON.stringify(canonicalSchema, null, 2)}\n`;
    if (raw !== formattedJson) {
      writeFileSync(srcPath, formattedJson, 'utf8');
    }
    writeFileSync(resolve(SCHEMAS_OUT_DIR, spec.file), formattedJson, 'utf8');
    return { spec, schema: canonicalSchema, canonicalSchema };
  });

  const referenceMd = buildReferenceMarkdown(loadedSchemas);
  writeFileSync(resolve(CONTENT_DIR, 'reference.md'), referenceMd, 'utf8');

  const llmsTxt = buildLlmsTxt(loadedSchemas);
  writeFileSync(resolve(PUBLIC_DIR, 'llms.txt'), llmsTxt, 'utf8');

  const llmsFullTxt = buildLlmsFullTxt(loadedSchemas, referenceMd);
  writeFileSync(resolve(PUBLIC_DIR, 'llms-full.txt'), llmsFullTxt, 'utf8');

  console.log(
    `Generated reference.md, llms.txt, llms-full.txt, and ${loadedSchemas.length} byte-identical canonical schemas in ${SCHEMAS_OUT_DIR}`,
  );
}

main();
