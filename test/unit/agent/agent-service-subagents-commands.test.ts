import { describe, expect, it, vi } from "vitest";
import { costOf, makeGatewayService } from "../../support/agent-service-harness";
import { onlyWhen, text, tool } from "../../support/fake-gateway";

const PROMPT = "Use a subagent to check my inbox";
const has = (body: Record<string, unknown> | undefined, needle: string): boolean => JSON.stringify(body ?? {}).includes(needle);

describe("AgentService", () => {
  it("dispatches a subagent, folds child usage into the session, and exposes subagents", async () => {
    // A parent and its child ask at the same time: each turn goes to the request it belongs to, not by arrival order.
    const parentUsage = { prompt_tokens: 10, completion_tokens: 5 };
    const childUsage = { prompt_tokens: 20, completion_tokens: 7 };
    const finalUsage = { prompt_tokens: 30, completion_tokens: 9 };
    const noteUsage = { prompt_tokens: 1, completion_tokens: 1 };
    const { service, gateway } = await makeGatewayService({
      turns: [
        // Parent turn 1: ask to dispatch the explorer subagent (S8 single role).
        onlyWhen((body) => has(body, PROMPT) && !has(body, "Started subagent"), tool("subagent", { agent: "explorer", task: "summarize the inbox" }, { id: "call-1", usage: parentUsage })),
        // Child turn: the explorer's reply.
        onlyWhen((body) => !has(body, PROMPT), text("Inbox has 3 open threads.", { usage: childUsage })),
        // Parent turn 2: the dispatch returned at once (U5 #1). The child finished
        // first, so its report was steered into this same turn.
        onlyWhen((body) => has(body, PROMPT) && has(body, "Started subagent"), text("All done.", { usage: finalUsage })),
        // The report reaches the parent as a steered message; a later parent request must still get an answer.
        onlyWhen((body) => has(body, PROMPT) && has(body, "Started subagent"), text("Noted.", { usage: noteUsage })),
      ],
    });
    await service.sendPrompt(PROMPT);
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
    // Four model requests: the parent twice for the tool turn and its answer, the child once, and the
    // parent once more for the report (it arrives after the answer on the wire). Each is billed at the listed price.
    expect(gateway.chatRequests).toHaveLength(4);
    const usage = service.getSessionUsage();
    expect(usage.totalTokens).toBe(15 + 27 + 39 + 2);
    expect(usage.cost.total).toBeCloseTo(costOf(parentUsage) + costOf(childUsage) + costOf(finalUsage) + costOf(noteUsage), 10);
  });

  it("exposes the deep-research skill only when web access is enabled", async () => {
    const off = await makeGatewayService({ turns: [] });
    await off.service.initialize();
    expect(off.service.getSkills().map((skill) => skill.name)).not.toContain("deep-research");

    const on = await makeGatewayService({ turns: [] });
    on.settings.web = { ...on.settings.web, enabled: true };
    await on.service.initialize();
    expect(on.service.getSkills().map((skill) => skill.name)).toContain("deep-research");
  });

  it("lists available subagents (and hints a skill) for an unknown /agent name", async () => {
    const { service, settings } = await makeGatewayService({ turns: [] });
    settings.web = { ...settings.web, enabled: true }; // load the deep-research skill
    await service.initialize();

    await service.invokeAgent("deep", "do some research");
    const error = service.getError() ?? "";
    expect(error).toContain('No subagent named "deep"');
    expect(error).toContain("explorer"); // available built-in roles are listed (S8)
    expect(error).toMatch(/deep-research/); // "deep" is hinted as the deep-research skill
  });

  it("refuses /agent when the approval settings deny the subagent tool, without a model call (#541)", async () => {
    const { service, settings, gateway } = await makeGatewayService({ turns: [text("unused")] });
    settings.approval = { ...settings.approval, perTool: { subagent: "deny" } };
    await service.initialize();

    await service.invokeAgent("explorer", "summarize the inbox");
    expect(service.getError()).toMatch(/Subagents are denied by your approval settings/);
    expect(gateway.chatRequests).toHaveLength(0);
  });

  it("runs a resolved command plan as a prompt and surfaces an unresolved one as an error", async () => {
    const { service, gateway } = await makeGatewayService({ turns: [text("noted")] });
    await service.initialize();

    await service.invokeSkill("missing");
    expect(service.getError()).toBe('No skill named "missing".');
    expect(service.getMessages()).toEqual([]);
    expect(gateway.chatRequests).toHaveLength(0);

    await service.invokeInstruction("Prefer concise updates.");
    expect(service.getError()).toBeUndefined();
    const prompt = service.getMessages().find((message) => message.role === "user");
    expect(JSON.stringify(prompt)).toContain("Prefer concise updates.");
    expect(JSON.stringify(gateway.chatRequests[0]?.body)).toContain("Prefer concise updates.");
  });
});
