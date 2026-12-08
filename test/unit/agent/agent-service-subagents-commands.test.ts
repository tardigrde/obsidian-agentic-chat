import { describe, expect, it, vi } from "vitest";
import { type StreamFn } from "@earendil-works/pi-agent-core";
import { cannedStreamFn, scriptedStreamFn, makeService } from "../../support/agent-service-harness";

describe("AgentService", () => {
  it("dispatches a subagent, folds child usage into the session, and exposes subagents", async () => {
    const streamFn = scriptedStreamFn([
      // Parent turn 1: ask to dispatch the explorer subagent (S8 single role).
      { content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: { agent: "explorer", task: "summarize the inbox" } }], stopReason: "toolUse" },
      // Child turn: the explorer's reply (same injected stream serves the child).
      { content: [{ type: "text", text: "Inbox has 3 open threads." }], stopReason: "stop" },
      // Parent turn 2: the dispatch returned at once (U5 #1). The child finished
      // first, so its report was steered into this same turn.
      { content: [{ type: "text", text: "All done." }], stopReason: "stop" },
    ]);
    const { service } = makeService(streamFn);
    await service.sendPrompt("Use a subagent to check my inbox");
    await vi.waitFor(() => expect(service.getMessages().some((message) => message.role === "user" && JSON.stringify(message.content).includes("<subagent_report"))).toBe(true));
    await vi.waitFor(() => expect(service.isStreaming()).toBe(false));

    expect(service.getSubagents().map((subagent) => subagent.name)).toContain("explorer");
    const toolResult = service.getMessages().find((message) => message.role === "toolResult") as
      | { role: "toolResult"; isError: boolean; content: Array<{ type: string; text?: string }> }
      | undefined;
    expect(toolResult?.isError).toBe(false);
    const resultText = (toolResult?.content ?? []).map((block) => block.text ?? "").join("");
    expect(resultText).toContain('Started subagent "explorer" as sa-1');
    const report = service.getMessages().find((message) => message.role === "user" && JSON.stringify(message.content).includes("<subagent_report"));
    expect(JSON.stringify(report?.content)).toContain("Inbox has 3 open threads.");
    // Two parent model calls (2 each) plus the child's usage, counted from its report (2).
    expect(service.getSessionUsage().totalTokens).toBe(6);
  });

  it("exposes the deep-research skill only when web access is enabled", async () => {
    const off = makeService(cannedStreamFn("hi"));
    await off.service.initialize();
    expect(off.service.getSkills().map((skill) => skill.name)).not.toContain("deep-research");

    const on = makeService(cannedStreamFn("hi"));
    on.settings.web = { ...on.settings.web, enabled: true };
    await on.service.initialize();
    expect(on.service.getSkills().map((skill) => skill.name)).toContain("deep-research");
  });

  it("lists available subagents (and hints a skill) for an unknown /agent name", async () => {
    const { service, settings } = makeService(cannedStreamFn("unused"));
    settings.web = { ...settings.web, enabled: true }; // load the deep-research skill
    await service.initialize();

    await service.invokeAgent("deep", "do some research");
    const error = service.getError() ?? "";
    expect(error).toContain('No subagent named "deep"');
    expect(error).toContain("explorer"); // available built-in roles are listed (S8)
    expect(error).toMatch(/deep-research/); // "deep" is hinted as the deep-research skill
  });

  it("refuses /agent when the approval settings deny the subagent tool, without a model call (#541)", async () => {
    let calls = 0;
    const canned = cannedStreamFn("unused");
    const { service, settings } = makeService(((...args: Parameters<StreamFn>) => {
      calls += 1;
      return canned(...args);
    }) as StreamFn);
    settings.approval = { ...settings.approval, perTool: { subagent: "deny" } };
    await service.initialize();

    await service.invokeAgent("explorer", "summarize the inbox");
    expect(service.getError()).toMatch(/Subagents are denied by your approval settings/);
    expect(calls).toBe(0);
  });

  it("runs a resolved command plan as a prompt and surfaces an unresolved one as an error", async () => {
    const { service } = makeService(cannedStreamFn("noted"));
    await service.initialize();

    await service.invokeSkill("missing");
    expect(service.getError()).toBe('No skill named "missing".');
    expect(service.getMessages()).toEqual([]);

    await service.invokeInstruction("Prefer concise updates.");
    expect(service.getError()).toBeUndefined();
    const prompt = service.getMessages().find((message) => message.role === "user");
    expect(JSON.stringify(prompt)).toContain("Prefer concise updates.");
  });

});
