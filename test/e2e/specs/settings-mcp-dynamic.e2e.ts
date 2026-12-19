import { browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { createServer, type Server } from "node:http";
import {
  clickConfirmModalButton,
  clickMcpAddButton,
  closeAgenticChatSettings,
  openAgenticChatSettings,
  openMcpAdvancedFolds,
  readAgenticChatSettings,
  readSettingsBodyText,
  selectSettingsTab,
  setSettingSelect,
  setSettingTextByPlaceholder,
  setSettingToggle,
  waitForAgenticChatSetting,
  waitForMcpAddRow,
  waitForSetting,
} from "../support/settings-ui";
import { expectUserSees } from "../support/visible";

interface SettingsSnapshot {
  mcp: { enabled: boolean };
  plugins: {
    folder: string;
    mcpState?: Record<string, { knownTools?: Array<{ name: string }> }>;
  };
}

const PACKAGE_NAME = "e2e-local";
const PACKAGE_PATH = `.agentic-plugins/${PACKAGE_NAME}`;

function startMcpStub(): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      let message: { id?: number | string; method?: string };
      try {
        message = JSON.parse(body) as { id?: number | string; method?: string };
      } catch {
        response.writeHead(400);
        response.end();
        return;
      }
      if (message.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-11-25",
              serverInfo: { name: "e2e-mcp", version: "1.0.0" },
              capabilities: { tools: {} },
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "echo",
                    title: "Echo",
                    description: "Echo text back",
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  },
                ],
              }
            : {};
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("MCP stub did not bind");
      resolve({ server, url: `http://127.0.0.1:${address.port}/mcp` });
    });
  });
}

