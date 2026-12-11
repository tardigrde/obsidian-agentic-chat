import { describe, expect, it } from "vitest";
import { resolveNamedToolPolicy } from "../../../src/agent/approval-policy";
import { mergeSettings, retiredSettingsNotices, type AgenticChatSettings } from "../../../src/settings-schema";
import { MUTATING_TOOLS } from "../../../src/tools/tool-contracts";

// ADR 0017: the global "Before mutating tools" policy is retired. Safe/YOLO and
// the rows (per tool, per MCP server) are the only controls; a stored global
// value is turned into rows once, on load.

function load(stored: unknown): AgenticChatSettings {
  return mergeSettings(stored as Partial<AgenticChatSettings>);
}

const MCP_TOOL = "mcp__docs__search";

function withServer(approval: Record<string, unknown>, serverApproval = "ask"): unknown {
  return {
    approval,
    plugins: { mcpState: { docs: { id: "docs", enabled: true, approval: serverApproval } } },
  };
}

describe("a stored global allow (APPR-13, SET-15)", () => {
  it("asks for a vault change in Safe mode, and YOLO or a per-tool Allow skips the question", () => {
    const settings = load({ approval: { mutating: "allow", perTool: { edit: "allow" } } });
    expect(resolveNamedToolPolicy("write", "safe", settings).policy).toBe("ask");
    expect(resolveNamedToolPolicy("write", "yolo", settings).policy).toBe("allow");
    expect(resolveNamedToolPolicy("edit", "safe", settings).policy).toBe("allow");
    expect(resolveNamedToolPolicy("read", "safe", settings).policy).toBe("allow");
  });

  it("shows the notice once, only for a stored allow", () => {
    const notices = retiredSettingsNotices({ approval: { mutating: "allow", perTool: {} } });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('"Allow automatically" for vault changes was removed.');
    expect(notices[0]).toContain("Settings → Agent → Per-tool overrides");
    expect(notices[0]).toContain("YOLO");
    for (const mutating of ["ask", "deny", "bogus", undefined]) {
      expect(retiredSettingsNotices({ approval: { mutating, perTool: {} } }), String(mutating)).toEqual([]);
    }
    // The save after the load drops the key, so the next start shows nothing.
    expect(retiredSettingsNotices(load({ approval: { mutating: "allow", perTool: {} } }))).toEqual([]);
  });
});

describe("a stored global deny becomes rows (APPR-14)", () => {
  it("sets every change tool without a row to Deny and keeps the rows the user set", () => {
    const settings = load({ approval: { mutating: "deny", perTool: { edit: "allow", grep: "deny" } } });
    for (const tool of MUTATING_TOOLS) {
      expect(settings.approval.perTool[tool], tool).toBe(tool === "edit" ? "allow" : "deny");
    }
    expect(settings.approval.perTool.grep).toBe("deny");
    expect(settings.approval.perTool.read).toBeUndefined();
  });

  it("refuses the same calls as before, in Safe and YOLO, for vault and MCP tools", () => {
    for (const serverApproval of ["ask", "allow"]) {
      const settings = load(withServer({ mutating: "deny", perTool: { edit: "allow" } }, serverApproval));
      for (const mode of ["safe", "yolo"] as const) {
        expect(resolveNamedToolPolicy("write", mode, settings).policy, mode).toBe("deny");
        expect(resolveNamedToolPolicy("delete", mode, settings).policy, mode).toBe("deny");
        expect(resolveNamedToolPolicy(MCP_TOOL, mode, settings).policy, mode).toBe("deny");
        expect(resolveNamedToolPolicy("edit", mode, settings).policy, mode).toBe("allow");
        expect(resolveNamedToolPolicy("read", mode, settings).policy, mode).toBe("allow");
      }
      expect(settings.plugins.mcpState.docs?.approval).toBe("deny");
    }
  });

  it("keeps a per-tool row on an MCP tool, which won over the global deny before", () => {
    const settings = load(withServer({ mutating: "deny", perTool: { [MCP_TOOL]: "allow" } }));
    expect(resolveNamedToolPolicy(MCP_TOOL, "safe", settings).policy).toBe("allow");
  });

  it("runs once: a second load of the saved settings changes nothing", () => {
    const first = load(withServer({ mutating: "deny", perTool: {} }));
    expect(load(structuredClone(first))).toEqual(first);
  });
});

describe("the global policy is gone from the settings", () => {
  // The deprecation entry settings-approval-global-policy names these contract values:
  // approval.mutating=allow, approval.mutating=ask, approval.mutating=deny.
  it("drops the stored approval.mutating key on load, whatever its value", () => {
    for (const mutating of ["allow", "ask", "deny", "bogus"]) {
      expect("mutating" in load({ approval: { mutating, perTool: {} } }).approval, mutating).toBe(false);
    }
    expect("mutating" in load(null).approval).toBe(false);
  });

  it("asks before a change in Safe and allows it in YOLO when nothing was stored", () => {
    const settings = load(null);
    expect(resolveNamedToolPolicy("write", "safe", settings).policy).toBe("ask");
    expect(resolveNamedToolPolicy("write", "yolo", settings).policy).toBe("allow");
    expect(resolveNamedToolPolicy(MCP_TOOL, "safe", load(withServer({ perTool: {} }))).policy).toBe("ask");
    expect(resolveNamedToolPolicy(MCP_TOOL, "yolo", load(withServer({ perTool: {} }))).policy).toBe("allow");
  });
});
