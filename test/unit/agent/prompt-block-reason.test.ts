import { describe, expect, it } from "vitest";
import type { AgentService } from "../../../src/agent/agent-service";
import { makeGatewayService } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";
import { costOf } from "../../support/agent-service-harness";

/** 1000 prompt + 500 completion tokens: $0.02 at the fake gateway's listed price. */
const USAGE = { prompt_tokens: 1000, completion_tokens: 500 };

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

  it("names the spend cap once a priced turn has reached it, and the blocked send never runs", async () => {
    const { service, settings, gateway } = await makeGatewayService({ turns: [text("ok", { usage: USAGE }), text("must not run")] });
    settings.notifications.costCapUsd = 0.01;
    await service.sendPrompt("one"); // allowed: the cost is 0 at send time
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(costOf(USAGE), 6);
    const reason = reasonOf(service);
    expect(reason).toMatch(/spend cap/i);
    await service.sendPrompt("two");
    expect(service.getError()).toContain(reason ?? "never");
    expect(gateway.chatRequests).toHaveLength(1);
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
