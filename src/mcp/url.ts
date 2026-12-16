/** URL identity for MCP servers: one rule for "the same server", used by the settings edit, the reconcile, and the runtime resolve. */

export function mcpCredentialResourceChanged(previousUrl: string, nextUrl: string): boolean {
  const previous = mcpCredentialResourceState(previousUrl);
  const next = mcpCredentialResourceState(nextUrl);
  if (previous.kind === "placeholder" && next.kind === "resource") return false;
  if (previous.kind === "resource" && next.kind === "resource") return previous.value !== next.value;
  return previous.kind !== next.kind;
}

export function mcpCredentialResourceState(value: string): { kind: "placeholder" | "invalid" | "resource"; value?: string } {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "https://") return { kind: "placeholder" };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return { kind: "invalid" };
    parsed.hash = "";
    parsed.search = "";
    if (parsed.pathname === "/") parsed.pathname = "";
    return { kind: "resource", value: parsed.toString().replace(/\/$/, "") };
  } catch {
    return { kind: "invalid" };
  }
}
