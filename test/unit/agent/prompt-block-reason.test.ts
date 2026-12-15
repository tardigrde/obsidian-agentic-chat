import { describe, expect, it } from "vitest";
import { makeGatewayService } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";

/** The real service answers "can a prompt start?" before a caller does anything it cannot undo (A01-M6). */
describe("AgentService.promptBlockReason", () => {
  it("is undefined when a prompt can start", async () => {
    const { service } = await makeGatewayService({ provider: "openrouter", turns: [text("ok")] });
    await service.initialize();
    expect(service.promptBlockReason()).toBeUndefined();
  });

  it("names a missing API key", async () => {
    const { service } = await makeGatewayService({ provider: "openrouter", turns: [text("ok")], settings: { openrouterApiKey: "" } });
    await service.initialize();
    expect(service.promptBlockReason()).toMatch(/API key/);
  });

  it("matches what the run itself reports when the send is blocked", async () => {
    const { service } = await makeGatewayService({ provider: "openrouter", turns: [text("ok")], settings: { openrouterApiKey: "" } });
    await service.initialize();
    const reason = service.promptBlockReason();
    await service.sendPrompt("hello");
    expect(service.getError()).toContain(reason ?? "never");
    expect(service.getMessages()).toEqual([]);
  });
});
