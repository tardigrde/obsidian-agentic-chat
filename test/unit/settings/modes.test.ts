import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODE,
  MODES,
  resolveModePolicy,
  resolveModeTransition,
  validateModeTransition,
} from "../../../src/agent/modes";
import { type ApprovalSettings } from "../../../src/agent/approval";
import { resolveToolPolicy } from "../../../src/agent/approval-policy";

const allow: ApprovalSettings = { mutating: "allow", perTool: {} };

describe("MODES", () => {
  it("defaults to safe and exposes only Safe and YOLO", () => {
    expect(DEFAULT_MODE).toBe("safe");
    expect(Object.keys(MODES)).toEqual(["safe", "yolo"]);
  });
});

describe("resolveModePolicy", () => {
  it("safe mode defers entirely to the approval policy", () => {
    expect(resolveModePolicy("safe", allow, "write").policy).toBe("allow");
    expect(resolveModePolicy("safe", { mutating: "ask", perTool: {} }, "edit").policy).toBe("ask");
    expect(resolveModePolicy("safe", { mutating: "deny", perTool: {} }, "write").policy).toBe("deny");
    expect(resolveModePolicy("safe", { mutating: "ask", perTool: {} }, "read").policy).toBe("allow");
  });

  it("yolo turns a mutating ask into allow but keeps the global deny (read-only mode)", () => {
    expect(resolveModePolicy("yolo", { mutating: "deny", perTool: {} }, "write").policy).toBe("deny");
    expect(resolveModePolicy("yolo", { mutating: "ask", perTool: {} }, "edit").policy).toBe("allow");
  });

  it("yolo mode still honors an explicit per-tool deny (per-tool override wins)", () => {
    const decision = resolveModePolicy("yolo", { mutating: "allow", perTool: { write: "deny" } }, "write");
    expect(decision.policy).toBe("deny");
    // A per-tool ask is also respected under yolo.
    expect(resolveModePolicy("yolo", { mutating: "allow", perTool: { edit: "ask" } }, "edit").policy).toBe("ask");
  });

  it("yolo still allows read-only tools", () => {
    expect(resolveModePolicy("yolo", allow, "grep").policy).toBe("allow");
  });

  it("yolo + global mutating deny blocks an MCP tool whose server is Ask, not just vault writes (APPR-11)", () => {
    const decision = resolveToolPolicy({
      family: "mcp",
      mode: "yolo",
      approval: { mutating: "deny", perTool: {} },
      toolName: "mcp__docs__search",
      serverApproval: "ask",
    });
    expect(decision.policy).toBe("deny");
  });
});

describe("validateModeTransition", () => {
  it("blocks while streaming", () => {
    expect(validateModeTransition(true)).toMatch(/Can't switch mode while the agent is responding/);
  });

  it("allows a transition when not streaming", () => {
    expect(validateModeTransition(false)).toBeNull();
  });
});

describe("resolveModeTransition", () => {
  it("returns null for a same-mode no-op", () => {
    expect(resolveModeTransition("safe", "safe")).toBeNull();
    expect(resolveModeTransition("yolo", "yolo")).toBeNull();
  });

  it("switches Safe ↔ YOLO with no residual state", () => {
    expect(resolveModeTransition("safe", "yolo")).toEqual({ nextMode: "yolo" });
    expect(resolveModeTransition("yolo", "safe")).toEqual({ nextMode: "safe" });
  });
});
