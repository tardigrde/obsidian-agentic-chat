import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ApprovalAuditInput } from "../../../src/agent/action-audit-log";
import { setPerToolApproval } from "../../../src/agent/approval";
import { createChildScriptTool } from "../../../src/agent/child-script-tool";
import { AgentToolCallController, type UserApprovalChoice } from "../../../src/agent/tool-call-controller";
import type { RunScriptDetails } from "../../../src/codemode/run-script-tool";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";
import { vaultBackedApp } from "../../support/agent-service-harness";
import { inProcess } from "../../support/script-in-process";

/** A child's script through the real controller: its calls are the child's, and nothing ever asks the user. */

function setup(options: { asks?: string; choice?: UserApprovalChoice; onRead?: () => void } = {}) {
  const ids: string[] = [];
  const cards: string[] = [];
  const audits: ApprovalAuditInput[] = [];
  const read: AgentTool = {
    name: "read",
    label: "Read",
    description: "read",
    parameters: Type.Object({ path: Type.String() }),
    execute: async (id) => {
      ids.push(id);
      options.onRead?.();
      return { content: [{ type: "text", text: "body" }], details: {} };
    },
  };
  const settings: AgenticChatSettings = structuredClone(DEFAULT_SETTINGS);
  if (options.asks) setPerToolApproval(settings.approval, options.asks, "ask");
  const controller = new AgentToolCallController({
    app: vaultBackedApp().app,
    getSettings: () => settings,
    getMode: () => "safe",
    confirmToolCall: async (request) => {
      cards.push(request.toolName);
      return options.choice ?? { approved: true, remember: false };
    },
    getTools: () => [read],
    onUndoApplied: () => undefined,
    recordApproval: (input) => {
      audits.push(input);
    },
    subagentRegistry: new SubagentRegistry(),
  });
  const tool = createChildScriptTool({ gate: () => controller, tools: [read], scriptTools: [], namespace: "subagent:3", run: inProcess });
  const run = async (signal?: AbortSignal): Promise<RunScriptDetails & { text: string }> => {
    const result = await tool.execute("call-1", { summary: "Read two.", tools: ["read"], source: 'await tools.read("A.md"); await tools.read("B.md"); return "done"' }, signal);
    return { ...(result.details as RunScriptDetails), text: JSON.stringify(result.content) };
  };
  return { run, controller, ids, cards, audits, tool };
}

describe("the script of a subagent", () => {
  it("runs, makes its calls, and records each one as a call of the child", async () => {
    const { run, audits } = setup();

    expect(await run()).toMatchObject({ status: "ok", calls: 2, failedCalls: 0 });
    expect(audits.map((audit) => audit.toolCallId)).toEqual(["subagent:3:run_script:call-1:1", "subagent:3:run_script:call-1:2"]);
  });

  it("is described with tools that a child can have, and with no change", () => {
    const { tool } = setup();
    for (const name of ["import_document", "current_time", "MCP", "write", "edit", "rename", "delete", "download_file", "change many notes"]) {
      expect(tool.description, name).not.toContain(name);
    }
    for (const name of ["read {", "vault_inspect", "web_search", "fetch_url", "artifact"]) expect(tool.description, name).toContain(name);
  });

  it.each(["read", "run_script"])("refuses the run without a card when the %s row asks, and says why", async (asks) => {
    const { run, cards, ids, audits } = setup({ asks });

    const result = await run();

    expect(result).toMatchObject({ status: "declined", calls: 0 });
    expect(result.text).toContain("A subagent cannot ask the user to approve a script.");
    expect(cards).toEqual([]);
    expect(ids).toEqual([]);
    expect(audits).toMatchObject([{ decision: "denied", toolCallId: "subagent:3:call-1", toolName: "run_script", reason: expect.stringContaining("A subagent cannot ask") }]);
  });

  it("keeps running after the user stops the main agent's turn", async () => {
    const { run, controller } = setup({ choice: { approved: false, remember: false, stopped: true } });
    controller.beginTurn();
    await controller.confirmScriptRun({ toolName: "run_script", label: "Run script", args: {}, toolCallId: "call-9" }, []);

    expect(await run()).toMatchObject({ status: "ok", calls: 2, failedCalls: 0 });
  });

  it("makes no more calls after its own Stop", async () => {
    const stop = new AbortController();
    const { run, ids } = setup({ onRead: () => stop.abort() });

    expect(await run(stop.signal)).toMatchObject({ status: "stopped" });
    expect(ids).toHaveLength(1);
  });
});
