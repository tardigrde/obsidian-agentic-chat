import { describe, expect, it } from "vitest";
import { CHAT_GRANT_REASON, decide, policyDeniesCall, PRE_GATE_CAUSES, type CallFacts, type Decision, type DecisionState } from "../../../src/agent/decide";
import type { ApprovalPolicy } from "../../../src/agent/approval";
import type { AgentMode } from "../../../src/agent/modes";
import { STOPPED_APPROVAL_REASON } from "../../../src/agent/approval-outcomes";
import { DECLINED_MCP_REASON, DECLINED_REASON } from "../../../src/agent/denied-results";
import { createMcpServerState } from "../../../src/mcp/settings";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

/**
 * The decision table. Each row is written by hand from the documented rules
 * (ADR 0017, ADR 0008, the private-path and refusal rules of the gate), not
 * computed by the code under test. The order of the groups is the order of the
 * checks: an earlier fact wins over every later one.
 */

const MCP_TOOL = "mcp__docs__search";

interface Row {
  name: string;
  call?: Partial<CallFacts>;
  mode?: AgentMode;
  perTool?: Record<string, ApprovalPolicy>;
  server?: ApprovalPolicy;
  grants?: string[];
  stopLatched?: boolean;
  expected: Decision;
}

const allowLabeled: Decision = { kind: "allow", audit: "auto-approved", labeled: true };
const granted: Decision = { kind: "allow", audit: "auto-approved", reason: CHAT_GRANT_REASON, labeled: true };
const askVault: Decision = { kind: "ask", declined: DECLINED_REASON };

