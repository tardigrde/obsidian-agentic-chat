import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { untrustedToolResult } from "./result";

export const DIAGNOSTICS_TOOL_NAME = "diagnostics";

const DiagnosticsParameters = Type.Object({});

/** The report lists every server and plugin; a very large setup is cut, not sent whole. */
const MAX_REPORT_CHARS = 20_000;

/**
 * The `diagnostics` tool: what `/doctor` shows the user, for the model.
 * Read-only and deferred. Server names and error texts come from other
 * systems, so the report is marked untrusted.
 */
export function createDiagnosticsTool(report: () => string): AgentTool<typeof DiagnosticsParameters> {
  return {
    name: DIAGNOSTICS_TOOL_NAME,
    label: "Diagnostics",
    description:
      "Check this chat plugin's own state: MCP errors, API key, agent plugins, cost. " +
      "Lists each problem with its fix, the same as the user's /doctor command. Use it when a tool, a server, or a skill fails or is missing. Read-only.",
    parameters: DiagnosticsParameters,
    execute: async () => untrustedToolResult(report(), {}, DIAGNOSTICS_TOOL_NAME, MAX_REPORT_CHARS),
  };
}
