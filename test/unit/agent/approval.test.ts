import { describe, expect, it } from "vitest";
import {
  type ApprovalSettings,
  clearMcpPerToolApprovals,
  clearPerToolApproval,
  getPerToolApproval,
  healPerToolMap,
  resolvePolicy,
  setPerToolApproval,
} from "../../../src/agent/approval";
import { localMcpToolName } from "../../../src/mcp/tools";
import { resolveModePolicy } from "../../../src/agent/modes";
import { MUTATING_TOOLS } from "../../../src/tools/tool-contracts";

const base: ApprovalSettings = { mutating: "ask", perTool: {} };

describe("resolvePolicy", () => {
  it("always allows read-only tools", () => {
    expect(resolvePolicy(base, "read")).toBe("allow");
    expect(resolvePolicy(base, "grep")).toBe("allow");
  });

  it("applies the mutating policy to write/edit/delete/rename", () => {
    for (const tool of MUTATING_TOOLS) {
      expect(resolvePolicy(base, tool)).toBe("ask");
    }
    expect(resolvePolicy({ mutating: "deny", perTool: {} }, "write")).toBe("deny");
  });

  it("treats download_file as mutating: it asks in Safe, and YOLO allows it", () => {
    expect(MUTATING_TOOLS.has("download_file")).toBe(true);
    expect(resolvePolicy(base, "download_file")).toBe("ask");
    expect(resolvePolicy({ mutating: "allow", perTool: {} }, "download_file")).toBe("allow");
    // The YOLO overlay itself forces the mutating default to allow.
    expect(resolveModePolicy("yolo", { mutating: "ask", perTool: {} }, "download_file").policy).toBe("allow");
    expect(resolveModePolicy("safe", { mutating: "ask", perTool: {} }, "download_file").policy).toBe("ask");
    expect(resolvePolicy({ mutating: "ask", perTool: { download_file: "deny" } }, "download_file")).toBe("deny");
  });

  it("honors explicit per-tool overrides for either direction", () => {
    expect(resolvePolicy({ mutating: "ask", perTool: { write: "allow" } }, "write")).toBe("allow");
    expect(resolvePolicy({ mutating: "ask", perTool: { read: "deny" } }, "read")).toBe("deny");
  });
});

describe("clearMcpPerToolApprovals (#426 item 3)", () => {
  it("clears the approvals of a server whose id needs sanitizing, using the same prefix as the tool names", () => {
    const tool = localMcpToolName("my.server", "write");
    const settings: ApprovalSettings = { mutating: "ask", perTool: { [tool]: "allow", mcp__other__write: "deny" } };
    const removed = clearMcpPerToolApprovals(settings, "my.server");
    expect(removed).toEqual({ [tool]: "allow" });
    expect(settings.perTool).toEqual({ mcp__other__write: "deny" });
  });
});

describe("the per-tool approval map: the one writer for every approval surface", () => {
  const settings = (): ApprovalSettings => ({ mutating: "ask", perTool: {} });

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
