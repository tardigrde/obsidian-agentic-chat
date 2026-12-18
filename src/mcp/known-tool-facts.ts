import { mcpToolPrefix, sanitizeToolPart } from "./tool-names";
import { filterMcpToolsByGlobs } from "./tool-filter";

export function localMcpToolName(serverId: string, remoteToolName: string): string {
  return `${mcpToolPrefix(serverId)}${sanitizeToolPart(remoteToolName)}`;
}

export function localMcpToolNames(serverId: string, remoteToolNames: readonly string[]): string[] {
  const usedNames = new Set<string>();
  return remoteToolNames.map((name) => nextLocalToolName(serverId, name, usedNames));
}

function nextLocalToolName(serverId: string, remoteToolName: string, usedNames: Set<string>): string {
  const base = localMcpToolName(serverId, remoteToolName);
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}_${index}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
  }
  const fallback = `${base}_${usedNames.size + 1}`;
  usedNames.add(fallback);
  return fallback;
}

/** Saved tools that the server's allow/deny globs still expose, in saved order. */
export function visibleMcpKnownTools<T extends { name: string }>(
  knownTools: readonly T[],
  enabledTools: readonly string[] = [],
  disabledTools: readonly string[] = [],
): T[] {
  return filterMcpToolsByGlobs([...knownTools], [...enabledTools], [...disabledTools]);
}

/** The local name and collision family one saved known tool gets from discovery naming. */
export interface McpKnownToolFacts {
  localName: string;
  remoteToolName?: string;
  collides: boolean;
  legacyLocalNames: string[];
}

function knownToolNames(
  serverId: string,
  knownTools: ReadonlyArray<{ name: string; localName?: string }>,
): { bases: string[]; names: string[] } {
  const computed = localMcpToolNames(serverId, knownTools.map((tool) => tool.name));
  const bases = knownTools.map((tool) => localMcpToolName(serverId, tool.name));
  const names = knownTools.map((tool, position) => tool.localName || computed[position] || bases[position] || "");
  return { bases, names };
}

function factsAtIndex(
  knownTools: ReadonlyArray<{ name: string; localName?: string }>,
  bases: readonly string[],
  names: readonly string[],
  index: number,
): McpKnownToolFacts {
  const tool = knownTools[index];
  const localName = names[index] || tool?.localName || (tool && bases[index]) || "";
  const base = bases[index] || localName;
  const legacyLocalNames = names.filter((_, position) => bases[position] === base);
  return {
    localName,
    remoteToolName: tool?.name,
    collides: legacyLocalNames.length > 1,
    legacyLocalNames: legacyLocalNames.length > 0 ? legacyLocalNames : [localName],
  };
}

/** Local-name facts by position, using the same collision suffixing as live discovery. */
export function mcpKnownToolFacts(
  serverId: string,
  knownTools: ReadonlyArray<{ name: string; localName?: string }>,
  index: number,
): McpKnownToolFacts {
  const { bases, names } = knownToolNames(serverId, knownTools);
  return factsAtIndex(knownTools, bases, names, index);
}

/** Find a saved known tool by its local name, returning the same facts the gate would use. */
export function mcpKnownToolFactsForLocalName(
  serverId: string,
  localName: string,
  knownTools: ReadonlyArray<{ name: string; localName?: string }>,
): McpKnownToolFacts | undefined {
  const { bases, names } = knownToolNames(serverId, knownTools);
  const index = names.indexOf(localName);
  return index >= 0 ? factsAtIndex(knownTools, bases, names, index) : undefined;
}
