import { browser, $ } from "@wdio/globals";

export const TURN_TIMEOUT_MS = Number(process.env.DOGFOOD_TURN_TIMEOUT_MS || 120_000);

export async function sendPrompt(text: string): Promise<void> {
  await browser.execute((value) => {
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]');
    const send = document.querySelector<HTMLButtonElement>('[data-ac="send"]');
    if (!textarea || !send) throw new Error("agentic-chat composer is not mounted");
    textarea.value = value;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    send.click();
  }, text);
}

/**
 * True while a turn of any chat tab is starting or running, or a background
 * subagent still runs (its report starts a turn later). It reads the agent
 * service, not the Stop button: in a live eval the Stop check passed between
 * two model calls and the run was graded on half a turn (#541).
 */
export async function anyTurnInFlight(): Promise<boolean> {
  return await browser.executeObsidian(({ app }) =>
    app.workspace.getLeavesOfType("agentic-chat-chat-view").some((leaf) => {
      const view = leaf.view as unknown as {
        tabs?: Array<{ service: { isTurnInFlight: () => boolean; hasRunningSubagents: () => boolean } }>;
      };
      return (view.tabs ?? []).some((tab) => tab.service.isTurnInFlight() || tab.service.hasRunningSubagents());
    }),
  );
}

export async function waitForTurnEnd(timeoutMs: number): Promise<void> {
  await browser.waitUntil(
    async () => {
      const running = await anyTurnInFlight();
      const approvalOpen = await $('[data-ac="approval"]:not(.is-resolved)').isExisting().catch(() => false);
      const askUserOpen = await $('[data-ac="ask-user"]').isExisting().catch(() => false);
      return !running && !approvalOpen && !askUserOpen;
    },
    { timeout: timeoutMs, timeoutMsg: "turn did not finish" },
  );
}

export async function configureLivePlugin(options: {
  apiKey: string;
  baseUrl: string;
  model: string;
  provider?: "openai-compatible" | "openrouter";
}): Promise<void> {
  const configured = await browser.executeObsidian(async ({ app }, liveConfig) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { settings?: Record<string, unknown>; saveSettings?: () => Promise<void> }> };
    }).plugins?.plugins?.["agentic-chat"];
    if (!plugin?.settings) return false;
    const settings = plugin.settings as {
      provider: string;
      openaiCompatibleApiKey: string;
      openaiCompatibleBaseUrl: string;
      openaiCompatibleModel: string;
      openrouterApiKey: string;
      openrouterModel: string;
      mode: string;
      approval: { mutating: string };
    };
    settings.provider = liveConfig.provider ?? "openai-compatible";
    if (settings.provider === "openrouter") {
      settings.openrouterApiKey = liveConfig.apiKey;
      settings.openrouterModel = liveConfig.model;
    } else {
      settings.openaiCompatibleApiKey = liveConfig.apiKey;
      settings.openaiCompatibleBaseUrl = liveConfig.baseUrl;
      settings.openaiCompatibleModel = liveConfig.model;
    }
    settings.approval.mutating = "allow";
    await plugin.saveSettings?.();
    return true;
  }, options);

  if (!configured) throw new Error("agentic-chat plugin not found in the dogfood vault");
}

export async function readLatestSessionRaw(): Promise<string> {
  return await browser.executeObsidian(async ({ app }) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { manifest?: { dir?: string } }> };
    }).plugins?.plugins?.["agentic-chat"];
    const pluginDir = plugin?.manifest?.dir ?? `${app.vault.configDir}/plugins/agentic-chat`;
    const sessionsDir = `${pluginDir}/sessions`;
    const adapter = app.vault.adapter;
    const sessions = (await adapter.exists(sessionsDir))
      ? await Promise.all(
          (await adapter.list(sessionsDir)).files
            .filter((file) => file.endsWith(".jsonl"))
            .map(async (file) => ({ path: file, stat: await adapter.stat(file) })),
        )
      : [];
    sessions.sort((a, b) => (b.stat?.mtime ?? 0) - (a.stat?.mtime ?? 0));
    const latest = sessions[0];
    if (!latest) return "";
    return await adapter.read(latest.path);
  });
}
