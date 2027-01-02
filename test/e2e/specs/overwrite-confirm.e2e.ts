import { $, browser, expect } from "@wdio/globals";
import { describe, it } from "mocha";
import {
  closeAgenticChatSettings,
  openAgenticChatSettings,
  selectSettingsTab,
  waitForSetting,
} from "../support/settings-ui";

/**
 * Creating a skill whose package already exists asks before it replaces it
 * (issue #259). Promoted from a probe scenario in #393 T23: it was the only
 * coverage of this modal.
 */
describe("skill overwrite confirm", function () {
  this.timeout(180_000);

  it("shows the overwrite confirm modal", async function () {
    const seeded = await browser.executeObsidian(async ({ app }) => {
      const plugin = (
        app as unknown as {
          plugins?: {
            plugins?: Record<
              string,
              { pluginService?: { scaffoldSkill: (input: unknown, options: unknown) => Promise<unknown> } }
            >;
          };
        }
      ).plugins?.plugins?.["agentic-chat"];
      if (!plugin?.pluginService) return false;
      await plugin.pluginService.scaffoldSkill(
        { name: "demo-skill", description: "demo", body: "# Demo\n\nProbe fixture." },
        { allowOverwrite: true },
      );
      return true;
    });
    expect(seeded).toBe(true);

    await openAgenticChatSettings();
    await selectSettingsTab("Advanced");
    await waitForSetting("Import", "plugins");

    await browser.execute(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".setting-item button"));
      buttons.find((button) => button.textContent?.trim() === "New skill…")?.click();
    });

    const nameInput = await $('input[placeholder="e.g. release-notes"]');
    await nameInput.waitForExist();
    await nameInput.setValue("demo-skill");

    await browser.execute(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".modal button"));
      buttons.find((button) => button.textContent?.trim() === "Create skill")?.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(() =>
          Array.from(document.querySelectorAll<HTMLElement>(".modal")).some((modal) =>
            modal.textContent?.includes("Replace existing skill package?"),
          ),
        ),
      { timeout: 10_000, timeoutMsg: "overwrite confirm modal did not open" },
    );

    const buttons = await browser.execute(() => {
      const confirmModal = Array.from(document.querySelectorAll<HTMLElement>(".modal")).find((modal) =>
        modal.textContent?.includes("Replace existing skill package?"),
      );
      return Array.from(confirmModal?.querySelectorAll<HTMLButtonElement>("button") ?? []).map((button) =>
        button.textContent?.trim(),
      );
    });
    expect(buttons).toContain("Replace");
    expect(buttons).toContain("Cancel");

    await browser.execute(() => {
      const confirmModal = Array.from(document.querySelectorAll<HTMLElement>(".modal")).find((modal) =>
        modal.textContent?.includes("Replace existing skill package?"),
      );
      const buttons = Array.from(confirmModal?.querySelectorAll<HTMLButtonElement>("button") ?? []);
      buttons.find((button) => button.textContent?.trim() === "Replace")?.click();
    });
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            !Array.from(document.querySelectorAll<HTMLElement>(".modal")).some((modal) =>
              modal.textContent?.includes("Replace existing skill package?"),
            ),
        ),
      { timeout: 10_000, timeoutMsg: "overwrite confirm modal did not close after Replace" },
    );
    await closeAgenticChatSettings();
  });

  it("refuses a description over the 1024-character limit and keeps the modal open", async function () {
    await openAgenticChatSettings();
    await selectSettingsTab("Advanced");
    await waitForSetting("Import", "plugins");

    await browser.execute(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".setting-item button"));
      buttons.find((button) => button.textContent?.trim() === "New skill…")?.click();
    });

    const nameInput = await $('input[placeholder="e.g. release-notes"]');
    await nameInput.waitForExist();
    await nameInput.setValue("too-long");

    await browser.execute(() => {
      const modal = document.querySelector<HTMLElement>('input[placeholder="e.g. release-notes"]')?.closest<HTMLElement>(".modal");
      const input = Array.from(modal?.querySelectorAll<HTMLInputElement>("input") ?? []).find(
        (candidate) => candidate.placeholder !== "e.g. release-notes",
      );
      if (!input) throw new Error("Description input not found");
      input.value = "x".repeat(1025);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await browser.execute(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".modal button"));
      buttons.find((button) => button.textContent?.trim() === "Create skill")?.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(() =>
          Array.from(document.querySelectorAll<HTMLElement>(".notice")).some((notice) =>
            /description is too long/i.test(notice.textContent ?? ""),
          ),
        ),
      { timeout: 10_000, timeoutMsg: "no notice says the description is too long" },
    );
    const stillOpen = await browser.execute(
      () => document.querySelector('input[placeholder="e.g. release-notes"]') !== null,
    );
    expect(stillOpen).toBe(true);
    await browser.execute(() => {
      const modal = document.querySelector<HTMLElement>('input[placeholder="e.g. release-notes"]')?.closest<HTMLElement>(".modal");
      modal?.querySelector<HTMLElement>(".modal-close-button")?.click();
    });
    await closeAgenticChatSettings();
  });

  it("closes the New skill window when the plugin is turned off", async function () {
    await openAgenticChatSettings();
    await selectSettingsTab("Advanced");
    await waitForSetting("Import", "plugins");
    await browser.execute(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".setting-item button"));
      buttons.find((button) => button.textContent?.trim() === "New skill…")?.click();
    });
    await $('input[placeholder="e.g. release-notes"]').waitForDisplayed();

    const plugins = async (action: "disablePlugin" | "enablePlugin"): Promise<void> => {
      await browser.executeObsidian(async ({ app }, name) => {
        await (app as unknown as { plugins: Record<string, (id: string) => Promise<void>> }).plugins[name]?.("agentic-chat");
      }, action);
    };
    await plugins("disablePlugin");
    try {
      await expect($('input[placeholder="e.g. release-notes"]')).not.toExist();
    } finally {
      await plugins("enablePlugin");
      await closeAgenticChatSettings();
    }
  });
});
