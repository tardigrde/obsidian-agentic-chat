import { $, browser } from "@wdio/globals";
import type { WireRequestLike } from "../../support/scenario-oracles";
import { gatewayUrl } from "./settings-scenario";

/**
 * Model profiles in the scenarios. One fake gateway plays two servers: the
 * runner's own setup ("Home", the default) is on `/v1` with `wire-key`; an added
 * profile is on `/api/v1` with its own key. The path and the key of a request say
 * which profile sent it.
 */

export const HOME = "/v1/chat/completions wire-key fake-model";
export const requestOf = (id: string): string => `/api/v1/chat/completions ${id}-key ${id}-model`;

/** Each chat request as `path key model`. */
export function senders(requests: readonly WireRequestLike[]): string[] {
  return requests.map((request) => `${request.path} ${String(request.headers?.authorization).replace("Bearer ", "")} ${String(request.body?.model)}`);
}

/** Add one profile per id, named after it, like Settings stores it. */
export async function addProfiles(ids: string[]): Promise<void> {
  const baseUrl = (await gatewayUrl()).replace(/\/v1$/, "/api/v1");
  await browser.executeObsidian(
    async ({ app }, args) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { profiles: Record<string, unknown> }; saveSettings: () => Promise<void>; settingTab?: { update(): void } }> } }).plugins.plugins["agentic-chat"];
      for (const id of args.ids) {
        plugin.settings.profiles[id] = {
          name: `Profile ${id}`,
          provider: "openai-compatible",
          baseUrl: args.baseUrl,
          baseUrlCredentials: "",
          apiFormat: "chat-completions",
          apiKey: `${id}-key`,
          model: `${id}-model`,
          contextWindow: 0,
          thinkingLevel: "default",
        };
      }
      await plugin.saveSettings();
      // The settings page keeps its rows until it hears of a change made elsewhere.
      plugin.settingTab?.update();
    },
    { ids, baseUrl },
  );
}

export async function pillText(): Promise<string> {
  return (await $('[data-ac="model-pill"]').getText()).trim();
}

export async function waitForPill(text: string, why: string): Promise<void> {
  await browser.waitUntil(async () => (await pillText()) === text, { timeout: 5_000, timeoutMsg: `${why}: the model pill never showed ${JSON.stringify(text)}` });
}
