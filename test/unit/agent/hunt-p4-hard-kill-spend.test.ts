import { describe, expect, it } from "vitest";
import { makeGatewayService } from "../../support/agent-service-harness";
import { hang, onlyWhen, text, tool } from "../../support/fake-gateway";

const PROMPT = "Use a subagent to map the vault";
const has = (body: Record<string, unknown> | undefined, needle: string): boolean => JSON.stringify(body ?? {}).includes(needle);
const PARENT = { prompt_tokens: 10, completion_tokens: 5 };
const CHILD = { prompt_tokens: 400, completion_tokens: 100 };
const ANSWER = { prompt_tokens: 30, completion_tokens: 9 };
const BILLED_TOKENS = [PARENT, CHILD, ANSWER].reduce((t, u) => t + u.prompt_tokens + u.completion_tokens, 0);

describe("P4 hard-kill child spend", () => {
  it("A07-M7: a fresh service over the same session file still counts the running child's billed calls", async () => {
    const tab = await makeGatewayService({
      turns: [
        onlyWhen((body) => has(body, PROMPT) && !has(body, "Started subagent"), tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1", usage: PARENT })),
        onlyWhen((body) => !has(body, PROMPT) && !has(body, "child-c1"), tool("current_time", {}, { id: "child-c1", usage: CHILD })),
        onlyWhen((body) => !has(body, PROMPT) && has(body, "child-c1"), hang()),
        onlyWhen((body) => has(body, PROMPT) && has(body, "Started subagent"), text("Started it.", { usage: ANSWER })),
      ],
    });
    try {
      await tab.service.sendPrompt(PROMPT);
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
          if (tab.service.getSessionUsage().totalTokens === BILLED_TOKENS) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() - started > 4000) {
            clearInterval(timer);
            reject(new Error(`total did not reach ${BILLED_TOKENS}`));
          }
        }, 20);
      });
      const spent = tab.service.getSessionUsage().cost.total;
      const path = tab.service.getSessionInfo()?.path as string;
      const reloaded = await makeGatewayService({ turns: [], sharedGateway: tab.gateway, adapter: tab.adapter, settings: tab.settings });
      await reloaded.service.loadSession(path);
      expect(reloaded.service.getSessionUsage().cost.total).toBeCloseTo(spent, 10);
      await reloaded.service.dispose();
    } finally {
      await tab.service.dispose();
    }
  });
});
