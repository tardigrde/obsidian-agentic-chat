import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODE,
  MODES,
  resolveModeTransition,
  validateModeTransition,
} from "../../../src/agent/modes";
import { resolveToolPolicy } from "../../../src/agent/approval-policy";

const vault = (mode: "safe" | "yolo", perTool: Record<string, "allow" | "ask" | "deny">, toolName: string) =>
  resolveToolPolicy({ family: "vault", mode, approval: { perTool }, toolName, args: {} }).policy;

describe("MODES", () => {
  it("defaults to safe and exposes Safe, Auto (an experiment) and YOLO", () => {
    expect(DEFAULT_MODE).toBe("safe");
    expect(Object.keys(MODES)).toEqual(["safe", "auto", "yolo"]);
  });
});

describe("the mode in the approval ladder (ADR 0017)", () => {
  it("safe asks before a change and runs a read", () => {
    expect(vault("safe", {}, "write")).toBe("ask");
    expect(vault("safe", {}, "edit")).toBe("ask");
    expect(vault("safe", {}, "read")).toBe("allow");
  });

  it("yolo turns a change tool's ask into allow, but a per-tool Deny still wins (APPR-11)", () => {
    expect(vault("yolo", {}, "edit")).toBe("allow");
    expect(vault("yolo", { write: "deny" }, "write")).toBe("deny");
  });

  it("yolo mode still honors an explicit per-tool ask (per-tool override wins)", () => {
    expect(vault("yolo", { edit: "ask" }, "edit")).toBe("ask");
  });

  it("yolo still allows read-only tools", () => {
    expect(vault("yolo", {}, "grep")).toBe("allow");
  });

  it("yolo keeps an MCP server Deny and an MCP per-tool Deny (APPR-11)", () => {
    const mcp = (serverApproval: "ask" | "deny", perTool: Record<string, "deny">) =>
      resolveToolPolicy({ family: "mcp", mode: "yolo", approval: { perTool }, toolName: "mcp__docs__search", serverApproval });
    expect(mcp("deny", {}).policy).toBe("deny");
    expect(mcp("ask", { mcp__docs__search: "deny" }).policy).toBe("deny");
    expect(mcp("ask", {}).policy).toBe("allow");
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
