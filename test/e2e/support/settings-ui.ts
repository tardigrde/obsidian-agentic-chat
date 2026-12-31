import { $, browser } from "@wdio/globals";

const PLUGIN_ID = "agentic-chat";

// Obsidian 1.13+ opens Settings in a separate popout window while the chat view
// stays in the main window. The DOM helpers below must query the popout, and
// app-level reads (executeObsidian) must run from the main window, so keep both
// handles and switch as needed.
let mainWindowId: string | undefined;
let settingsWindowId: string | undefined;

async function focusMainWindow(): Promise<void> {
  if (mainWindowId && (await browser.getWindowHandles()).includes(mainWindowId)) {
    await browser.switchToWindow(mainWindowId);
  }
}

async function focusSettingsWindow(): Promise<void> {
  if (settingsWindowId) await browser.switchToWindow(settingsWindowId);
}

export { focusMainWindow, focusSettingsWindow };

/** Run an app-level (Obsidian API) callback from the main window. */
async function fromMainWindow<T>(fn: () => Promise<T>): Promise<T> {
  await focusMainWindow();
  try {
    return await fn();
  } finally {
    if (settingsWindowId) await focusSettingsWindow();
  }
}

export async function openAgenticChatSettings(): Promise<void> {
  mainWindowId = await browser.getWindowHandle();
  const opened = await browser.executeObsidian(async ({ app }, pluginId) => {
    const settings = (app as unknown as {
      setting?: {
        open?: () => void;
        openTabById?: (id: string) => void;
      };
    }).setting;
    if (!settings?.open || !settings.openTabById) return false;
    settings.open();
    settings.openTabById(pluginId);
    return true;
  }, PLUGIN_ID);

  if (!opened) {
    await browser.executeObsidianCommand("app:open-settings");
    await browser.execute((pluginName) => {
      const navItems = Array.from(document.querySelectorAll<HTMLElement>(".vertical-tab-nav-item"));
      const item = navItems.find((candidate) => candidate.innerText.trim() === pluginName);
      if (!item) throw new Error(`${pluginName} settings nav item not found`);
      item.click();
    }, "Agentic Chat");
  }

  // Follow the settings into its popout window on Obsidian 1.13+.
  const handles = await browser.getWindowHandles();
  settingsWindowId = handles.find((handle) => handle !== mainWindowId) ?? mainWindowId;
  await focusSettingsWindow();

  await $(".setting-item.mod-navigable").waitForExist();
}

export async function closeAgenticChatSettings(): Promise<void> {
  if (!settingsWindowId) {
    await focusMainWindow();
    return;
  }

  if (settingsWindowId !== mainWindowId) {
    // Obsidian 1.13+ opens settings in its own BrowserWindow. Closing the window
    // is the only reliable way to get it out of the recording; clicking modal
    // chrome is a no-op there.
    await focusSettingsWindow();
    try {
      await browser.closeWindow();
    } catch {
      await browser.execute(() => window.close());
    }
    settingsWindowId = undefined;
    await focusMainWindow();
    return;
  }

  await focusSettingsWindow();
  await browser.execute(() => {
    for (const close of Array.from(document.querySelectorAll<HTMLElement>(".modal-close-button"))) close.click();
    for (const backdrop of Array.from(document.querySelectorAll<HTMLElement>(".modal-bg"))) backdrop.click();
  });
  settingsWindowId = undefined;
  await focusMainWindow();
}

/** Visible top-level tab labels, in render order. */
export async function readSettingsTabLabels(): Promise<string[]> {
  await focusSettingsWindow();
  return await browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>(".setting-item.mod-navigable"))
      .filter((row) => !row.closest(".setting-page"))
      .map((row) => row.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() ?? ""),
  );
}

export async function selectSettingsTab(label: string): Promise<void> {
  await focusSettingsWindow();

  // Declarative pages replace the old horizontal tab bar: go back to the root
  // page list before opening another page.
  if (await $(".setting-page-back-button").isExisting()) {
    await browser.execute(() => document.querySelector<HTMLElement>(".setting-page-back-button")?.click());
    await browser.waitUntil(async () => !(await $(".setting-page-back-button").isExisting()), {
      timeout: 5_000,
      timeoutMsg: "Settings page did not return to the tab list",
    });
  }

  await $(".setting-item.mod-navigable").waitForExist();
  await browser.execute((tabLabel) => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>(".setting-item.mod-navigable")).filter(
      (row) => !row.closest(".setting-page"),
    );
    const row = rows.find(
      (candidate) => candidate.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === tabLabel,
    );
    if (!row) throw new Error(`Settings tab "${tabLabel}" not found`);
    row.click();
  }, label);

  await browser.waitUntil(
    async () =>
      await browser.execute(
        // Obsidian 1.16 keeps a hidden "Settings" title ahead of the page's own.
        (tabLabel) =>
          document.querySelector<HTMLElement>(".setting-page .setting-page-title")?.innerText.trim() === tabLabel,
        label,
      ),
    { timeout: 5_000, timeoutMsg: `Settings tab "${label}" did not become active` },
  );
}

