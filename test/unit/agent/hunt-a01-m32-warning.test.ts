import { describe, expect, it } from "vitest";
import { makeGatewayService } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";

describe("A01-M32 price-unknown cap warning", () => {
  it("a slash/instruction spend warns when the cap cannot count an unpriced model", async () => {
    const { Notice } = await import("obsidian");
    const instances = (Notice as unknown as { instances: Array<{ message: string }> }).instances;
    const { service, gateway } = await makeGatewayService({
      turns: [text("ok")],
      settings: {
        openaiCompatibleModel: "unpriced-model",
        notifications: { enabled: true, costAlertUsd: 0, costCapUsd: 5, totalCapUsd: 0 },
      },
    });
    instances.length = 0;
    await service.invokeInstruction("Prefer concise updates.");
    expect(gateway.chatRequests).toHaveLength(1);
    const texts = instances.map((notice) => notice.message);
    expect(texts.some((message) => message.includes("spend limits cannot stop this conversation"))).toBe(true);
  });
});