const ROWS: Row[] = [
  // 1. A latched Stop beats everything, even an allowed read.
  { name: "stop latched → block, end the turn, no audit", stopLatched: true, call: { toolName: "read" },
    expected: { kind: "block", reason: STOPPED_APPROVAL_REASON, audit: "none", labeled: false, terminate: true, cause: "stopped" } },
  { name: "stop latched beats a bad path", stopLatched: true, call: { badPath: "Absolute paths are not allowed." },
    expected: { kind: "block", reason: STOPPED_APPROVAL_REASON, audit: "none", labeled: false, terminate: true, cause: "stopped" } },

  // 2. Path checks, before any card.
  { name: "bad path → block, no audit", call: { badPath: "Absolute paths are not allowed." },
    expected: { kind: "block", reason: "This path is not allowed. Absolute paths are not allowed.", audit: "none", labeled: false, cause: "bad-path" } },
  { name: "bad path beats a private path", call: { badPath: "x", privatePath: "private" },
    expected: { kind: "block", reason: "This path is not allowed. x", audit: "none", labeled: false, cause: "bad-path" } },
  { name: "private path → denied audit without label", call: { toolName: "read", privatePath: "Diary is private." },
    expected: { kind: "block", reason: "Diary is private.", audit: "denied", labeled: false, cause: "private-path" } },
  { name: "private path beats YOLO and a per-tool Allow", mode: "yolo", perTool: { read: "allow" }, call: { toolName: "read", privatePath: "p" },
    expected: { kind: "block", reason: "p", audit: "denied", labeled: false, cause: "private-path" } },

  // 3. Refusal and precheck, unless the tool is set to Deny.
  { name: "refused change → denied audit", call: { toolName: "write", refused: "The plugins folder is protected." },
    expected: { kind: "block", reason: "The plugins folder is protected.", audit: "denied", labeled: false, cause: "refused" } },
  { name: "refused beats impossible", call: { toolName: "write", refused: "r", impossible: "i" },
    expected: { kind: "block", reason: "r", audit: "denied", labeled: false, cause: "refused" } },
  { name: "impossible call → block, no audit", call: { toolName: "write", impossible: "The note already exists." },
    expected: { kind: "block", reason: "The note already exists.", audit: "none", labeled: false, cause: "impossible" } },
  { name: "a Deny row answers with its policy, not the refusal", perTool: { write: "deny" }, call: { toolName: "write", refused: "r" },
    expected: { kind: "block", reason: 'The "write" tool is disabled by your approval settings.', audit: "denied", labeled: true, cause: "policy" } },
  { name: "a Deny row answers with its policy, not the precheck", perTool: { write: "deny" }, call: { toolName: "write", impossible: "i" },
    expected: { kind: "block", reason: 'The "write" tool is disabled by your approval settings.', audit: "denied", labeled: true, cause: "policy" } },
  { name: "subagent stop with a Deny row still gets its precheck", perTool: { subagent: "deny" }, call: { toolName: "subagent", args: { action: "stop" }, impossible: "No such child." },
    expected: { kind: "block", reason: "No such child.", audit: "none", labeled: false, cause: "impossible" } },

  // 4a. The ladder for vault tools.
  { name: "safe read → allow, labeled audit", call: { toolName: "read" }, expected: allowLabeled },
  { name: "safe write → ask", call: { toolName: "write" }, expected: askVault },
  { name: "yolo write → allow", mode: "yolo", call: { toolName: "write" }, expected: allowLabeled },
  { name: "per-tool Ask wins over YOLO", mode: "yolo", perTool: { write: "ask" }, call: { toolName: "write" }, expected: askVault },
  { name: "per-tool Allow on a write → allow", perTool: { write: "allow" }, call: { toolName: "write" }, expected: allowLabeled },
  { name: "per-tool Deny on a read → denied, labeled", perTool: { read: "deny" }, call: { toolName: "read" },
    expected: { kind: "block", reason: 'The "read" tool is disabled by your approval settings.', audit: "denied", labeled: true, cause: "policy" } },
  { name: "recursive delete asks in YOLO", mode: "yolo", call: { toolName: "delete", args: { path: "A", recursive: true } }, expected: askVault },

  // 4b. Chat grants and callers that cannot ask.
  { name: "chat grant covers an ask", grants: ["write"], call: { toolName: "write" }, expected: granted },
  { name: "chat grant never covers a recursive delete", grants: ["delete"], call: { toolName: "delete", args: { path: "A", recursive: true } }, expected: askVault },
  { name: "chat grant does not lift a Deny", grants: ["write"], perTool: { write: "deny" }, call: { toolName: "write" },
    expected: { kind: "block", reason: 'The "write" tool is disabled by your approval settings.', audit: "denied", labeled: true, cause: "policy" } },
  { name: "a subagent call that would ask → denied", call: { toolCallId: "subagent:child-1:call-1", toolName: "write" },
    expected: { kind: "block", reason: 'The "write" tool call was denied because a subagent cannot ask you for approval.', audit: "denied", labeled: true, cause: "cannot-ask" } },
  { name: "a chat grant covers a subagent call", grants: ["write"], call: { toolCallId: "subagent:child-1:call-1", toolName: "write" }, expected: granted },
  { name: "a subagent read is allowed", call: { toolCallId: "subagent:child-1:call-1", toolName: "read" }, expected: allowLabeled },

  // 4c. MCP tools: the server row, then the mode.
  { name: "MCP tool asks by default", call: { toolName: MCP_TOOL }, expected: { kind: "ask", declined: DECLINED_MCP_REASON } },
  { name: "MCP tool in YOLO → allow", mode: "yolo", call: { toolName: MCP_TOOL }, expected: allowLabeled },
  { name: "MCP server Allow → allow", server: "allow", call: { toolName: MCP_TOOL }, expected: allowLabeled },
  { name: "MCP server Deny beats YOLO", mode: "yolo", server: "deny", call: { toolName: MCP_TOOL },
    expected: { kind: "block", reason: `The "${MCP_TOOL}" MCP tool is disabled by your MCP approval settings.`, audit: "denied", labeled: true, cause: "policy" } },
  { name: "MCP tool from a subagent that would ask → denied", call: { toolCallId: "subagent:c:1", toolName: MCP_TOOL },
    expected: { kind: "block", reason: `The "${MCP_TOOL}" tool call was denied because a subagent cannot ask you for approval.`, audit: "denied", labeled: true, cause: "cannot-ask" } },
  { name: "MCP refusal facts are not read (no precheck for MCP)", server: "deny", call: { toolName: MCP_TOOL, impossible: "i" },
    expected: { kind: "block", reason: "i", audit: "none", labeled: false, cause: "impossible" } },

  // 4d. Subagent dispatch: only its own row gates it.
  { name: "dispatch → allow, unlabeled audit", call: { toolName: "subagent", args: { agent: "explorer", task: "t" } },
    expected: { kind: "allow", audit: "auto-approved", labeled: false } },
  { name: "dispatch status → allow, no audit, even with Deny", perTool: { subagent: "deny" }, call: { toolName: "subagent", args: { action: "status" } },
    expected: { kind: "allow", audit: "none", labeled: false } },
  { name: "dispatch stop → allow, no audit, even with Ask", perTool: { subagent: "ask" }, call: { toolName: "subagent", args: { action: "stop" } },
    expected: { kind: "allow", audit: "none", labeled: false } },
  { name: "dispatch with a Deny row → denied, unlabeled", perTool: { subagent: "deny" }, call: { toolName: "subagent", args: { agent: "explorer", task: "t" } },
    expected: { kind: "block", reason: "Subagent dispatch is denied by your per-tool approval setting.", audit: "denied", labeled: false, cause: "policy" } },
  { name: "dispatch with an Ask row → ask", perTool: { subagent: "ask" }, call: { toolName: "subagent", args: { agent: "explorer", task: "t" } }, expected: askVault },
  { name: "dispatch with an Ask row and a chat grant → allow", perTool: { subagent: "ask" }, grants: ["subagent"], call: { toolName: "subagent", args: { agent: "explorer", task: "t" } }, expected: granted },
  { name: "YOLO does not lift a dispatch Ask row", mode: "yolo", perTool: { subagent: "ask" }, call: { toolName: "subagent", args: { agent: "explorer", task: "t" } }, expected: askVault },
];

