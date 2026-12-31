import { describe, expect, it } from "vitest";
import {
  type ApprovalSettings,
  clearMcpPerToolApprovals,
  clearPerToolApproval,
  getPerToolApproval,
  healPerToolMap,
  setPerToolApproval,
} from "../../../src/agent/approval";
import { chatGrantCovers, resolveToolPolicy } from "../../../src/agent/approval-policy";
import type { AgentMode } from "../../../src/agent/modes";
import { localMcpToolName } from "../../../src/mcp/tools";
import { MUTATING_TOOLS } from "../../../src/tools/tool-contracts";

const base: ApprovalSettings = { perTool: {} };

function policy(approval: ApprovalSettings, toolName: string, mode: AgentMode = "safe"): string {
  return resolveToolPolicy({ family: "vault", mode, approval, toolName, args: {} }).policy;
}

describe("the vault tool ladder", () => {
  it("always allows read-only tools", () => {
    expect(policy(base, "read")).toBe("allow");
    expect(policy(base, "grep")).toBe("allow");
  });

  it("asks before every change tool in Safe and allows it in YOLO", () => {
    for (const tool of MUTATING_TOOLS) {
      expect(policy(base, tool), tool).toBe("ask");
      expect(policy(base, tool, "yolo"), tool).toBe("allow");
    }
  });

  it("treats download_file as mutating: it asks in Safe, and YOLO allows it", () => {
    expect(MUTATING_TOOLS.has("download_file")).toBe(true);
    expect(policy(base, "download_file")).toBe("ask");
    expect(policy(base, "download_file", "yolo")).toBe("allow");
    expect(policy({ perTool: { download_file: "deny" } }, "download_file", "yolo")).toBe("deny");
  });

  it("honors explicit per-tool overrides for either direction", () => {
    expect(policy({ perTool: { write: "allow" } }, "write")).toBe("allow");
    expect(policy({ perTool: { read: "deny" } }, "read")).toBe("deny");
  });
});

describe("clearMcpPerToolApprovals (#426 item 3)", () => {
  it("clears the approvals of a server whose id needs sanitizing, using the same prefix as the tool names", () => {
    const tool = localMcpToolName("my.server", "write");
    const settings: ApprovalSettings = { perTool: { [tool]: "allow", mcp__other__write: "deny" } };
    const removed = clearMcpPerToolApprovals(settings, "my.server");
    expect(removed).toEqual({ [tool]: "allow" });
    expect(settings.perTool).toEqual({ mcp__other__write: "deny" });
  });
});

describe("the per-tool approval map: the one writer for every approval surface", () => {
  const settings = (): ApprovalSettings => ({ perTool: {} });

  it("sets, reads, and clears a policy; 'default' and null clear it; junk is ignored", () => {
    const approval = settings();
    setPerToolApproval(approval, "write", "deny");
    expect(getPerToolApproval(approval, "write")).toBe("deny");
    setPerToolApproval(approval, "write", "maybe" as never);
    expect(approval.perTool).toEqual({ write: "deny" });
    setPerToolApproval(approval, "write", "default");
    expect(approval.perTool).toEqual({});
    setPerToolApproval(approval, "edit", "allow");
    setPerToolApproval(approval, "edit", null);
    expect(approval.perTool).toEqual({});
    setPerToolApproval(approval, "rename", "ask");
    clearPerToolApproval(approval, "rename");
    expect(approval.perTool).toEqual({});
  });

  it("never writes or reads prototype keys", () => {
    const approval = settings();
    for (const key of ["__proto__", "constructor", "prototype"]) {
      setPerToolApproval(approval, key, "allow");
      expect(getPerToolApproval(approval, key), key).toBeUndefined();
    }
    expect(Object.keys(approval.perTool)).toEqual([]);
    expect(Object.getPrototypeOf(approval.perTool)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).allow).toBeUndefined();
  });

  it("heals a stored map: keeps valid entries, drops junk, arrays, and prototype keys", () => {
    expect(healPerToolMap({ write: "deny", edit: "nope", read: 3, rename: "ask" })).toEqual({ write: "deny", rename: "ask" });
    expect(healPerToolMap(["deny", "allow"])).toEqual({});
    expect(healPerToolMap(null)).toEqual({});
    expect(healPerToolMap("deny")).toEqual({});
    const hostile = JSON.parse('{"__proto__": "allow", "constructor": "allow", "write": "ask"}') as unknown;
    const healed = healPerToolMap(hostile);
    expect(healed).toEqual({ write: "ask" });
    expect(Object.getPrototypeOf(healed)).toBe(Object.prototype);
  });
});

describe("chatGrantCovers", () => {
  it("covers a granted tool and nothing else", () => {
    const grants = new Set(["write"]);
    expect(chatGrantCovers(grants, "write", { path: "a.md" })).toBe(true);
    expect(chatGrantCovers(grants, "delete", { path: "a.md" })).toBe(false);
  });

  it("never covers a recursive delete, even for a granted tool", () => {
    const grants = new Set(["delete"]);
    expect(chatGrantCovers(grants, "delete", { path: "Notes" })).toBe(true);
    expect(chatGrantCovers(grants, "delete", { path: "Notes", recursive: true })).toBe(false);
    expect(chatGrantCovers(grants, "delete", { path: "Notes", recursive: "true" })).toBe(true);
    expect(chatGrantCovers(grants, "delete", undefined)).toBe(true);
  });

  it("never covers a named-profile subagent start, while still covering non-subagent tools that accept a profile arg", () => {
    const grants = new Set(["subagent", "mcp__aws__list_buckets"]);
    expect(chatGrantCovers(grants, "subagent", { agent: "explorer", task: "look" })).toBe(true);
    expect(chatGrantCovers(grants, "subagent", { agent: "explorer", task: "look", profile: "Work" })).toBe(false);
    expect(chatGrantCovers(grants, "mcp__aws__list_buckets", { profile: "prod" })).toBe(true);
  });
});
