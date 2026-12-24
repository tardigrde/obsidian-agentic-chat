import { browser } from "@wdio/globals";
import { openChat, waitForRestoredTabs } from "./chat";
import { openTabs } from "./tabs";

/** What the settings scenarios share: start the plugin on a given `data.json`, and read what it stored. */

const PLUGIN_ID = "agentic-chat";

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface SecretApp {
  secretStorage?: { setSecret?: (id: string, value: string) => void; getSecret?: (id: string) => string | null | undefined };
  plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> };
}

/**
 * Start the plugin like Obsidian does after an update: stop it, put `data` in
 * data.json and `secrets` in secret storage, start it, and open the chat.
 * Without `data` it restarts on the file as it is.
 */
export async function restartPlugin(options: { data?: unknown; secrets?: Record<string, string> } = {}): Promise<void> {
  const { kept } = await openTabs();
  await browser.executeObsidian(
    async ({ app }, args) => {
      const target = app as unknown as SecretApp;
      await target.plugins.disablePlugin(args.pluginId);
      for (const [id, value] of Object.entries(args.secrets)) target.secretStorage?.setSecret?.(id, value);
      if (args.data !== null) await app.vault.adapter.write(`${app.vault.configDir}/plugins/${args.pluginId}/data.json`, args.data);
      await target.plugins.enablePlugin(args.pluginId);
    },
    { pluginId: PLUGIN_ID, secrets: options.secrets ?? {}, data: options.data === undefined ? null : JSON.stringify(options.data, null, 2) },
  );
  await openChat();
  // The view opens before its restore starts, so "not restoring" alone can be true too early: a send is then refused.
  await browser.waitUntil(async () => ((now) => kept.every((path) => now.includes(path)))((await openTabs()).paths), { timeout: 30_000, timeoutMsg: "the open conversations did not come back after the restart" });
  await waitForRestoredTabs();
}

/** data.json as text: a secret must be nowhere in it. */
export async function storedText(): Promise<string> {
  return await browser.executeObsidian(async ({ app }, pluginId) => await app.vault.adapter.read(`${app.vault.configDir}/plugins/${pluginId}/data.json`), PLUGIN_ID);
}

/** The base URL that points the plugin at the scenario's fake gateway. Read it before `restartPlugin`. */
export async function gatewayUrl(): Promise<string> {
  return await browser.executeObsidian(
    ({ app }, pluginId) => (app as unknown as { plugins: { plugins: Record<string, { settings: { openaiCompatibleBaseUrl: string } }> } }).plugins.plugins[pluginId].settings.openaiCompatibleBaseUrl,
    PLUGIN_ID,
  );
}

/** The secrets as Obsidian stores them now. */
export async function secretsNow(ids: string[]): Promise<Record<string, string>> {
  return await browser.executeObsidian(({ app }, secretIds) => {
    const storage = (app as unknown as SecretApp).secretStorage;
    return Object.fromEntries(secretIds.map((id) => [id, storage?.getSecret?.(id) ?? ""]));
  }, ids);
}

export async function noticeText(): Promise<string> {
  return await browser.execute(() => [...document.querySelectorAll<HTMLElement>(".notice")].map((notice) => notice.innerText).join("\n"));
}
