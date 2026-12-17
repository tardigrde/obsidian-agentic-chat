import { localMcpToolName, localMcpToolNames } from "./tools";

/** The local name and collision family one saved known tool gets from discovery naming. */
export interface McpKnownToolFacts {
  localName: string;
  remoteToolName?: string;
  collides: boolean;
  legacyLocalNames: string[];
}

/** Local-name facts by position, using the same collision suffixing as live discovery. */
export function mcpKnownToolFacts(
  serverId: string,
  knownTools: ReadonlyArray<{ name: string; localName?: string }>,
  index: number,
): McpKnownToolFacts {
  const computed = localMcpToolNames(serverId, knownTools.map((tool) => tool.name));
  const bases = knownTools.map((tool) => localMcpToolName(serverId, tool.name));
  const names = knownTools.map((tool, position) => tool.localName || computed[position] || localMcpToolName(serverId, tool.name));
  const tool = knownTools[index];
  const localName = names[index] || tool?.localName || (tool ? localMcpToolName(serverId, tool.name) : "");
  const base = bases[index] || localName;
  const legacyLocalNames = names.filter((_, position) => bases[position] === base);
  return {
    localName,
    remoteToolName: tool?.name,
    collides: legacyLocalNames.length > 1,
    legacyLocalNames: legacyLocalNames.length > 0 ? legacyLocalNames : [localName],
  };
}

/** Find a saved known tool by its local name, returning the same facts the gate would use. */
export function mcpKnownToolFactsForLocalName(
  serverId: string,
  localName: string,
  knownTools: ReadonlyArray<{ name: string; localName?: string }>,
): McpKnownToolFacts | undefined {
  const computed = localMcpToolNames(serverId, knownTools.map((tool) => tool.name));
  const names = knownTools.map((tool, position) => tool.localName || computed[position] || localMcpToolName(serverId, tool.name));
  const index = names.indexOf(localName);
  return index >= 0 ? mcpKnownToolFacts(serverId, knownTools, index) : undefined;
}
