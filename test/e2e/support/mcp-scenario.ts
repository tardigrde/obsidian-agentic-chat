import { browser } from "@wdio/globals";
import { clickMcpAddButton, closeAgenticChatSettings, focusMainWindow, focusSettingsWindow, openAgenticChatSettings, openMcpAdvancedFolds, selectSettingsTab, setSettingSelect, setSettingTextByPlaceholder, waitForMcpAddRow, waitForSetting } from "./settings-ui";
import type { McpStubHandle } from "./mcp-stub";
import type { WireRequestLike } from "../../support/scenario-oracles";

/** Helpers the MCP scenarios share: the stub's package, adding a server as a user does, and reading the wire. */

export const PACKAGE = "e2e-mcp";

/** The vault package with one MCP server, as a user would drop it into the plugins folder. */
export async function installStubPackage(url: string): Promise<void> {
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

export async function removeStubPackage(): Promise<void> {
  await browser.executeObsidian(async ({ app }, name) => {
    const root = `.agentic-plugins/${name}`;
    if (await app.vault.adapter.exists(root)) await app.vault.adapter.rmdir(root, true);
  }, PACKAGE);
}

/** Add the server the way a user does: Settings, Advanced, "Add MCP server". A generated server starts enabled. */
export async function addServerInSettings(url: string): Promise<void> {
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

export async function setMcpEnabled(enabled: boolean): Promise<void> {
  await browser.executeObsidian(async ({ app }, value) => {
    const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { mcp: { enabled: boolean } }; saveSettings: () => Promise<void> }> } }).plugins.plugins["agentic-chat"];
    plugin.settings.mcp.enabled = value;
    await plugin.saveSettings();
  }, enabled);
}

/** The system prompt lists a deferred MCP server as 'MCP server "<package>: <server>"'. */
export const listsMcpServer = (request: WireRequestLike | undefined): boolean => JSON.stringify(request?.body ?? {}).includes('MCP server \\"');

export const mcpToolNames = (request: WireRequestLike | undefined): string[] =>
  ((request?.body?.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((entry) => entry.function?.name ?? "").filter((name) => name.startsWith("mcp__"));

/** Obsidian's phone build is not available here: flip the flag the plugin reads (`Platform.isMobileApp`) so sign-in takes the phone path (the obsidian:// callback and a link in a notice). */
export async function setMobilePlatform(on: boolean): Promise<void> {
  await focusMainWindow();
  await browser.executeObsidian(({ obsidian }, value) => {
    (obsidian.Platform as { isMobileApp: boolean }).isMobileApp = value;
  }, on);
}

export async function settingsButtons(): Promise<string[]> {
  await focusSettingsWindow();
  return await browser.execute(() => Array.from(document.querySelectorAll("button")).map((button) => button.innerText.trim()));
}

export async function waitForSettingsButton(text: string, timeoutMs = 15_000): Promise<void> {
  try {
    await browser.waitUntil(async () => (await settingsButtons()).includes(text), { timeout: timeoutMs });
  } catch {
    const notices = await browser.execute(() => Array.from(document.querySelectorAll(".notice")).map((notice) => (notice as HTMLElement).innerText));
    throw new Error(`no "${text}" button in settings; buttons: ${JSON.stringify(await settingsButtons())}; notices: ${JSON.stringify(notices)}`);
  }
}

export async function clickSettingsButton(text: string): Promise<void> {
  await waitForSettingsButton(text);
  await focusSettingsWindow();
  await browser.execute((label) => {
    const button = Array.from(document.querySelectorAll("button")).find((candidate) => candidate.innerText.trim() === label);
    if (!button) throw new Error(`button "${label}" not found`);
    button.click();
  }, text);
}

/** The sign-in page link the phone notice offers (what the user would tap). */
export async function readSignInLink(timeoutMs = 20_000): Promise<URL> {
  let href = "";
  const find = (): string => document.querySelector<HTMLAnchorElement>("a.agentic-chat-signin-open")?.href ?? "";
  await browser.waitUntil(
    async () => {
      // The notice shows in the window the user is in: the settings window while it is open.
      for (const focus of [focusSettingsWindow, focusMainWindow]) {
        await focus().catch(() => undefined);
        href = await browser.execute(find);
        if (href) return true;
      }
      return false;
    },
    { timeout: timeoutMs, timeoutMsg: "the sign-in notice with its link did not appear" },
  );
  return new URL(href);
}

/** What Obsidian does when the browser returns to `obsidian://agentic-chat-mcp-oauth?...`: call the handler the plugin registered for that action. */
export async function fireOAuthProtocolCallback(params: Record<string, string>): Promise<void> {
  await focusMainWindow();
  await browser.executeObsidian(({ app }, args) => {
    const router = (app as unknown as { workspace: { protocolHandler: { handlers: Map<string, (p: Record<string, string>) => void> } } }).workspace.protocolHandler;
    const handler = router.handlers.get(args.action);
    if (typeof handler !== "function") throw new Error(`no protocol handler for ${args.action}`);
    handler({ action: args.action, ...args.params });
  }, { action: "agentic-chat-mcp-oauth", params });
}

/** Add the OAuth stub as a server, find out it needs sign-in, and start the phone sign-in. Returns the link the notice shows. */
async function diagnostics(stub: McpStubHandle): Promise<string> {
  await focusMainWindow();
  const info = await browser.executeObsidian(({ app }) => {
    const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { plugins: { mcpState: Record<string, unknown> } } }> } }).plugins.plugins["agentic-chat"];
    return {
      state: JSON.stringify(plugin.settings.plugins.mcpState).slice(0, 1500),
      notices: Array.from(document.querySelectorAll(".notice")).map((notice) => (notice as HTMLElement).innerText),
    };
  });
  return `stub requests: ${JSON.stringify(stub.requests)}; ${JSON.stringify(info)}`;
}

