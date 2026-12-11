import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { resolveNamedToolPolicy, type PolicySettings } from "../../../src/agent/approval-policy";
import type { ApprovalPolicy, ApprovalSettings } from "../../../src/agent/approval";
import type { AgentMode } from "../../../src/agent/modes";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { MUTATING_TOOLS } from "../../../src/tools/tool-contracts";

/**
 * Tear trial, phase 2 (2026-12-11): cross-family approval ladder property.
 * Oracle written from docs/guide/security.md precedence (per-tool wins;
 * global deny holds in YOLO; MCP server row under per-tool; unknown agent
 * fails closed), NOT from approval-policy.ts. One cell is an assumption
 * flagged for the owner: per-tool "ask" under a global deny (MCP family).
 * Existing coverage: approval-matrix.test.ts hand cells + fast-check
 * resolveModePolicy laws in properties.test.ts (vault family only).
 */

const policyGen = gen.constantFrom<ApprovalPolicy>("allow", "ask", "deny");
const modeGen = gen.constantFrom<AgentMode>("safe", "yolo");
const vaultTool = gen.constantFrom("write", "edit", "delete", "read", "rename", "set_properties");
const toolGen = gen.oneOf(vaultTool, gen.constant("mcp__docs__search"), gen.constant("subagent"));
const recursiveGen = gen.oneOf(gen.constant(true), gen.constant(false));

function settingsFor(approval: ApprovalSettings, serverApproval?: ApprovalPolicy): PolicySettings {
  const plugins = structuredClone(DEFAULT_SETTINGS.plugins) as PolicySettings["plugins"];
  plugins.mcpState = serverApproval ? { docs: { approval: serverApproval } as never } : {};
  return { approval, plugins };
}

/** Hand oracle, from security.md lines 16-28. */
function oracle(
  tool: string,
  mode: AgentMode,
  approval: ApprovalSettings,
  serverApproval: ApprovalPolicy | undefined,
  recursive: boolean,
  unknownAgent: boolean,
): ApprovalPolicy {
  const perTool = approval.perTool[tool];
  if (tool === "subagent") {
    if (unknownAgent) return "deny";
    if (perTool === "deny" || perTool === "ask") return perTool;
    return "allow";
  }
  if (tool.startsWith("mcp__")) {
    if (perTool) return perTool;
    if (approval.mutating === "deny") return "deny";
    const server = serverApproval ?? "ask";
    return mode === "yolo" && server === "ask" ? "allow" : server;
  }
  let base: ApprovalPolicy;
  if (perTool) base = perTool;
  else if (!MUTATING_TOOLS.has(tool)) base = "allow";
  else if (mode === "yolo" && approval.mutating === "ask") base = "allow";
  else base = approval.mutating;
  if (tool === "delete" && recursive && base === "allow" && perTool !== "allow") return "ask";
  return base;
}

propTest(
  "approval ladder (tear trial): vault, MCP and subagent families follow the documented precedence",
  property(
    toolGen,
    modeGen,
    policyGen,
    gen.dictionary(gen.constantFrom("write", "delete", "read", "mcp__docs__search", "subagent"), policyGen),
    gen.oneOf(policyGen, gen.constant(undefined)),
    recursiveGen,
    gen.oneOf(gen.constant(true), gen.constant(false)),
    (tool, mode, mutating, perToolEntries, serverApproval, recursive, unknownAgent) => {
      const approval: ApprovalSettings = { mutating, perTool: perToolEntries };
      const decision = resolveNamedToolPolicy(tool, mode, settingsFor(approval, serverApproval), {
        args: recursive ? { recursive: true } : {},
        unknownAgentReason: unknownAgent ? "no such agent" : undefined,
      });
      return decision.policy === oracle(tool, mode, approval, serverApproval, recursive, unknownAgent);
    },
  ),
);
