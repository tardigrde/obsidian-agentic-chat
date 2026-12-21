import { browser } from "@wdio/globals";
import { sendPrompt, waitForIdle, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text } from "../../support/fake-gateway";
import { expectUserSees } from "../support/visible";

async function selectTab(index: number): Promise<void> {
  await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.click(), index);
  await browser.waitUntil(
    async () => await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.classList.contains("is-active"), index),
    { timeout: 5_000 },
  );
}

async function setTabModel(index: number, modelId: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, args) => {
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
        tabs: Array<{ service: { setActiveModel(provider: string, modelId: string): Promise<void> } }>;
      };
      await view.tabs[args.index]?.service.setActiveModel("openai-compatible", args.modelId);
    },
    { index, modelId },
  );
}

async function activeModelName(): Promise<string> {
  return await browser.execute(
    () => document.querySelector<HTMLElement>('[data-ac="model-pill"] .agentic-chat-model-name')?.textContent ?? "",
  );
}

/** Each tab sends the model it chose; the settings model is only the default for new chats. */
export const perChatModel: Scenario = {
  id: "MODEL-per-chat-two-tabs",
  claims: [],
  vault: {},
  settings: { openaiCompatibleModel: "default-model" },
  turns: [text("Tab A answered."), text("Tab B answered."), text("Tab B answered again.")],
  act: async () => {
    await setTabModel(0, "model-a");
    await sendPrompt("from tab A");
    await waitForTranscript("Tab A answered.", 30_000);
    await waitForIdle();

    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length)) >= 2,
      { timeout: 5_000 },
    );
    await selectTab(1);
    await browser.waitUntil(async () => (await activeModelName()) === "default-model", {
      timeout: 5_000,
      timeoutMsg: "a new chat did not start on the settings default model",
    });
    await sendPrompt("from tab B");
    await waitForTranscript("Tab B answered.", 30_000);
    await waitForIdle();

    // Tab A changes again; tab B keeps and shows its own model.
    await selectTab(0);
    await setTabModel(0, "model-a2");
    await selectTab(1);
    await browser.waitUntil(async () => (await activeModelName()) === "default-model", {
      timeout: 5_000,
      timeoutMsg: "tab B changed its model when tab A changed",
    });
    await expectUserSees('[data-ac="model-pill"] .agentic-chat-model-name');

    await sendPrompt("from tab B again");
    await waitForTranscript("Tab B answered again.", 30_000);
    await waitForIdle();
  },
  expect: {
    sees: ["Tab B answered.", "Tab B answered again."],
    vault: {},
    session: { roles: ["user", "assistant", "user", "assistant"] },
    wire: {
      requests: 3,
      custom: (requests) => {
        const models = requests.map((request) => request.body?.model);
        const expected = ["model-a", "default-model", "default-model"];
        return JSON.stringify(models) === JSON.stringify(expected)
          ? []
          : [`wire models: expected ${JSON.stringify(expected)}, got ${JSON.stringify(models)}`];
      },
    },
  },
};