export async function startMobileSignIn(stub: McpStubHandle): Promise<{ state: string; link: URL }> {
  await addServerInSettings(stub.url);
  await openAgenticChatSettings();
  try {
    await selectSettingsTab("Advanced");
    // The server answers 401 with a loopback challenge the plugin does not trust (it must be https), so the
    // user picks OAuth by hand: Advanced, the server's Authentication setting.
    await openMcpAdvancedFolds();
    await setSettingSelect("Authentication", "oauth");
    try {
      await waitForSettingsButton("Authenticate & test");
    } catch (error) {
      throw new Error(`${(error as Error).message}; ${await diagnostics(stub)}`, { cause: error });
    }
    await setMobilePlatform(true);
    await clickSettingsButton("Authenticate & test");
    let link: URL;
    try {
      link = await readSignInLink();
    } catch (error) {
      throw new Error(`${(error as Error).message}; ${await diagnostics(stub)}`, { cause: error });
    }
    return { state: link.searchParams.get("state") ?? "", link };
  } catch (error) {
    await closeAgenticChatSettings();
    throw error;
  }
}

export function must(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

/** Sign in through the phone path to the end, then go back to the desktop platform and close settings: a signed-in server. */
export async function completeMobileSignIn(stub: McpStubHandle): Promise<void> {
  const { state } = await startMobileSignIn(stub);
  must(state, "the sign-in link has no state");
  await fireOAuthProtocolCallback({ code: stub.code, state });
  await waitForSettingsButton("Re-authenticate");
  await setMobilePlatform(false);
  await closeAgenticChatSettings();
  await focusMainWindow();
}

/** The persisted state of the one MCP server in the vault: what the settings file would hold. */
export async function readOnlyMcpState(): Promise<{ authType: string; accessToken: string; refreshToken: string; knownTools: number }> {
  await focusMainWindow();
  return await browser.executeObsidian(({ app }) => {
    const plugin = (app as unknown as {
      plugins: { plugins: Record<string, { settings: { plugins: { mcpState: Record<string, { authType: string; oauth: { accessToken: string; refreshToken: string }; knownTools?: unknown[] }> } } }> };
    }).plugins.plugins["agentic-chat"];
    const states = Object.values(plugin.settings.plugins.mcpState);
    if (states.length !== 1) throw new Error(`expected one MCP server state, found ${states.length}`);
    const [state] = states;
    return { authType: state.authType, accessToken: state.oauth.accessToken, refreshToken: state.oauth.refreshToken, knownTools: state.knownTools?.length ?? 0 };
  });
}

/** Edit only the URL inside the stub package's mcp.json, as a user does by hand, and have the plugin read the package again. */
export async function editStubPackageUrl(url: string): Promise<void> {
  await focusMainWindow();
  await browser.executeObsidian(async ({ app }, args) => {
    const file = `.agentic-plugins/${args.name}/mcp.json`;
    const json = JSON.parse(await app.vault.adapter.read(file)) as { mcpServers: Record<string, { url: string }> };
    for (const server of Object.values(json.mcpServers)) server.url = args.url;
    await app.vault.adapter.write(file, JSON.stringify(json));
    (app as unknown as { plugins: { plugins: Record<string, { pluginService: { invalidate: () => void } }> } }).plugins.plugins["agentic-chat"].pluginService.invalidate();
  }, { name: PACKAGE, url });
}
