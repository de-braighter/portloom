import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface Coord {
  groupId: string;
  artifactId: string;
  version?: string;
  scope?: string;
  optional?: boolean;
  type?: string;
}

interface ParsedPom {
  groupId?: string;
  artifactId?: string;
  version?: string;
  parent?: Coord;
  properties: Map<string, string>;
  managedDeps: Map<string, string>;
  deps: Coord[];
}

const DEFAULT_M2_REPO = join(homedir(), '.m2', 'repository');

function pomFilePath(repoRoot: string, groupId: string, artifactId: string, version: string): string {
  return join(repoRoot, ...groupId.split('.'), artifactId, version, `${artifactId}-${version}.pom`);
}

function jarFilePath(repoRoot: string, groupId: string, artifactId: string, version: string): string {
  return join(repoRoot, ...groupId.split('.'), artifactId, version, `${artifactId}-${version}.jar`);
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

function tagText(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`).exec(xml);
  return m?.[1]?.trim();
}

function extractBlock(xml: string, tag: string): string {
  const openToken = `<${tag}>`;
  const closeToken = `</${tag}>`;
  const start = xml.indexOf(openToken);
  if (start === -1) return '';
  let depth = 1;
  let pos = start + openToken.length;
  while (depth > 0 && pos < xml.length) {
    const nextOpen = xml.indexOf(openToken, pos);
    const nextClose = xml.indexOf(closeToken, pos);
    if (nextClose === -1) return '';
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth += 1;
      pos = nextOpen + openToken.length;
    } else {
      depth -= 1;
      if (depth === 0) {
        return xml.slice(start + openToken.length, nextClose);
      }
      pos = nextClose + closeToken.length;
    }
  }
  return '';
}

function extractTopLevelDependencies(xml: string): Coord[] {
  const withoutMgmt = xml.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '');
  const withoutProfiles = withoutMgmt.replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
  const withoutBuild = withoutProfiles.replace(/<build>[\s\S]*?<\/build>/g, '');
  const depsBlock = extractBlock(withoutBuild, 'dependencies');
  return parseDependencyEntries(depsBlock);
}

function parseDependencyEntries(block: string): Coord[] {
  const out: Coord[] = [];
  const regex = /<dependency>([\s\S]*?)<\/dependency>/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(block)) !== null) {
    const body = m[1]!;
    const groupId = tagText(body, 'groupId');
    const artifactId = tagText(body, 'artifactId');
    if (!groupId || !artifactId) continue;
    const version = tagText(body, 'version');
    const scope = tagText(body, 'scope');
    const type = tagText(body, 'type');
    const optional = tagText(body, 'optional') === 'true';
    out.push({ groupId, artifactId, version, scope, optional, type });
  }
  return out;
}

function parseProperties(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  const withoutProfiles = xml.replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
  const propsBlock = extractBlock(withoutProfiles, 'properties');
  const regex = /<([a-zA-Z0-9._-]+)>\s*([^<]*?)\s*<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(propsBlock)) !== null) {
    map.set(m[1]!, m[2]!.trim());
  }
  return map;
}

function parsePom(xmlRaw: string): ParsedPom {
  const xml = stripXmlComments(xmlRaw);
  const parentMatch = /<parent>([\s\S]*?)<\/parent>/.exec(xml);
  const parentBody = parentMatch?.[1];
  const parent = parentBody
    ? {
        groupId: tagText(parentBody, 'groupId') ?? '',
        artifactId: tagText(parentBody, 'artifactId') ?? '',
        version: tagText(parentBody, 'version'),
      }
    : undefined;

  const headerXml = xml
    .replace(/<parent>[\s\S]*?<\/parent>/g, '')
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, '');

  const mgmtBlock = extractBlock(xml, 'dependencyManagement');
  const managedRaw = parseDependencyEntries(extractBlock(mgmtBlock, 'dependencies'));
  const managedDeps = new Map<string, string>();
  for (const d of managedRaw) {
    if (d.version && d.type !== 'pom') {
      managedDeps.set(`${d.groupId}:${d.artifactId}`, d.version);
    } else if (d.version && d.type === 'pom' && d.scope === 'import') {
      managedDeps.set(`__IMPORT__:${d.groupId}:${d.artifactId}`, d.version);
    }
  }

  return {
    groupId: tagText(headerXml, 'groupId') ?? parent?.groupId,
    artifactId: tagText(headerXml, 'artifactId'),
    version: tagText(headerXml, 'version') ?? parent?.version,
    parent: parent && parent.groupId && parent.artifactId ? parent : undefined,
    properties: parseProperties(xml),
    managedDeps,
    deps: extractTopLevelDependencies(xml),
  };
}

function resolveProp(raw: string, props: Map<string, string>, depth = 0): string {
  if (depth > 8 || !raw.includes('${')) return raw;
  return raw.replace(/\$\{([^}]+)\}/g, (_m, key: string) => {
    const val = props.get(key);
    return val !== undefined ? resolveProp(val, props, depth + 1) : _m;
  });
}

function loadPomEffective(
  repoRoot: string,
  groupId: string,
  artifactId: string,
  version: string,
  pomCache: Map<string, { props: Map<string, string>; managed: Map<string, string>; deps: Coord[] }>,
): { props: Map<string, string>; managed: Map<string, string>; deps: Coord[] } {
  const key = `${groupId}:${artifactId}:${version}`;
  const cached = pomCache.get(key);
  if (cached) return cached;

  const pPath = pomFilePath(repoRoot, groupId, artifactId, version);
  if (!existsSync(pPath)) {
    const empty = { props: new Map<string, string>(), managed: new Map<string, string>(), deps: [] as Coord[] };
    pomCache.set(key, empty);
    return empty;
  }

  const parsed = parsePom(readFileSync(pPath, 'utf8'));
  const props = new Map<string, string>();
  const managed = new Map<string, string>();

  if (parsed.parent?.version) {
    const parentEff = loadPomEffective(repoRoot, parsed.parent.groupId, parsed.parent.artifactId, parsed.parent.version, pomCache);
    for (const [k, v] of parentEff.props) props.set(k, v);
    for (const [k, v] of parentEff.managed) managed.set(k, v);
  }

  for (const [k, v] of parsed.properties) props.set(k, v);
  props.set('project.groupId', parsed.groupId ?? groupId);
  props.set('project.artifactId', parsed.artifactId ?? artifactId);
  props.set('project.version', parsed.version ?? version);
  props.set('pom.version', parsed.version ?? version);

  // Resolve BOM imports
  for (const [k, v] of parsed.managedDeps) {
    if (k.startsWith('__IMPORT__:')) {
      const [, impGroup, impArtifact] = k.split(':');
      const impVer = resolveProp(v, props);
      if (impGroup && impArtifact && impVer && !impVer.includes('${')) {
        const bom = loadPomEffective(repoRoot, impGroup, impArtifact, impVer, pomCache);
        for (const [bk, bv] of bom.props) {
          if (!props.has(bk)) props.set(bk, bv);
        }
        for (const [bk, bv] of bom.managed) {
          if (!managed.has(bk)) managed.set(bk, bv);
        }
      }
    }
  }
  for (const [k, v] of parsed.managedDeps) {
    if (!k.startsWith('__IMPORT__:')) {
      managed.set(k, resolveProp(v, props));
    }
  }

  const resolvedDeps = parsed.deps.map((d) => ({
    ...d,
    groupId: resolveProp(d.groupId, props),
    artifactId: resolveProp(d.artifactId, props),
    version: d.version ? resolveProp(d.version, props) : undefined,
  }));

  const eff = { props, managed, deps: resolvedDeps };
  pomCache.set(key, eff);
  return eff;
}

/**
 * Resolves the third-party runtime JAR classpath directly from ~/.m2/repository
 * for portloom-example-orders without invoking Maven (zero memory overhead, offline, read-only).
 */
export function resolveOrdersRuntimeJarsFromM2(repoRoot = DEFAULT_M2_REPO): string[] {
  const pomCache = new Map<string, { props: Map<string, string>; managed: Map<string, string>; deps: Coord[] }>();
  const bom = loadPomEffective(repoRoot, 'org.springframework.boot', 'spring-boot-dependencies', '3.4.5', pomCache);
  const globalManaged = new Map<string, string>(bom.managed);
  globalManaged.set('com.networknt:json-schema-validator', '1.5.6');

  const roots: Coord[] = [
    { groupId: 'org.springframework.boot', artifactId: 'spring-boot-starter-web', version: '3.4.5' },
    { groupId: 'org.springframework.boot', artifactId: 'spring-boot-starter-jdbc', version: '3.4.5' },
    { groupId: 'com.fasterxml.jackson.datatype', artifactId: 'jackson-datatype-jsr310' },
    { groupId: 'com.fasterxml.jackson.dataformat', artifactId: 'jackson-dataformat-yaml' },
    { groupId: 'com.networknt', artifactId: 'json-schema-validator', version: '1.5.6' },
    { groupId: 'com.h2database', artifactId: 'h2' },
  ];

  const resolvedVersions = new Map<string, string>();
  const visited = new Set<string>();
  const queue: Coord[] = [...roots];

  while (queue.length > 0) {
    const dep = queue.shift()!;
    if (dep.optional) continue;
    if (dep.scope && dep.scope !== 'compile' && dep.scope !== 'runtime') continue;
    if (dep.type && dep.type !== 'jar') continue;

    const ga = `${dep.groupId}:${dep.artifactId}`;
    // Maven BOM dependencyManagement takes precedence over transitive dependency versions.
    const ver = globalManaged.get(ga) ?? (dep.version && !dep.version.includes('${') ? dep.version : undefined);
    if (!ver || ver.includes('${')) continue;
    if (visited.has(ga)) continue;
    visited.add(ga);
    resolvedVersions.set(ga, ver);

    const eff = loadPomEffective(repoRoot, dep.groupId, dep.artifactId, ver, pomCache);
    for (const child of eff.deps) {
      if (child.optional) continue;
      if (child.scope && child.scope !== 'compile' && child.scope !== 'runtime') continue;
      if (child.type && child.type !== 'jar') continue;
      const childGa = `${child.groupId}:${child.artifactId}`;
      if (visited.has(childGa)) continue;
      const childVer =
        globalManaged.get(childGa) ??
        eff.managed.get(childGa) ??
        (child.version && !child.version.includes('${') ? child.version : undefined);
      if (childVer && !childVer.includes('${')) {
        queue.push({ ...child, version: childVer });
      }
    }
  }

  const jars: string[] = [];
  for (const [ga, ver] of resolvedVersions) {
    const [groupId, artifactId] = ga.split(':');
    if (!groupId || !artifactId) continue;
    const jPath = jarFilePath(repoRoot, groupId, artifactId, ver);
    if (existsSync(jPath)) {
      jars.push(jPath);
    }
  }
  return jars;
}