function stateFor(row: Row): DecisionState {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.approval = { perTool: { ...row.perTool } };
  if (row.server) settings.plugins.mcpState = { docs: createMcpServerState("docs", { approval: row.server }) };
  return { mode: row.mode ?? "safe", settings, chatGrants: new Set(row.grants), stopLatched: row.stopLatched === true };
}

function callFor(row: Row): CallFacts {
  return { toolCallId: "call-1", toolName: "read", args: { path: "Note.md" }, badPath: null, privatePath: null, refused: null, impossible: null, ...row.call };
}

describe("decide: one decision per tool call", () => {
  it.each(ROWS)("$name", (row) => {
    expect(decide(callFor(row), stateFor(row))).toEqual(row.expected);
  });

  it("the pre-gate causes are exactly the checks before the ladder", () => {
    expect([...PRE_GATE_CAUSES].sort()).toEqual(["bad-path", "impossible", "private-path", "refused", "stopped"]);
  });

  it("policyDeniesCall: Deny skips the lookups, except for MCP and subagent status/stop", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.approval = { perTool: { write: "deny", subagent: "deny" } };
    expect(policyDeniesCall("write", { path: "a.md" }, "safe", settings)).toBe(true);
    expect(policyDeniesCall("read", { path: "a.md" }, "safe", settings)).toBe(false);
    expect(policyDeniesCall("subagent", { agent: "explorer", task: "t" }, "safe", settings)).toBe(true);
    expect(policyDeniesCall("subagent", { action: "status" }, "safe", settings)).toBe(false);
    expect(policyDeniesCall("subagent", { action: "stop" }, "safe", settings)).toBe(false);
    settings.plugins.mcpState = { docs: createMcpServerState("docs", { approval: "deny" }) };
    expect(policyDeniesCall(MCP_TOOL, {}, "safe", settings)).toBe(false);
  });
});
