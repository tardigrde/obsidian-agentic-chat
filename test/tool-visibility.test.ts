import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import type { ApprovalAuditInput } from "../src/agent/action-audit-log";
import type { ApprovalPolicy } from "../src/agent/approval";
import { isToolDenied } from "../src/agent/approval-policy";
import type { AgentMode } from "../src/agent/modes";
import type { AgentRole } from "../src/agent/subagents";
import { AgentToolCallController } from "../src/agent/tool-call-controller";
import { createMcpServerState } from "../src/mcp/settings";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../src/settings-schema";
import { SubagentRegistry } from "../src/tools/subagent-tool";

/**
 * A denied tool is hidden from the model (#541). The tool list and the
 * call-time gate must agree on "denied", or a hidden tool would have run, or a
 * listed tool would always be blocked.
 */

const EXPLORER: AgentRole = { name: "explorer", description: "Read-only explorer", systemPrompt: "", toolAllowlist: ["read"] };

interface Setup {
  mode: AgentMode;
  mutating: ApprovalPolicy;
  perTool?: ApprovalPolicy;
  server?: ApprovalPolicy;
}

function settingsFor(tool: string, setup: Setup): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    approval: { mutating: setup.mutating, perTool: setup.perTool ? { [tool]: setup.perTool } : {} },
    plugins: {
      ...DEFAULT_SETTINGS.plugins,
      mcpState: setup.server ? { docs: createMcpServerState("docs", { enabled: true, approval: setup.server }) } : {},
    },
  };
}

describe("isToolDenied", () => {
  const cases: Array<[string, string, Setup, boolean]> = [
    ["read is never denied by the mutating default", "read", { mode: "safe", mutating: "deny" }, false],
    ["write follows the mutating default in Safe", "write", { mode: "safe", mutating: "deny" }, true],
    ["YOLO lifts the mutating default", "write", { mode: "yolo", mutating: "deny" }, false],
    ["a per-tool deny wins in YOLO", "write", { mode: "yolo", mutating: "allow", perTool: "deny" }, true],
    ["a per-tool deny hides a read tool", "read", { mode: "safe", mutating: "allow", perTool: "deny" }, true],
    ["an MCP server set to Deny hides its tools", "mcp__docs__search", { mode: "safe", mutating: "allow", server: "deny" }, true],
    ["an MCP server Deny holds in YOLO", "mcp__docs__search", { mode: "yolo", mutating: "allow", server: "deny" }, true],
    ["an MCP per-tool Allow beats a server Deny", "mcp__docs__search", { mode: "safe", mutating: "allow", server: "deny", perTool: "allow" }, false],
    ["an MCP per-tool Deny beats a server Allow", "mcp__docs__search", { mode: "safe", mutating: "allow", server: "allow", perTool: "deny" }, true],
    ["subagent per-tool Deny hides it", "subagent", { mode: "yolo", mutating: "allow", perTool: "deny" }, true],
    ["subagent ignores the mutating default", "subagent", { mode: "safe", mutating: "deny" }, false],
  ];
  for (const [name, tool, setup, denied] of cases) {
    it(name, () => {
      expect(isToolDenied(tool, setup.mode, settingsFor(tool, setup))).toBe(denied);
    });
  }
});

describe("the tool list and the gate agree on deny", () => {
  const tools: Array<{ name: string; args: unknown }> = [
    { name: "read", args: { path: "Notes/A.md" } },
    { name: "write", args: { path: "Notes/A.md", content: "x" } },
    { name: "set_properties", args: { path: "Notes/A.md", properties: {} } },
    { name: "web_search", args: { query: "x" } },
    { name: "mcp__docs__search", args: {} },
    { name: "subagent", args: { agent: "explorer", task: "look" } },
  ];
  const policies: Array<ApprovalPolicy | undefined> = [undefined, "allow", "ask", "deny"];
  const setups: Setup[] = [];
  for (const mode of ["safe", "yolo"] as const) {
    for (const mutating of ["allow", "ask", "deny"] as const) {
      for (const perTool of policies) {
        for (const server of policies) setups.push({ mode, mutating, perTool, server });
      }
    }
  }

  for (const tool of tools) {
    it(`${tool.name}: listed if and only if the gate does not deny it`, async () => {
      for (const setup of setups) {
        const settings = settingsFor(tool.name, setup);
        const approvals: ApprovalAuditInput[] = [];
        const controller = new AgentToolCallController({
          app: {} as App,
          getSettings: () => settings,
          getMode: () => setup.mode,
          confirmToolCall: async () => ({ approved: true, remember: false }),
          getTools: () => [{ name: tool.name, label: tool.name } as never],
          getProfiles: () => [EXPLORER],
          onUndoApplied: () => {},
          recordApproval: (input) => {
            approvals.push(input);
          },
          subagentRegistry: new SubagentRegistry(),
        });
        await controller.beforeToolCall({ toolCall: { id: "call-1", name: tool.name }, args: tool.args });
        const gateDenied = approvals.some((approval) => approval.decision === "denied");
        expect({ setup, denied: isToolDenied(tool.name, setup.mode, settings) }).toEqual({ setup, denied: gateDenied });
      }
    });
  }
});
