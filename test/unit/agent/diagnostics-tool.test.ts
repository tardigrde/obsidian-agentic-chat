import { describe, expect, it, vi } from "vitest";
import { makeGatewayService, vaultBackedApp } from "../../support/agent-service-harness";
import { AgentRuntimeResourceState } from "../../../src/agent/runtime-resource-state";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { ReadMemo } from "../../../src/vault/read-memo";
import { fail, text, tool } from "../../support/fake-gateway";

/** #768: the deferred `diagnostics` tool, through the real service and the wire. */

const toolNames = (body: Record<string, unknown> | undefined): string[] =>
  ((body?.tools as Array<{ function: { name: string } }> | undefined) ?? []).map((entry) => entry.function.name);

const SEARCH_THEN_CALL = [tool("search_tools", { query: "diagnostics" }, { id: "s1" }), tool("diagnostics", {}, { id: "d1" }), text("The gateway refused the call.")];

describe("the diagnostics tool", () => {
  it("is not in the default tool list: the prompt names it, search_tools loads it", async () => {
    const { service, gateway } = await makeGatewayService({ turns: SEARCH_THEN_CALL, app: vaultBackedApp().app });
    await service.sendPrompt("what is wrong?");
    const [first, second] = gateway.chatRequests.map((request) => request.body);
    expect(toolNames(first)).toContain("search_tools");
    expect(toolNames(first)).not.toContain("diagnostics");
    expect(JSON.stringify(first)).toContain("- diagnostics: ");
    expect(toolNames(second)).toContain("diagnostics");
  });

  it("tells the model what is broken and the fix, asks nobody, and saves no report", async () => {
    const confirmToolCall = vi.fn(async () => ({ approved: false, remember: false }));
    const { app, vault } = vaultBackedApp();
    vault.addDiskOnlyFolder(".agentic-plugins/broken");
    vault.addDiskOnlyFile(".agentic-plugins/broken/plugin.json", "{");
    const { service, gateway, adapter } = await makeGatewayService({
      turns: SEARCH_THEN_CALL,
      settings: { plugins: { ...DEFAULT_SETTINGS.plugins, enabled: { broken: true } } },
      app,
      confirmToolCall,
    });
    await service.sendPrompt("what is wrong?");
    expect(service.getMessages().find((message) => message.role === "toolResult" && message.toolName === "diagnostics")).toMatchObject({ isError: false });
    const sent = JSON.stringify(gateway.chatRequests.at(-1)?.body);
    expect(sent).toContain("did not load. Fix: Open .agentic-plugins/broken and fix its plugin.json");
    expect(confirmToolCall).not.toHaveBeenCalled();
    const { files } = await adapter.list("sessions");
    expect((await adapter.read(files[0])).split("\n").filter((line) => line.includes('"type":"diagnostics"'))).toEqual([]);
  });

  it("holds no error of an earlier run: it can quote a key that the settings no longer hold", async () => {
    const { service, gateway, settings } = await makeGatewayService({
      turns: [fail(400, "the key odd.gateway.key is not allowed here"), ...SEARCH_THEN_CALL],
      settings: { openaiCompatibleApiKey: "odd.gateway.key" },
      app: vaultBackedApp().app,
    });
    await service.sendPrompt("hello");
    expect(service.getError()).toContain("is not allowed here");
    settings.openaiCompatibleApiKey = "new.gateway.key";
    await service.sendPrompt("why did that fail?");
    const sent = JSON.stringify(gateway.chatRequests.at(-1)?.body);
    expect(sent).not.toContain("odd.gateway.key");
    expect(sent).not.toContain("is not allowed here");
    expect(sent).toContain("The error of an earlier message and the full error text of a server are not in this report.");
  });

  it("only reads: no settings save, no reload of plugins or servers", async () => {
    const { app } = vaultBackedApp();
    const { service, settings } = await makeGatewayService({ turns: [text("ok")], app });
    await service.initialize();
    const saveSettings = vi.fn();
    const webFetch = vi.fn();
    const state = new AgentRuntimeResourceState({ app, getSettings: () => settings, readMemo: new ReadMemo(), webFetch, saveSettings, doctorSource: service });
    const reload = vi.spyOn(state, "reload");
    const before = JSON.stringify(settings);
    const [search] = state.prepareTurn(settings, "fake-model").tools.filter((entry) => entry.name === "search_tools");
    await search.execute("s1", { query: "diagnostics" } as never);
    const loaded = state.prepareTurn(settings, "fake-model").tools.find((entry) => entry.name === "diagnostics");
    expect(JSON.stringify(await loaded?.execute("d1", {} as never))).toContain("Status:");
    expect(saveSettings).not.toHaveBeenCalled();
    expect(webFetch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(JSON.stringify(settings)).toBe(before);
  });
});