describe("settings MCP dynamic rows", function () {
  let stub: Server;
  let url = "";

  before(async function () {
    const started = await startMcpStub();
    stub = started.server;
    url = started.url;

    await browser.executeObsidian(async ({ app }, packagePath) => {
      const existing = app.vault.getAbstractFileByPath(packagePath);
      if (existing) await app.vault.delete(existing, true);
      const plugin = (app as unknown as {
        plugins?: {
          plugins?: Record<string, { settings?: { mcp?: { enabled?: boolean } }; saveSettings?: () => Promise<void> }>;
        };
      }).plugins?.plugins?.["agentic-chat"];
      if (plugin?.settings?.mcp) {
        plugin.settings.mcp.enabled = false;
        await plugin.saveSettings?.();
      }
    }, PACKAGE_PATH);

    await openAgenticChatSettings();
    await selectSettingsTab("Advanced");
    // Toggle through the UI so the declarative tab rebuilds its definitions.
    await setSettingToggle("Enable MCP", true);
    await waitForMcpAddRow();
  });

  after(async function () {
    await closeAgenticChatSettings();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it("adds a server, tests it, and removes its package", async function () {
    this.timeout(60_000);

    await setSettingTextByPlaceholder("Server name", PACKAGE_NAME);
    await setSettingTextByPlaceholder("MCP endpoint URL", url);
    await clickMcpAddButton("Add MCP server");

    await waitForSetting("Approval");
    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return Object.keys(snapshot.plugins.mcpState ?? {}).some((id) => id.includes("e2e_local"));
    }, "MCP package did not create a server state row");

    const clicked = await browser.execute(() => {
      const header = document.querySelector<HTMLElement>(".agentic-chat-mcp-server-header");
      const button = Array.from(header?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
        (candidate) => candidate.innerText.trim() === "Test connection",
      );
      if (!button) return false;
      button.click();
      return true;
    });
    expect(clicked).toBe(true);

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return Object.values(snapshot.plugins.mcpState ?? {}).some((state) =>
        state.knownTools?.some((tool) => tool.name === "echo"),
      );
    }, "Test connection did not cache the discovered MCP tool");
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            document.querySelector(".agentic-chat-mcp-server-header")?.textContent?.includes("last test: connected") ??
            false,
        ),
      { timeout: 10_000, timeoutMsg: "the server row did not show 'last test: connected' after Test connection" },
    );
    await openMcpAdvancedFolds();
    await waitForSetting("Tool approvals");

    // U7 #5: the server's own Remove button is enabled for a package that holds only
    // this server, asks first, then removes the package (it was disabled and silent).
    const removeEnabled = await browser.execute(() => {
      const header = document.querySelector<HTMLElement>(".agentic-chat-mcp-server-header");
      const button = Array.from(header?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
        (candidate) => candidate.innerText.trim() === "Remove",
      );
      if (!button || button.disabled) return false;
      button.click();
      return true;
    });
    expect(removeEnabled).toBe(true);
    // Cancelling keeps the server.
    await clickConfirmModalButton("Cancel");
    expect(Object.keys((await readAgenticChatSettings<SettingsSnapshot>()).plugins.mcpState ?? {}).some((id) => id.includes("e2e_local"))).toBe(true);
    await browser.execute(() => {
      const header = document.querySelector<HTMLElement>(".agentic-chat-mcp-server-header");
      Array.from(header?.querySelectorAll<HTMLButtonElement>("button") ?? [])
        .find((candidate) => candidate.innerText.trim() === "Remove")
        ?.click();
    });
    await clickConfirmModalButton("Remove");

    await browser.waitUntil(
      async () => {
        const settings = await readAgenticChatSettings<SettingsSnapshot>();
        return Object.keys(settings.plugins.mcpState ?? {}).every((id) => !id.includes("e2e_local"));
      },
      { timeout: 10_000, timeoutMsg: "Removing the package left its MCP state behind" },
    );
    const settingsAfter = await readAgenticChatSettings<SettingsSnapshot>();
    expect("servers" in settingsAfter.mcp).toBe(false);
  });

  it("names a disabled package that holds MCP servers instead of saying there are none (A12-M28)", async function () {
    this.timeout(30_000);
    await closeAgenticChatSettings();
    const setPackage = async (add: boolean): Promise<void> => {
      await browser.executeObsidian(async ({ app }, shouldAdd) => {
        const plugin = (app as unknown as {
          plugins: {
            plugins: Record<
              string,
              {
                settings: { mcp: { enabled: boolean }; plugins: { enabled: Record<string, boolean>; mcpState: Record<string, unknown> } };
                pluginService?: { generateMcpServerPackage: (input: { serverName: string; url: string }) => Promise<{ rootPath: string }> };
                saveSettings: () => Promise<void>;
              }
            >;
          };
        }).plugins.plugins["agentic-chat"];
        const folder = ".agentic-plugins/e2e-off-pkg";
        const existing = app.vault.getAbstractFileByPath(folder);
        if (existing) await app.vault.delete(existing, true);
        for (const id of Object.keys(plugin.settings.plugins.mcpState)) if (id.includes("e2e_off_pkg")) delete plugin.settings.plugins.mcpState[id];
        delete plugin.settings.plugins.enabled["e2e-off-pkg"];
        if (shouldAdd) {
          plugin.settings.mcp.enabled = true;
          if (!plugin.pluginService) throw new Error("pluginService is unavailable");
          await plugin.pluginService.generateMcpServerPackage({ serverName: "e2e-off-pkg", url: "https://mcp.example.com/mcp" });
          plugin.settings.plugins.enabled["e2e-off-pkg"] = false;
        }
        await plugin.saveSettings();
      }, add);
    };
    await setPackage(true);
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
      await browser.waitUntil(async () => (await readSettingsBodyText()).includes('"e2e-off-pkg"'), {
        timeout: 5_000,
        timeoutMsg: "the MCP section does not name the disabled package",
      });
      const body = await readSettingsBodyText();
      expect(body).toContain("MCP server in disabled plugin package");
      expect(body).not.toContain("No MCP servers.");
    } finally {
      await closeAgenticChatSettings();
      await setPackage(false);
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
    }
  });

  it("says why an address is refused, and when a taken name was changed", async function () {
    const notices = async (): Promise<string> =>
      await browser.execute(() => Array.from(document.querySelectorAll(".notice")).map((el) => el.textContent ?? "").join("\n"));
    const add = async (address: string): Promise<void> => {
      await setSettingTextByPlaceholder("Server name", "e2e-taken");
      await setSettingTextByPlaceholder("MCP endpoint URL", address);
      await clickMcpAddButton("Add MCP server");
    };
    // The settings window is still open from the test above.
    try {
      await add("not-a-url");
      await browser.waitUntil(async () => (await notices()).includes("must be a valid absolute URL"), { timeoutMsg: "no reason for the bad address" });
      await add(url);
      await waitForSetting("Approval");
      await add(url);
      await browser.waitUntil(async () => (await notices()).includes('"e2e-taken" was taken.'), { timeoutMsg: "no word about the changed name" });
    } finally {
      await browser.executeObsidian(async ({ app }) => {
        for (const folder of [".agentic-plugins/e2e-taken", ".agentic-plugins/e2e-taken-2"]) await app.vault.adapter.rmdir(folder, true).catch(() => undefined);
      });
    }
  });

  it("offers one sign-in button for an OAuth server before the first sign-in", async function () {
    await closeAgenticChatSettings();
    const setSignInServer = async (add: boolean): Promise<void> => {
      await browser.executeObsidian(async ({ app }, shouldAdd) => {
        const plugin = (app as unknown as {
          plugins: {
            plugins: Record<
              string,
              {
                settings: { mcp: { enabled: boolean }; plugins: { mcpState: Record<string, Record<string, unknown>> } };
                pluginService?: { generateMcpServerPackage: (input: { serverName: string; url: string }) => Promise<{ rootPath: string }> };
                saveSettings: () => Promise<void>;
              }
            >;
          };
        }).plugins.plugins["agentic-chat"];
        const folder = ".agentic-plugins/e2e-signin";
        const existing = app.vault.getAbstractFileByPath(folder);
        if (existing) await app.vault.delete(existing, true);
        const stateId = Object.keys(plugin.settings.plugins.mcpState).find((id) => id.includes("e2e_signin"));
        if (stateId) delete plugin.settings.plugins.mcpState[stateId];
        if (shouldAdd) {
          plugin.settings.mcp.enabled = true;
          if (!plugin.pluginService) throw new Error("pluginService is unavailable");
          const before = new Set(Object.keys(plugin.settings.plugins.mcpState));
          await plugin.pluginService.generateMcpServerPackage({
            serverName: "e2e-signin",
            url: "https://mcp.example.com/mcp",
          });
          const id = Object.keys(plugin.settings.plugins.mcpState).find((candidate) => !before.has(candidate));
          if (!id) throw new Error("generated MCP package did not create state");
          plugin.settings.plugins.mcpState[id].authType = "oauth"; // no token yet
        }
        await plugin.saveSettings();
      }, add);
    };
    const labels = async (): Promise<string[]> =>
      await browser.execute(() => Array.from(document.querySelectorAll("button")).map((b) => b.innerText.trim()));
    await setSignInServer(true);
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
      await browser.waitUntil(async () => (await labels()).includes("Authenticate & test"), { timeout: 5_000, timeoutMsg: "no sign-in button" });
      expect(await labels()).not.toContain("Re-authenticate");
    } finally {
      await closeAgenticChatSettings();
      await setSignInServer(false);
    }
  });

  it("shows the OAuth banner for a bare MCP server whose 401 advertises resource_metadata (no auto-redirect)", async function () {
    this.timeout(30_000);
    // Moved from composio-install.e2e.ts (#393 T13). A pending OAuth challenge
    // stands in for the 401: the banner must offer "Authenticate & test" and
    // must not start a redirect by itself.
    await closeAgenticChatSettings();
    const setServer = async (add: boolean): Promise<void> => {
      await browser.executeObsidian(async ({ app }, shouldAdd) => {
        const plugin = (app as unknown as {
          plugins: {
            plugins: Record<
              string,
              {
                settings: { mcp: { enabled: boolean }; plugins: { mcpState: Record<string, Record<string, unknown>> } };
                pluginService?: { generateMcpServerPackage: (input: { serverName: string; url: string }) => Promise<{ rootPath: string }> };
                saveSettings: () => Promise<void>;
              }
            >;
          };
        }).plugins.plugins["agentic-chat"];
        const folder = ".agentic-plugins/e2e-bare-oauth";
        const existing = app.vault.getAbstractFileByPath(folder);
        if (existing) await app.vault.delete(existing, true);
        const stateId = Object.keys(plugin.settings.plugins.mcpState).find((id) => id.includes("e2e_bare_oauth"));
        if (stateId) delete plugin.settings.plugins.mcpState[stateId];
        if (shouldAdd) {
          plugin.settings.mcp.enabled = true;
          if (!plugin.pluginService) throw new Error("pluginService is unavailable");
          const before = new Set(Object.keys(plugin.settings.plugins.mcpState));
          await plugin.pluginService.generateMcpServerPackage({
            serverName: "e2e-bare-oauth",
            url: "https://mcp.example.com/mcp",
          });
          const id = Object.keys(plugin.settings.plugins.mcpState).find((candidate) => !before.has(candidate));
          if (!id) throw new Error("generated MCP package did not create state");
          const state = plugin.settings.plugins.mcpState[id];
          state.pendingOAuthChallenge =
            'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"';
          state.pendingOAuthResourceUrl = "https://mcp.example.com/.well-known/oauth-protected-resource";
        }
        await plugin.saveSettings();
      }, add);
    };
    await setServer(true);
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
      await browser.waitUntil(
        async () =>
          await browser.execute(() => {
            const text = document.body.textContent ?? "";
            const button = Array.from(document.querySelectorAll("button")).some((b) => b.innerText.trim() === "Authenticate & test");
            return text.includes("requires OAuth") && button;
          }),
        { timeout: 5_000, timeoutMsg: "the bare MCP OAuth banner or its Authenticate & test button did not render" },
      );
    } finally {
      await closeAgenticChatSettings();
      await setServer(false);
    }
  });

  it("keeps the focus while the user types an MCP auth header name (A11-M17)", async function () {
    this.timeout(30_000);
    await closeAgenticChatSettings();
    const setServer = async (add: boolean): Promise<void> => {
      await browser.executeObsidian(async ({ app }, shouldAdd) => {
        const plugin = (app as unknown as {
          plugins: {
            plugins: Record<
              string,
              {
                settings: { mcp: { enabled: boolean }; plugins: { mcpState: Record<string, Record<string, unknown>> } };
                pluginService?: { generateMcpServerPackage: (input: { serverName: string; url: string }) => Promise<{ rootPath: string }> };
                saveSettings: () => Promise<void>;
              }
            >;
          };
        }).plugins.plugins["agentic-chat"];
        const folder = ".agentic-plugins/e2e-header";
        const existing = app.vault.getAbstractFileByPath(folder);
        if (existing) await app.vault.delete(existing, true);
        for (const id of Object.keys(plugin.settings.plugins.mcpState)) if (id.includes("e2e_header")) delete plugin.settings.plugins.mcpState[id];
        if (shouldAdd) {
          plugin.settings.mcp.enabled = true;
          if (!plugin.pluginService) throw new Error("pluginService is unavailable");
          const before = new Set(Object.keys(plugin.settings.plugins.mcpState));
          await plugin.pluginService.generateMcpServerPackage({ serverName: "e2e-header", url: "https://mcp.example.com/mcp" });
          const id = Object.keys(plugin.settings.plugins.mcpState).find((candidate) => !before.has(candidate));
          if (!id) throw new Error("generated MCP package did not create state");
          plugin.settings.plugins.mcpState[id].authType = "header";
          plugin.settings.plugins.mcpState[id].authHeaderName = "";
        }
        await plugin.saveSettings();
      }, add);
    };
    await setServer(true);
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
      // Packages load after the tab opens: a fold opened before the card exists stays closed.
      await browser.waitUntil(
        async () =>
          await browser.execute(() =>
            Array.from(document.querySelectorAll(".agentic-chat-mcp-server-header")).some((header) => header.textContent?.includes("e2e-header")),
          ),
        { timeout: 5_000, timeoutMsg: "no e2e-header MCP card" },
      );
      await openMcpAdvancedFolds();
      await waitForSetting("Auth header");
      await browser.execute(() => {
        const row = Array.from(document.querySelectorAll<HTMLElement>(".setting-item")).find(
          (item) => item.querySelector(".setting-item-name")?.textContent === "Auth header",
        );
        row?.querySelector<HTMLInputElement>("input")?.focus();
      });
      await browser.keys("X-Api-Key");
      const focused = await browser.execute(() => {
        const active = document.activeElement as HTMLInputElement | null;
        const row = active?.closest(".setting-item");
        return { name: row?.querySelector(".setting-item-name")?.textContent ?? "", value: active?.value ?? "" };
      });
      expect(focused).toEqual({ name: "Auth header", value: "X-Api-Key" });
    } finally {
      await closeAgenticChatSettings();
      await setServer(false);
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
    }
  });

  it("offers Test connection but no Refresh tools on a disabled MCP server", async function () {
    this.timeout(30_000);
    await closeAgenticChatSettings();
    const setServer = async (add: boolean): Promise<void> => {
      await browser.executeObsidian(async ({ app }, shouldAdd) => {
        const plugin = (app as unknown as {
          plugins: {
            plugins: Record<
              string,
              {
                settings: { mcp: { enabled: boolean }; plugins: { mcpState: Record<string, Record<string, unknown>> } };
                pluginService?: { generateMcpServerPackage: (input: { serverName: string; url: string }) => Promise<{ rootPath: string }> };
                saveSettings: () => Promise<void>;
              }
            >;
          };
        }).plugins.plugins["agentic-chat"];
        const folder = ".agentic-plugins/e2e-disabled";
        const existing = app.vault.getAbstractFileByPath(folder);
        if (existing) await app.vault.delete(existing, true);
        const stateId = Object.keys(plugin.settings.plugins.mcpState).find((id) => id.includes("e2e_disabled"));
        if (stateId) delete plugin.settings.plugins.mcpState[stateId];
        if (shouldAdd) {
          plugin.settings.mcp.enabled = true;
          if (!plugin.pluginService) throw new Error("pluginService is unavailable");
          const before = new Set(Object.keys(plugin.settings.plugins.mcpState));
          await plugin.pluginService.generateMcpServerPackage({
            serverName: "e2e-disabled",
            url: "https://mcp.example.com/mcp",
          });
          const id = Object.keys(plugin.settings.plugins.mcpState).find((candidate) => !before.has(candidate));
          if (!id) throw new Error("generated MCP package did not create state");
          plugin.settings.plugins.mcpState[id].enabled = false;
        }
        await plugin.saveSettings();
      }, add);
    };
    const cardLabels = async (): Promise<string[] | null> =>
      await browser.execute(() => {
        const card = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-mcp-card")).find((candidate) =>
          candidate.querySelector(".agentic-chat-mcp-server-header")?.textContent?.includes("e2e-disabled"),
        );
        return card ? Array.from(card.querySelectorAll("button")).map((b) => b.innerText.trim()) : null;
      });
    await setServer(true);
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
      await browser.waitUntil(async () => (await cardLabels())?.includes("Test connection") ?? false, { timeout: 5_000, timeoutMsg: "no Test connection button on the e2e-disabled card" });
      await openMcpAdvancedFolds();
      await waitForSetting("Tool approvals");
      expect(await cardLabels()).not.toContain("Refresh tools");
    } finally {
      await closeAgenticChatSettings();
      await setServer(false);
    }
  });

  it("shows a known tool's approval row and the sibling legacy hint; the row saves a per-MCP policy", async function () {
    this.timeout(30_000);
    await closeAgenticChatSettings();
    const seed = async (add: boolean): Promise<string> =>
      await browser.executeObsidian(async ({ app }, shouldSeed) => {
        const plugin = (app as unknown as {
          plugins: {
            plugins: Record<
              string,
              {
                settings: {
                  mcp: { enabled: boolean };
                  approval: { perTool: Record<string, string>; perMcpTool?: Record<string, Record<string, string>> };
                  plugins: { mcpState: Record<string, Record<string, unknown>> };
                };
                pluginService?: {
                  generateMcpServerPackage: (input: { serverName: string; url: string }) => Promise<{ rootPath: string }>;
                };
                saveSettings: () => Promise<void>;
              }
            >;
          };
        }).plugins.plugins["agentic-chat"];
        const folder = ".agentic-plugins/e2e-approval";
        const existing = app.vault.getAbstractFileByPath(folder);
        if (existing) await app.vault.delete(existing, true);
        for (const id of Object.keys(plugin.settings.plugins.mcpState)) {
          if (!id.includes("e2e_approval")) continue;
          delete plugin.settings.plugins.mcpState[id];
          delete plugin.settings.approval.perMcpTool?.[id];
          for (const key of Object.keys(plugin.settings.approval.perTool)) {
            if (key.startsWith(`mcp__${id}__`)) delete plugin.settings.approval.perTool[key];
          }
        }
        let id = "";
        if (shouldSeed) {
          plugin.settings.mcp.enabled = true;
          plugin.settings.approval.perMcpTool ??= {};
          if (!plugin.pluginService) throw new Error("pluginService is unavailable");
          const before = new Set(Object.keys(plugin.settings.plugins.mcpState));
          await plugin.pluginService.generateMcpServerPackage({
            serverName: "e2e-approval",
            url: "https://mcp.example.com/mcp",
          });
          id = Object.keys(plugin.settings.plugins.mcpState).find((candidate) => !before.has(candidate)) ?? "";
          if (!id) throw new Error("generated MCP package did not create state");
          const state = plugin.settings.plugins.mcpState[id];
          state.enabled = true;
          state.lastUrl = "https://mcp.example.com/mcp";
          state.knownTools = [
            { name: "foo-bar", localName: `mcp__${id}__foo_bar`, title: "foo-bar", readOnlyHint: false },
            { name: "foo_bar", localName: `mcp__${id}__foo_bar_2`, title: "foo_bar", readOnlyHint: false },
          ];
          state.enabledTools = [];
          state.disabledTools = [];
          plugin.settings.approval.perTool[`mcp__${id}__foo_bar_2`] = "deny";
        }
        await plugin.saveSettings();
        return id;
      }, add);
    const id = await seed(true);
    expect(id).not.toBe("");
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
      await waitForSetting("Enable MCP");
      await browser.waitUntil(async () => (await readSettingsBodyText()).includes("e2e-approval"), {
        timeout: 5_000,
        timeoutMsg: "the seeded MCP server card did not render",
      });
      await openMcpAdvancedFolds();
      await waitForSetting("foo-bar");
      const hint = `legacy deny from mcp__${id}__foo_bar_2 applies to this family`;
      await browser.waitUntil(async () => (await readSettingsBodyText()).includes(hint), {
        timeout: 5_000,
        timeoutMsg: "the legacy sibling hint did not render",
      });
      const toolRows = await browser.execute((serverId) => {
        const rows = Array.from(document.querySelectorAll<HTMLElement>(".setting-item"));
        return rows.filter((row) =>
          row.querySelector<HTMLElement>(".setting-item-description")?.textContent?.includes(`mcp__${serverId}__`),
        ).length;
      }, id);
      expect(toolRows).toBe(2);
      const markedRow = await browser.execute(() => {
        const row = Array.from(document.querySelectorAll<HTMLElement>(".setting-item")).find(
          (candidate) =>
            candidate.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === "foo-bar" &&
            candidate.querySelector("select") !== null,
        );
        row?.setAttribute("data-e2e-approval-row", "foo-bar");
        return Boolean(row);
      });
      expect(markedRow).toBe(true);
      await expectUserSees('[data-e2e-approval-row="foo-bar"]');
      const marked = await browser.execute((expectedHint) => {
        const row = Array.from(document.querySelectorAll<HTMLElement>(".setting-item")).find((candidate) =>
          candidate.querySelector<HTMLElement>(".setting-item-description")?.textContent?.includes(expectedHint),
        );
        row?.setAttribute("data-e2e-target", "mcp-legacy-hint");
        return Boolean(row);
      }, hint);
      expect(marked).toBe(true);
      await expectUserSees('[data-e2e-target="mcp-legacy-hint"]');
      await setSettingSelect("foo-bar", "allow");
      await waitForAgenticChatSetting((settings) => {
        const snapshot = settings as unknown as {
          approval?: { perMcpTool?: Record<string, Record<string, string>> };
        };
        return snapshot.approval?.perMcpTool?.[id]?.["foo-bar"] === "allow";
      }, "the per-tool MCP approval row did not save the remote tool policy");
    } finally {
      await closeAgenticChatSettings();
      await seed(false);
    }
  });
});
