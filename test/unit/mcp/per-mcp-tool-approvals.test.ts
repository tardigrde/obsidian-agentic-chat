import { describe, expect, it } from "vitest";
import type { ApprovalPolicy, ApprovalSettings } from "../../../src/agent/approval";
import {
  clearMcpPerToolApprovals,
  getMcpPerToolApproval,
  healPerMcpToolMap,
  setMcpPerToolApproval,
} from "../../../src/agent/approval";
import { resolveNamedToolPolicy } from "../../../src/agent/approval-policy";
import { createMcpServerSettings, createMcpServerState } from "../../../src/mcp/settings";
import { pruneMcpState } from "../../../src/mcp/server-state";
import type { AgenticChatSettings } from "../../../src/settings-schema";
import { renameMcpServer } from "../../../src/settings-mcp-edits";

/** A11-M5: an MCP approval follows the remote tool, not the local name's list order. */

interface KnownTool {
  name: string;
  localName: string;
}

function settings(knownTools: KnownTool[], approval: ApprovalSettings, serverApproval: ApprovalPolicy = "ask"): AgenticChatSettings {
  return {
    approval,
    plugins: {
      mcpState: {
        srv: { ...createMcpServerState("srv", { approval: serverApproval }), knownTools },
      },
    },
  } as unknown as AgenticChatSettings;
}

const row = (toolName: string, knownTools: KnownTool[], approval: ApprovalSettings): string =>
  resolveNamedToolPolicy(toolName, "safe", settings(knownTools, approval)).policy;

describe("A11-M5 an MCP per-tool approval follows the remote tool", () => {
  const before: KnownTool[] = [
    { name: "Export Notes!", localName: "mcp__srv__export_notes" },
    { name: "export_notes", localName: "mcp__srv__export_notes_2" },
  ];
  const after: KnownTool[] = [
    { name: "export_notes", localName: "mcp__srv__export_notes" },
    { name: "Export Notes!", localName: "mcp__srv__export_notes_2" },
  ];

  it("keeps a Deny on export_notes in both list orders, and only on it", () => {
    const approval: ApprovalSettings = { perTool: {}, perMcpTool: { srv: { export_notes: "deny" } } };
    expect(row("mcp__srv__export_notes_2", before, approval)).toBe("deny");
    expect(row("mcp__srv__export_notes", before, approval)).toBe("ask");
    expect(row("mcp__srv__export_notes", after, approval)).toBe("deny");
    expect(row("mcp__srv__export_notes_2", after, approval)).toBe("ask");
  });

  it("lets the new row win over an old Deny: the user set it later", () => {
    const approval: ApprovalSettings = { perTool: { mcp__srv__search: "deny" }, perMcpTool: { srv: { search: "allow" } } };
    expect(row("mcp__srv__search", [{ name: "search", localName: "mcp__srv__search" }], approval)).toBe("allow");
  });

  it("reads an old Allow only while no collision is known", () => {
    const approval: ApprovalSettings = { perTool: { mcp__srv__export_notes: "allow" } };
    expect(row("mcp__srv__export_notes", [{ name: "export_notes", localName: "mcp__srv__export_notes" }], approval)).toBe("allow");
    expect(row("mcp__srv__export_notes", before, approval)).toBe("ask");
  });

  it("uses the exact old key for an unknown tool, never an Allow from nothing", () => {
    const known: KnownTool[] = [{ name: "search", localName: "mcp__srv__search" }];
    expect(row("mcp__srv__gone", known, { perTool: { mcp__srv__gone: "deny" } })).toBe("deny");
    expect(row("mcp__srv__gone", known, { perTool: {} })).toBe("ask");
  });

  it("prefers the live tool's remote name over a stale knownTools order", () => {
    const staleOrder: KnownTool[] = [
      { name: "Export Notes!", localName: "mcp__srv__export_notes" },
      { name: "export_notes", localName: "mcp__srv__export_notes_2" },
    ];
    const approval: ApprovalSettings = { perTool: {}, perMcpTool: { srv: { export_notes: "deny" } } };
    // The live discovery says the base name is export_notes now (the list reordered).
    expect(
      resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(staleOrder, approval), {
        remoteToolName: "export_notes",
        localNameCollides: true,
      }).policy,
    ).toBe("deny");
    // Without the live facts, the saved list would attribute the base name to the other tool.
    expect(resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(staleOrder, approval)).policy).toBe("ask");
  });

  it("reads an old Allow only when the live tool list says there is no collision", () => {
    const onlyOne: KnownTool[] = [{ name: "export_notes", localName: "mcp__srv__export_notes" }];
    const approval: ApprovalSettings = { perTool: { mcp__srv__export_notes: "allow" } };
    const call = { remoteToolName: "export_notes" };
    expect(resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(onlyOne, approval), { ...call, localNameCollides: true }).policy).toBe("ask");
    expect(resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(onlyOne, approval), { ...call, localNameCollides: false }).policy).toBe("allow");
  });
});

describe("the server -> remote tool map", () => {
  it("sets, reads, and clears a row; default removes it and an empty server entry goes", () => {
    const approval: ApprovalSettings = { perTool: {} };
    setMcpPerToolApproval(approval, "srv", "search", "deny");
    expect(getMcpPerToolApproval(approval, "srv", "search")).toBe("deny");
    setMcpPerToolApproval(approval, "srv", "search", "default");
    expect(approval.perMcpTool).toEqual({});
  });

  it("clears both maps for one server and leaves another server alone", () => {
    const approval: ApprovalSettings = {
      perTool: { mcp__srv__search: "allow", mcp__other__x: "deny" },
      perMcpTool: { srv: { search: "deny" }, other: { x: "ask" } },
    };
    expect(clearMcpPerToolApprovals(approval, "srv")).toEqual({ mcp__srv__search: "allow" });
    expect(approval.perTool).toEqual({ mcp__other__x: "deny" });
    expect(approval.perMcpTool).toEqual({ other: { x: "ask" } });
  });

  it("prunes the rows of a server that is gone", () => {
    const approval: ApprovalSettings = { perTool: {}, perMcpTool: { srv: { search: "deny" }, other: { x: "ask" } } };
    const target = {
      plugins: { mcpState: { srv: createMcpServerState("srv") } },
      approval,
    };
    expect(pruneMcpState(target, [])).toBe(true);
    expect(approval.perMcpTool).toEqual({ other: { x: "ask" } });
  });

  it("carries the rows to the new id on rename", () => {
    const settings = {
      plugins: { mcpState: { old: createMcpServerState("old") } },
      approval: { perTool: {}, perMcpTool: { old: { search: "deny" } } },
    } as unknown as AgenticChatSettings;
    renameMcpServer(undefined, settings, createMcpServerSettings({ id: "old" }), "new");
    expect(settings.approval.perMcpTool).toEqual({ new: { search: "deny" } });
  });

  it("heals the shape: unknown ids and names stay, junk and prototype keys go", () => {
    const raw = JSON.parse('{"__proto__":{"x":"allow"},"srv":{"search":"deny","junk":"maybe"},"other":"nope"}');
    expect(healPerMcpToolMap(raw)).toEqual({ srv: { search: "deny" } });
  });
});
