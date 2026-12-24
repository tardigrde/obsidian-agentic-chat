import { afterEach, describe, expect, it, vi } from "vitest";
import type { UserApprovalChoice } from "../../../src/agent/tool-call-controller";
import { makeGatewayService } from "../../support/agent-service-harness";
import { fakeJev, SURE } from "../../support/fake-jev";
import { text, tool } from "../../support/fake-gateway";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Auto mode: a profile picked while a turn runs", () => {
  it("does not send the running turn of a local model to OpenRouter", async () => {
    const jev = fakeJev(SURE);
    let cards = 0;
    const tab = await makeGatewayService({
      mode: "auto",
      turns: [tool("write", { path: "a.md", content: "FIRST" }), tool("write", { path: "b.md", content: "SECOND" }), text("done")],
      confirmToolCall: async (): Promise<UserApprovalChoice> => {
        cards += 1;
        if (cards === 1) await tab.service.setActiveModel("openrouter", "some/model");
        return { approved: false, remember: false };
      },
    });
    vi.stubGlobal("fetch", jev.fetch);
    await tab.service.sendPrompt("PRIVATE local question");
    expect(jev.requests).toEqual([]);
    expect(cards).toBe(2);
  });
});
