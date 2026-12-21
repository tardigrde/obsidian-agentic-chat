import { browser } from "@wdio/globals";
import { sendPrompt, waitForTranscript } from "../support/chat";
import { clickMcpAddButton, closeAgenticChatSettings, openAgenticChatSettings, selectSettingsTab, setSettingTextByPlaceholder, waitForMcpAddRow, waitForSetting } from "../support/settings-ui";
import { startMcpStub, stopMcpStub } from "../support/mcp-stub";
import type { Scenario } from "../support/scenario";
import type { WireRequestLike } from "../../support/scenario-oracles";
import { text, tool } from "../../support/fake-gateway";

/**
 * MCP claims on the wire: the model sees an MCP tool only when MCP is on and
 * the server is enabled. A real stub server answers tools/list, so a tool that
 * reaches the model proves the whole path: package, setting, connection.
 */

const PACKAGE = "e2e-mcp";

/** The vault package with one MCP server, as a user would drop it into the plugins folder. */
async function installStubPackage(url: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, args) => {
      const root = `.agentic-plugins/${args.name}`;
      const adapter = app.vault.adapter;
      if (!(await adapter.exists(root))) await adapter.mkdir(root);
      await adapter.write(`${root}/plugin.json`, JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: args.name }));
      await adapter.write(
        `${root}/mcp.json`,
        JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { stub: { type: "streamable-http", url: args.url } } }),
      );
      const plugin = (app as unknown as {
        plugins: { plugins: Record<string, { settings: { plugins: { enabled: Record<string, boolean> } }; saveSettings: () => Promise<void>; pluginService: { invalidate: () => void } }> };
      }).plugins.plugins["agentic-chat"];
      plugin.settings.plugins.enabled[args.name] = true;
      plugin.pluginService.invalidate();
      await plugin.saveSettings();
    },
    { name: PACKAGE, url },
  );
}

async function removeStubPackage(): Promise<void> {
  await browser.executeObsidian(async ({ app }, name) => {
    const root = `.agentic-plugins/${name}`;
    if (await app.vault.adapter.exists(root)) await app.vault.adapter.rmdir(root, true);
  }, PACKAGE);
}

/** Add the server the way a user does: Settings, Advanced, "Add MCP server". A generated server starts enabled. */
async function addServerInSettings(url: string): Promise<void> {
  await openAgenticChatSettings();
  try {
    await selectSettingsTab("Advanced");
    await waitForMcpAddRow();
    await setSettingTextByPlaceholder("Server name", PACKAGE);
    await setSettingTextByPlaceholder("MCP endpoint URL", url);
    await clickMcpAddButton("Add MCP server");
    await waitForSetting("Approval");
  } finally {
    await closeAgenticChatSettings();
  }
}

async function setMcpEnabled(enabled: boolean): Promise<void> {
  await browser.executeObsidian(async ({ app }, value) => {
    const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { mcp: { enabled: boolean } }; saveSettings: () => Promise<void> }> } }).plugins.plugins["agentic-chat"];
    plugin.settings.mcp.enabled = value;
    await plugin.saveSettings();
  }, enabled);
}

/** The system prompt lists a deferred MCP server as 'MCP server "<package>: <server>"'. */
const listsMcpServer = (request: WireRequestLike | undefined): boolean => JSON.stringify(request?.body ?? {}).includes('MCP server \\"');

const mcpToolNames = (request: WireRequestLike | undefined): string[] =>
  ((request?.body?.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((entry) => entry.function?.name ?? "").filter((name) => name.startsWith("mcp__"));

export const mcpOnAddedServerOffersTool: Scenario = {
  id: "MCP-added-server-offers-tool",
  claims: ["MCP-1"],
  settings: { mcp: { enabled: true } },
  vault: {},
  // MCP tools are deferred: the prompt lists the server, the model loads its tool with search_tools.
  turns: [tool("search_tools", { query: "echo" }, { id: "call_s1" }), text("I can use echo.")],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      await sendPrompt("use the server");
      await waitForTranscript("I can use echo.", 30_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["I can use echo."],
    vault: {},
    wire: {
      requests: 2,
      // The control for the scenarios below: with MCP on and a server added, the prompt lists it and the loaded tool reaches the model.
      custom: (requests) => {
        const failures: string[] = [];
        if (!listsMcpServer(requests[0])) failures.push("wire: the prompt does not list the added MCP server");
        if (mcpToolNames(requests[0]).length > 0) failures.push("wire: an MCP tool was offered before search_tools loaded it");
        if (!mcpToolNames(requests[1]).some((name) => name.endsWith("echo"))) failures.push("wire: the loaded echo tool did not reach the model");
        return failures;
      },
    },
  },
};

export const mcpOffHidesEnabledServer: Scenario = {
  id: "MCP-off-offers-no-tool",
  claims: ["MCP-1"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [text("No tools from MCP.")],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      // The server is added and enabled, then the user turns MCP off: the model must not hear of it.
      await setMcpEnabled(false);
      await sendPrompt("anything");
      await waitForTranscript("No tools from MCP.", 30_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["No tools from MCP."],
    vault: {},
    wire: {
      requests: 1,
      custom: (requests) => (listsMcpServer(requests[0]) || mcpToolNames(requests[0]).length > 0 ? ["wire: MCP is off, yet the model was told about an MCP server or tool"] : []),
    },
  },
};

export const mcpImportedStartsDisabled: Scenario = {
  id: "MCP-imported-starts-disabled",
  claims: ["MCP-4"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [text("Nothing from the imported server.")],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await installStubPackage(stub.url);
      await sendPrompt("anything");
      await waitForTranscript("Nothing from the imported server.", 30_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["Nothing from the imported server."],
    vault: {},
    wire: {
      requests: 1,
      custom: (requests) => (listsMcpServer(requests[0]) || mcpToolNames(requests[0]).length > 0 ? ["wire: an imported server reached the model before the user enabled it"] : []),
    },
  },
};
