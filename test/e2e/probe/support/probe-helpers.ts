import { browser } from "@wdio/globals";
import { focusMainWindow, focusSettingsWindow } from "../../support/settings-ui";
import {
  installScriptedTurns,
  waitForScriptedCalls,
  type ScriptedTurn,
} from "../../support/scripted-stream";
import { noteExists, openChat, readNote, sendPrompt } from "../../support/chat";

export { noteExists, openChat, readNote, sendPrompt };

export { installScriptedTurns, waitForScriptedCalls };
export type { ScriptedTurn };

export type ProbeSettings = {
  provider?: string;
  openrouterApiKey?: string;
  openaiCompatibleApiKey?: string;
  openaiCompatibleApiFormat?: string;
  openaiCompatibleBaseUrl?: string;
  openaiCompatibleModel?: string;
  approval?: { perTool?: Record<string, string> };
  web?: { enabled?: boolean };
  ignoredGlobs?: string;
  plugins?: { folder: string; enabled: Record<string, boolean> };
};

export async function configurePlugin(patch: ProbeSettings): Promise<void> {
  const configured = await browser.executeObsidian(async ({ app }, next) => {
    const plugin = (
      app as unknown as {
        plugins?: {
          plugins?: Record<string, { settings?: Record<string, unknown>; saveSettings?: () => Promise<void> }>;
        };
      }
    ).plugins?.plugins?.["agentic-chat"];
    if (!plugin?.settings) return false;

    const settings = plugin.settings as Record<string, unknown> & {
      approval?: Record<string, unknown>;
      web?: Record<string, unknown>;
    };

    for (const [key, value] of Object.entries(next)) {
      if ((key === "approval" || key === "web" || key === "plugins") && value && typeof value === "object") {
        settings[key] = { ...(settings[key] ?? {}), ...(value as Record<string, unknown>) };
      } else {
        settings[key] = value;
      }
    }

    await plugin.saveSettings?.();
    return true;
  }, patch);

  if (!configured) throw new Error("agentic-chat plugin not found in the test vault");
}

export async function readApprovalPerTool(tool: string): Promise<string | undefined> {
  await focusMainWindow();
  try {
    return await browser.executeObsidian(async ({ app }, name) => {
      const plugin = (
        app as unknown as {
          plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> }> };
        }
      ).plugins?.plugins?.["agentic-chat"];
      const settings = plugin?.settings as { approval?: { perTool?: Record<string, string> } } | undefined;
      return settings?.approval?.perTool?.[name];
    }, tool);
  } finally {
    await focusSettingsWindow();
  }
}

export async function trashNotes(paths: string[]): Promise<void> {
  await browser.executeObsidian(async ({ app, obsidian }, notePaths) => {
    for (const path of notePaths) {
      const file = app.vault.getAbstractFileByPath(path);
      if (file instanceof obsidian.TFile || file instanceof obsidian.TFolder) await app.vault.trash(file, true);
    }
  }, paths);
}

export async function renderedAssistantText(): Promise<string> {
  const elements = await browser.$$('[data-ac="assistant-text"]');
  const parts: string[] = [];
  for (const element of elements) parts.push(await element.getText());
  return parts.join("\n");
}

export async function waitForNewAssistantText(previous: string, timeout = 120_000): Promise<string> {
  let latest = previous;
  await browser.waitUntil(
    async () => {
      const streaming = await browser.execute(
        () => document.querySelectorAll('[data-ac="assistant-text"].is-streaming').length > 0,
      );
      if (streaming) return false;

      const next = await renderedAssistantText();
      if (next.length <= previous.length) return false;
      const stable = next === latest;
      latest = next;
      return stable && next.trim().length > previous.trim().length;
    },
    { timeout, interval: 1_000, timeoutMsg: "assistant produced no new stable text" },
  );
  return latest;
}
