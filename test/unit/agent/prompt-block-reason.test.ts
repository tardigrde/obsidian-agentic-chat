import { describe, expect, it } from "vitest";
import type { AgentService } from "../../../src/agent/agent-service";
import { makeGatewayService } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";

/** Through a cast: a missing method must fail an assertion, not throw (the witness needs a red run that reaches one). */
const reasonOf = (service: AgentService): string | undefined =>
  (service as unknown as { promptBlockReason?: () => string | undefined }).promptBlockReason?.();

/** The real service answers "can a prompt start?" before a caller does anything it cannot undo (A01-M6). */
describe("AgentService.promptBlockReason", () => {
  it("is undefined when a prompt can start", async () => {
    const { service } = await makeGatewayService({ provider: "openrouter", turns: [text("ok")] });
    await service.initialize();
    expect(reasonOf(service)).toBeUndefined();
  });

  it("names a missing API key", async () => {
    const { service } = await makeGatewayService({ provider: "openrouter", turns: [text("ok")], settings: { openrouterApiKey: "" } });
    await service.initialize();
    expect(reasonOf(service)).toMatch(/API key/);
  });

  it("matches what the run itself reports when the send is blocked", async () => {
    const { service } = await makeGatewayService({ provider: "openrouter", turns: [text("ok")], settings: { openrouterApiKey: "" } });
    await service.initialize();
    const reason = reasonOf(service);
    await service.sendPrompt("hello");
    expect(service.getError()).toContain(reason ?? "never");
    expect(service.getMessages()).toEqual([]);
  });
});