/**
 * Click a button in the open confirm modal. The modal opens in whichever window
 * Obsidian picks (main or the settings popout), so every window is searched.
 */
export async function clickConfirmModalButton(text: string, timeoutMs = 5_000): Promise<void> {
  const clickInAnyWindow = async (): Promise<boolean> => {
    for (const handle of await browser.getWindowHandles()) {
      await browser.switchToWindow(handle);
      const clicked = await browser.execute((label) => {
        // The settings page is itself a modal, and it may hold a button with the same
        // label (the server row's Remove). The dialog is the last one in the DOM.
        const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".modal-container .modal button"))
          .filter((candidate) => candidate.innerText.trim() === label)
          .at(-1);
        button?.click();
        return Boolean(button);
      }, text);
      if (clicked) return true;
    }
    return false;
  };
  const found = await browser.waitUntil(clickInAnyWindow, { timeout: timeoutMs, interval: 200 }).catch(() => false);
  await focusSettingsWindow();
  if (!found) throw new Error(`Confirm modal button "${text}" did not appear`);
}

/** Open every MCP server's Advanced fold; rows inside a closed fold have no rendered text. */
export async function openMcpAdvancedFolds(): Promise<void> {
  await focusSettingsWindow();
  await browser.execute(() => {
    for (const fold of Array.from(document.querySelectorAll<HTMLDetailsElement>("details.agentic-chat-mcp-advanced"))) fold.open = true;
  });
}

export async function waitForSetting(name: string, section?: string): Promise<void> {
  await focusSettingsWindow();
  await browser.waitUntil(
    async () =>
      await browser.execute(
        ({ settingName, settingSection }) => {
          const sectionEl = settingSection
            ? document.querySelector(`.agentic-chat-settings-section[data-settings-section="${settingSection}"]`)
            : null;
          const root = sectionEl ?? document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
          const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
          return items.some(
            (item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === settingName,
          );
        },
        { settingName: name, settingSection: section },
      ),
    { timeout: 5_000, timeoutMsg: `Setting "${name}" did not render` },
  );
}

/** Read the visible text of the active settings page body. */
export async function readSettingsBodyText(): Promise<string> {
  await focusSettingsWindow();
  return await browser.execute(
    () => document.querySelector<HTMLElement>(".agentic-chat-settings-tabbody")?.innerText ?? "",
  );
}

/** Read the current text or number value of a named setting. */
export async function readSettingText(name: string): Promise<string> {
  await focusSettingsWindow();
  await waitForSetting(name);
  return await browser.execute((settingName) => {
    const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
    const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
    const setting = items.find(
      (item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === settingName,
    );
    const input = setting?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      "input:not([type='range']), textarea",
    );
    if (!input) throw new Error(`Text input for setting "${settingName}" not found`);
    return input.value;
  }, name);
}

/** Wait for an installed plugin row (its name is not a normal setting-item-name). */
export async function waitForPluginRow(name: string): Promise<void> {
  await focusSettingsWindow();
  await browser.waitUntil(
    async () =>
      await browser.execute((pluginName) => {
        const rows = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-plugin-row"));
        return rows.some(
          (row) => row.querySelector<HTMLElement>(".agentic-chat-plugin-name")?.innerText.trim() === pluginName,
        );
      }, name),
    { timeout: 5_000, timeoutMsg: `Plugin row "${name}" did not render` },
  );
}

/** Toggle an installed plugin row through its checkbox, by manifest name. */
export async function setPluginToggle(name: string, checked: boolean): Promise<void> {
  await waitForPluginRow(name);
  const clicked = await browser.execute(
    ({ pluginName, nextChecked }) => {
      const row = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-plugin-row")).find(
        (candidate) =>
          candidate.querySelector<HTMLElement>(".agentic-chat-plugin-name")?.innerText.trim() === pluginName,
      );
      const toggle = row?.querySelector<HTMLElement>(".checkbox-container");
      if (!row || !toggle) throw new Error(`Plugin toggle for "${pluginName}" not found`);
      const enabled = toggle.classList.contains("is-enabled");
      if (enabled === nextChecked) return false;
      row.setAttribute("data-e2e-plugin-toggling", "1");
      toggle.click();
      return true;
    },
    { pluginName: name, nextChecked: checked },
  );
  // The plugin toggle saves, then redraws the settings tab. Wait for that redraw
  // so the next setting action does not click a replaced control.
  if (clicked) {
    await browser.waitUntil(
      async () => await browser.execute(() => document.querySelector("[data-e2e-plugin-toggling]") === null),
      { timeout: 5_000, timeoutMsg: `the plugin row for "${name}" did not redraw after its toggle was saved` },
    );
  }
}

/** Read the placeholder of a named setting's text input. */
export async function readSettingPlaceholder(name: string): Promise<string> {
  await focusSettingsWindow();
  await waitForSetting(name);
  return await browser.execute((settingName) => {
    const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
    const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
    const setting = items.find(
      (item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === settingName,
    );
    const input = setting?.querySelector<HTMLInputElement>("input");
    if (!input) throw new Error(`Text input for setting "${settingName}" not found`);
    return input.placeholder;
  }, name);
}

/** Read the selected value of a named dropdown setting. */
export async function readSettingSelect(name: string): Promise<string> {
  await focusSettingsWindow();
  await waitForSetting(name);
  return await browser.execute((settingName) => {
    const root =
      document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
    const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
    const setting = items.find(
      (item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === settingName,
    );
    const select = setting?.querySelector<HTMLSelectElement>("select");
    if (!select) throw new Error(`Select for setting "${settingName}" not found`);
    return select.value;
  }, name);
}

export async function setSettingSelect(name: string, value: string): Promise<void> {
  await waitForSetting(name);
  await browser.execute(
    ({ settingName, nextValue }) => {
      const findSetting = (name: string): HTMLElement | undefined => {
        const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
        const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
        return items.find((item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === name);
      };
      const setting = findSetting(settingName);
      const select = setting?.querySelector<HTMLSelectElement>("select");
      if (!setting || !select) throw new Error(`Select for setting "${settingName}" not found`);
      select.value = nextValue;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { settingName: name, nextValue: value },
  );
}

export async function setSettingText(name: string, value: string, section?: string): Promise<void> {
  await focusSettingsWindow();
  await waitForSetting(name, section);
  await browser.execute(
    ({ settingName, nextValue, settingSection }) => {
      const findSetting = (name: string): HTMLElement | undefined => {
        const sectionEl = settingSection
          ? document.querySelector(`.agentic-chat-settings-section[data-settings-section="${settingSection}"]`)
          : null;
        const root = sectionEl ?? document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
        const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
        return items.find((item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === name);
      };
      const setting = findSetting(settingName);
      const input = setting?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        "input:not([type='range']), textarea",
      );
      if (!setting || !input) throw new Error(`Text input for setting "${settingName}" not found`);
      input.focus();
      input.value = nextValue;
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: nextValue }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      // Obsidian's declarative number control commits on blur/Enter, not input.
      input.blur();
    },
    { settingName: name, nextValue: value, settingSection: section },
  );
}

export async function setSettingRange(name: string, value: number): Promise<void> {
  await focusSettingsWindow();
  await waitForSetting(name);
  await browser.execute(
    ({ settingName, nextValue }) => {
      const findSetting = (name: string): HTMLElement | undefined => {
        const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
        const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
        return items.find((item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === name);
      };
      const setting = findSetting(settingName);
      const input = setting?.querySelector<HTMLInputElement>("input[type='range']");
      if (!setting || !input) throw new Error(`Range input for setting "${settingName}" not found`);
      input.value = String(nextValue);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { settingName: name, nextValue: value },
  );
}

export async function setSettingToggle(name: string, checked: boolean): Promise<void> {
  await focusSettingsWindow();
  await waitForSetting(name);
  await browser.execute(
    ({ settingName, nextChecked }) => {
      const findSetting = (name: string): HTMLElement | undefined => {
        const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
        const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
        return items.find((item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === name);
      };
      const setting = findSetting(settingName);
      if (!setting) throw new Error(`Toggle setting "${settingName}" not found`);
      const input = setting.querySelector<HTMLInputElement>("input[type='checkbox']");
      const toggle = setting.querySelector<HTMLElement>(".checkbox-container");
      const ariaChecked = toggle?.getAttribute("aria-checked");
      const classChecked = toggle?.classList.contains("is-enabled")
        ? true
        : toggle?.classList.contains("is-disabled")
          ? false
          : undefined;
      const currentlyChecked =
        ariaChecked === "true" ? true : ariaChecked === "false" ? false : classChecked ?? (input?.checked ? true : undefined);
      if (currentlyChecked === nextChecked) return;
      if (toggle) {
        toggle.click();
        return;
      }
      if (input) {
        input.click();
        return;
      }
      throw new Error(`Toggle control for setting "${settingName}" not found`);
    },
    { settingName: name, nextChecked: checked },
  );
}

export async function setSettingTextByPlaceholder(placeholder: string, value: string): Promise<void> {
  await focusSettingsWindow();
  await browser.execute(
    ({ inputPlaceholder, nextValue }) => {
      const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
      const input = Array.from(root.querySelectorAll<HTMLInputElement>("input:not([type='range'])"))
        .find((candidate) => candidate.placeholder.trim() === inputPlaceholder);
      if (!input) throw new Error(`Text input with placeholder "${inputPlaceholder}" not found`);
      input.focus();
      input.value = nextValue;
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: nextValue }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.blur();
    },
    { inputPlaceholder: placeholder, nextValue: value },
  );
}

export async function clickSettingButton(name: string, buttonText: string): Promise<void> {
  await waitForSetting(name);
  await browser.execute(
    ({ settingName, text }) => {
      const findSetting = (name: string): HTMLElement | undefined => {
        const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
        const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
        return items.find((item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === name);
      };
      const setting = findSetting(settingName);
      const buttons = Array.from(setting?.querySelectorAll<HTMLButtonElement>("button") ?? []);
      const button = buttons.find((candidate) => candidate.innerText.trim() === text);
      if (!button) throw new Error(`Button "${text}" for setting "${settingName}" not found`);
      button.click();
    },
    { settingName: name, text: buttonText },
  );
}

export async function waitForSettingButton(name: string, buttonText: string): Promise<void> {
  await waitForSetting(name);
  await browser.waitUntil(
    async () =>
      await browser.execute(
        ({ settingName, text }) => {
          const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document.querySelector(".setting-page-content") ?? document;
          const items = Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"));
          const setting = items.find(
            (item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === settingName,
          );
          const buttons = Array.from(setting?.querySelectorAll<HTMLButtonElement>("button") ?? []);
          return buttons.some((candidate) => candidate.innerText.trim() === text);
        },
        { settingName: name, text: buttonText },
      ),
    { timeout: 5_000, timeoutMsg: `Button "${buttonText}" for setting "${name}" did not render` },
  );
}

/**
 * The MCP tab's add-server row is a nameless Setting (class
 * `agentic-chat-mcp-add`: name + URL inputs + action button under a plain-div
 * heading), so the name-based helpers above cannot see it. Locate it by class.
 */
export async function waitForMcpAddRow(): Promise<void> {
  await focusSettingsWindow();
  await browser.waitUntil(
    async () => await browser.execute(() => document.querySelector(".agentic-chat-mcp-add") !== null),
    { timeout: 5_000, timeoutMsg: "MCP add-server row did not render" },
  );
}

export async function clickMcpAddButton(buttonText: string): Promise<void> {
  await waitForMcpAddRow();
  await browser.execute((text) => {
    const row = document.querySelector(".agentic-chat-mcp-add");
    const button = Array.from(row?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
      (candidate) => candidate.innerText.trim() === text,
    );
    if (!button) throw new Error(`Button "${text}" in MCP add-server row not found`);
    button.click();
  }, buttonText);
}

export async function readAgenticChatSettings<T = Record<string, unknown>>(): Promise<T> {
  return await fromMainWindow(async () => {
    return await browser.executeObsidian(async ({ app }, pluginId) => {
      const plugin = (app as unknown as {
        plugins?: { plugins?: Record<string, { settings?: unknown }> };
      }).plugins?.plugins?.[pluginId];
      if (!plugin) throw new Error("agentic-chat plugin not found");
      return JSON.parse(JSON.stringify(plugin.settings)) as T;
    }, PLUGIN_ID);
  });
}

async function readSecretOnce(id: string): Promise<string> {
  return await fromMainWindow(async () => {
    return await browser.executeObsidian(async ({ app }, secretId) => {
      return (app as unknown as { secretStorage?: { getSecret?: (id: string) => string | null | undefined } }).secretStorage?.getSecret?.(secretId) ?? "";
    }, id);
  });
}

/**
 * The stored secret, or "" when nothing arrives within `timeoutMs`. A setting is in memory before its
 * secret write finishes, so a single read right after a save can see an empty store (CI failed the smoke
 * and observability specs this way). Every caller expects a non-empty value; waiting is the observation fix.
 */
export async function readSecret(id: string, timeoutMs = 5_000): Promise<string> {
  let value = "";
  await browser
    .waitUntil(async () => Boolean((value = await readSecretOnce(id))), { timeout: timeoutMs, interval: 100 })
    .catch(() => undefined);
  return value;
}

export async function readStoredData(): Promise<Record<string, unknown>> {
  return await fromMainWindow(async () => {
    return await browser.executeObsidian(async ({ app }) => {
      const raw = await app.vault.adapter.read(`${app.vault.configDir}/plugins/agentic-chat/data.json`);
      return JSON.parse(raw) as Record<string, unknown>;
    });
  });
}

export async function waitForAgenticChatSetting(
  predicate: (settings: Record<string, unknown>) => boolean,
  timeoutMsg: string,
): Promise<void> {
  await browser.waitUntil(async () => predicate(await readAgenticChatSettings()), { timeout: 5_000, timeoutMsg });
}