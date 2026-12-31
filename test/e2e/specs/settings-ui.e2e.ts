import { browser, expect, $ } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { waitForComposerReady } from "../support/layout";
import { createServer } from "node:http";
import { zipSync } from "../../../src/vendor/fflate";
import {
  clickConfirmModalButton,
  clickMcpAddButton,
  clickSettingButton,
  closeAgenticChatSettings,
  focusMainWindow,
  openAgenticChatSettings,
  readAgenticChatSettings,
  readSecret,
  readSettingSelect,
  openMcpAdvancedFolds,
  readSettingsBodyText,
  readSettingPlaceholder,
  readSettingText,
  readSettingsTabLabels,
  readStoredData,
  selectSettingsTab,
  setSettingRange,
  setSettingSelect,
  setSettingText,
  setSettingTextByPlaceholder,
  setSettingToggle,
  setPluginToggle,
  waitForMcpAddRow,
  waitForAgenticChatSetting,
  waitForPluginRow,
  waitForSetting,
} from "../support/settings-ui";
import { TOOL_CATALOG } from "../../../src/tools/tool-catalog";
import { expectUserSees } from "../support/visible";

interface SettingsSnapshot {
  provider: string;
  openrouterApiKey: string;
  openaiCompatibleBaseUrl: string;
  openaiCompatibleApiFormat: string;
  openaiCompatibleApiKey: string;
  openaiCompatibleModel: string;
  approval: { perTool: Record<string, string> };
  experiments: Record<string, boolean>;
  web: { enabled: boolean; searchProvider: string; searchApiKey: string; searxngUrl: string };
  observability: {
    enabled: boolean;
    backend: string;
    endpoint: string;
    payloadMode: string;
    sampleRate: number;
    proxyUrl: string;
    noProxy: string;
    langfusePublicKey: string;
    langfuseSecretKey: string;
  };
  mcp: {
    enabled: boolean;
  };
  plugins: { folder: string; enabled?: Record<string, boolean>; sources?: Record<string, string>; mcpState?: Record<string, McpServerStateSnapshot> };
  ignoredGlobs: string;
}

interface McpServerStateSnapshot {
  enabled?: boolean;
  approval?: string;
  authType?: string;
  authHeaderName?: string;
  authHeaderValue?: string;
  authHeaderValueSecretId?: string;
  lastUrl?: string;
}
const OPENAI_COMPATIBLE_KEY_SECRET_ID = "agentic-chat-openai-compatible-api-key";
const OPENAI_COMPATIBLE_KEY = "e2e-openai-compatible-key";
const OPENROUTER_KEY_SECRET_ID = "agentic-chat-openrouter-api-key";
const OPENROUTER_KEY = "e2e-openrouter-key";
const WEB_SEARCH_KEY_SECRET_ID = "agentic-chat-web-search-api-key";
const WEB_SEARCH_KEY = "e2e-web-search-key";
const LANGFUSE_PUBLIC_KEY_SECRET_ID = "agentic-chat-langfuse-public-key";
const LANGFUSE_SECRET_KEY_SECRET_ID = "agentic-chat-langfuse-secret-key";
const OBSERVABILITY_PROXY_CREDENTIALS_SECRET_ID = "agentic-chat-observability-proxy-credentials";

async function resetSettingsForUiSpec(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    // Remove the generated package from a previous run so the MCP tab's
    // "Add MCP server" always produces the canonical "docs" package.
    const previous = app.vault.getAbstractFileByPath(".agentic-plugins/docs");
    if (previous) await app.vault.delete(previous, true);
  });
  await browser.executeObsidian(async ({ app }, secretId) => {
    const plugin = (app as unknown as {
      plugins?: {
        plugins?: Record<string, { settings?: Record<string, unknown>; saveSettings?: () => Promise<void> }>;
      };
      secretStorage?: { setSecret?: (id: string, value: string) => void };
    }).plugins?.plugins?.["agentic-chat"];
    if (!plugin?.settings) throw new Error("agentic-chat plugin not found");
    const settings = plugin.settings as {
      provider: string;
      openrouterApiKey: string;
      openaiCompatibleBaseUrl: string;
      openaiCompatibleApiFormat: string;
      openaiCompatibleApiKey: string;
      openaiCompatibleModel: string;
      approval: { perTool: Record<string, string> };
      web: { enabled: boolean; searchProvider: string; searchApiKeySecretId: string; searchApiKey: string; searxngUrl: string; allowedHosts: string };
      observability: {
        enabled: boolean;
        backend: string;
        endpoint: string;
        proxyUrl: string;
        noProxy: string;
        sampleRate: number;
        payloadMode: string;
        langfusePublicKeySecretId?: string;
        langfusePublicKey: string;
        langfuseSecretKeySecretId?: string;
        langfuseSecretKey: string;
        authHeaderName?: string;
        authHeaderValueSecretId?: string;
        authHeaderValue?: string;
      };
      mcp: { enabled: boolean; proxyUrl: string; noProxy: string };
      plugins: {
        folder: string;
        enabled: Record<string, boolean>;
        sources: Record<string, string>;
        mcpState: Record<string, unknown>;
      };
      ignoredGlobs: string;
    };
    settings.provider = "openrouter";
    settings.openrouterApiKey = "";
    settings.openaiCompatibleBaseUrl = "https://api.openai.com/v1";
    settings.openaiCompatibleApiFormat = "chat-completions";
    settings.openaiCompatibleApiKey = "";
    settings.openaiCompatibleModel = "";
    settings.approval = { perTool: {} };
    settings.web = {
      enabled: false,
      searchProvider: "tavily",
      searchApiKeySecretId: "agentic-chat-web-search-api-key",
      searchApiKey: "",
      searxngUrl: "",
      allowedHosts: "",
    };
    settings.mcp = {
      enabled: false,
      proxyUrl: "",
      noProxy: "localhost,127.0.0.1,::1",
    };
    settings.observability = {
      enabled: false,
      backend: "langfuse",
      endpoint: "",
      proxyUrl: "",
      noProxy: "localhost,127.0.0.1,::1",
      sampleRate: 100,
      payloadMode: "metadata",
      langfusePublicKeySecretId: "agentic-chat-langfuse-public-key",
      langfusePublicKey: "",
      langfuseSecretKeySecretId: "agentic-chat-langfuse-secret-key",
      langfuseSecretKey: "",
      authHeaderName: "",
      authHeaderValueSecretId: "agentic-chat-observability-auth-header-value",
      authHeaderValue: "",
    };
    settings.plugins = { folder: ".agentic-plugins", enabled: {}, sources: {}, mcpState: {} };
    settings.ignoredGlobs = "";
    app.secretStorage?.setSecret?.(secretId, "");
    app.secretStorage?.setSecret?.("agentic-chat-langfuse-public-key", "");
    app.secretStorage?.setSecret?.("agentic-chat-langfuse-secret-key", "");
    app.secretStorage?.setSecret?.("agentic-chat-observability-proxy-credentials", "");
    await plugin.saveSettings?.();
  }, OPENAI_COMPATIBLE_KEY_SECRET_ID);
}

/** Value and description of a named row inside one settings section. */
async function readSectionRow(section: string, name: string): Promise<{ value: string; desc: string }> {
  return await browser.execute(
    ({ settingSection, settingName }) => {
      const root = document.querySelector(`.agentic-chat-settings-section[data-settings-section="${settingSection}"]`);
      const items = Array.from(root?.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)") ?? []);
      const item = items.find((el) => el.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === settingName);
      return {
        value: item?.querySelector<HTMLInputElement>("input")?.value ?? "",
        desc: item?.querySelector<HTMLElement>(".setting-item-description")?.innerText ?? "",
      };
    },
    { settingSection: section, settingName: name },
  );
}

describe("agentic-chat settings UI", function () {
  before(async function () {
    await resetSettingsForUiSpec();
    await openAgenticChatSettings();
  });

  it("shows exactly three tabs and groups the advanced sections", async function () {
    this.timeout(15_000);
    await selectSettingsTab("Models");
    expect(await readSettingsTabLabels()).toEqual(["Models", "Agent", "Advanced"]);

    await selectSettingsTab("Agent");
    const agentSections = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-settings-section")).map(
        (section) => section.dataset.settingsSection,
      ),
    );
    expect(agentSections).toEqual(["ignored-files", "approval", "notifications", "agent", "experimental"]);
    for (const heading of ["Ignored files", "Approval gates", "Spend limits", "Agent", "Experimental"]) {
      await waitForSetting(heading);
    }

    await selectSettingsTab("Advanced");
    const sections = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-settings-section")).map(
        (section) => section.dataset.settingsSection,
      ),
    );
    expect(sections).toEqual(["web", "plugins", "mcp", "observability"]);
    for (const heading of ["Web access", "Agent plugins", "MCP tools", "Observability export"]) {
      await waitForSetting(heading);
    }
  });

  it("insets plain settings blocks from the card edge on every tab", async function () {
    let seenBlocks = 0;
    for (const tab of ["Models", "Agent", "Advanced"]) {
      await selectSettingsTab(tab);
      const result = await browser.execute(() => {
        const blocks = Array.from(
          document.querySelectorAll<HTMLElement>(".agentic-chat-settings-tabbody .agentic-chat-settings-block"),
        );
        const problems: string[] = [];
        for (const block of blocks) {
          if (block.getBoundingClientRect().width === 0) continue;
          const style = getComputedStyle(block);
          const label = (block.textContent ?? "").trim().slice(0, 48);
          if (block.querySelector(".setting-item")) {
            // A wrapper around real rows must stay flush: the rows own the padding.
            if (style.paddingLeft !== "0px" || style.paddingRight !== "0px") {
              problems.push(`wrapped rows got block padding: ${label}`);
            }
            continue;
          }
          if (!label) continue;
          if (Number.parseFloat(style.paddingLeft) < 8 || Number.parseFloat(style.paddingRight) < 8) {
            problems.push(`plain text touches the card edge: ${label}`);
          }
        }
        return { problems, blocks: blocks.length };
      });
      seenBlocks += result.blocks;
      if (result.problems.length > 0) throw new Error(`${tab} settings blocks: ${result.problems.join("; ")}`);
      expect(result.problems).toEqual([]);
    }
    expect(seenBlocks).toBeGreaterThan(0);
    if (process.env.AGENTIC_CHAT_SCREENSHOT_DIR) {
      await browser.saveScreenshot(`${process.env.AGENTIC_CHAT_SCREENSHOT_DIR}/settings-blocks.png`);
    }
  });

  it("persists provider, API key, base URL, and model through the Models tab", async function () {
    await selectSettingsTab("Models");
    await setSettingSelect("Default profile", "openrouter");
    await waitForSetting("OpenRouter API key");
    await setSettingText("OpenRouter API key", OPENROUTER_KEY);

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return snapshot.provider === "openrouter" && snapshot.openrouterApiKey === OPENROUTER_KEY;
    }, "OpenRouter settings were not persisted from the settings UI");

    expect(await readSecret(OPENROUTER_KEY_SECRET_ID)).toBe(OPENROUTER_KEY);
    {
      const storedAfter = await readStoredData();
      expect("openrouterApiKey" in storedAfter).toBe(false);
    }

    await setSettingSelect("Default profile", "openai-compatible");
    await waitForSetting("Base URL");
    await setSettingText("Base URL", "https://llm.example/api");
    await setSettingText("API key", OPENAI_COMPATIBLE_KEY);
    await setSettingText("Model", "e2e/model-id");

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return (
        snapshot.provider === "openai-compatible" &&
        snapshot.openaiCompatibleBaseUrl === "https://llm.example/api" &&
        snapshot.openaiCompatibleApiKey === OPENAI_COMPATIBLE_KEY &&
        snapshot.openaiCompatibleModel === "e2e/model-id"
      );
    }, "OpenAI-compatible settings were not persisted from the settings UI");

    expect(await readSecret(OPENAI_COMPATIBLE_KEY_SECRET_ID)).toBe(OPENAI_COMPATIBLE_KEY);
    {
      const storedAfter = await readStoredData();
      expect(storedAfter.openaiCompatibleApiKey).toBeUndefined();
      expect("openaiCompatibleApiKey" in storedAfter).toBe(false);
    }
  });

  it("shows the API format only for OpenAI-compatible, persists Responses, and a pasted endpoint switches it (#587)", async function () {
    await selectSettingsTab("Models");
    await setSettingSelect("Default profile", "openrouter");
    await waitForSetting("OpenRouter API key");
    expect(await readSettingsBodyText()).not.toContain("API format");

    await setSettingSelect("Default profile", "openai-compatible");
    await waitForSetting("API format");
    await setSettingSelect("API format", "chat-completions");
    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return snapshot.openaiCompatibleApiFormat === "chat-completions";
    }, "Chat Completions was not the starting API format");

    // A pasted /responses endpoint switches the format, and the dropdown shows it.
    await setSettingText("Base URL", "https://api.meta.ai/v1/responses");
    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return snapshot.openaiCompatibleApiFormat === "responses";
    }, "A pasted /responses base URL did not switch the API format to Responses");
    await browser.waitUntil(async () => (await readSettingSelect("API format")) === "responses", {
      timeout: 5_000,
      timeoutMsg: "The API format dropdown did not switch to Responses after the paste",
    });

    // A pasted /chat/completions endpoint switches back: the dropdown was Responses,
    // so only the switch in setControlValue can move it to Chat Completions.
    await setSettingText("Base URL", "https://llm.example/v1/chat/completions");
    await browser.waitUntil(async () => (await readSettingSelect("API format")) === "chat-completions", {
      timeout: 5_000,
      timeoutMsg: "The API format dropdown did not switch to Chat Completions after the paste",
    });

    // Choosing Responses in the dropdown persists.
    await setSettingSelect("API format", "responses");
    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return snapshot.openaiCompatibleApiFormat === "responses";
    }, "Choosing Responses in the dropdown did not persist");

    // Back to Responses by endpoint, and the stored data.json carries the new key.
    await setSettingText("Base URL", "https://api.meta.ai/v1/responses");
    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return snapshot.openaiCompatibleApiFormat === "responses";
    }, "A pasted /responses base URL did not switch the API format back to Responses");
    await browser.waitUntil(async () => (await readStoredData()).openaiCompatibleApiFormat === "responses", {
      timeout: 5_000,
      timeoutMsg: "data.json did not carry openaiCompatibleApiFormat=responses",
    });
    expect((await readStoredData()).openaiCompatibleApiFormat).toBe("responses");

    await setSettingSelect("Default profile", "openrouter");
    await waitForSetting("OpenRouter API key");
  });

  it("shows one approval row per tool with the real default label", async function () {
    this.timeout(15_000);
    await selectSettingsTab("Agent");
    await waitForSetting("Search tools");

    // An experimental tool has no row while its experiment is off (the default here).
    const catalog = TOOL_CATALOG.filter((entry) => !entry.experiment);
    const labels = catalog.map((entry) => entry.label);
    const rows = await browser.execute((toolLabels: string[]) => {
      const root =
        document.querySelector(".agentic-chat-settings-tabbody") ??
        document.querySelector(".setting-page-content") ??
        document;
      return Array.from(root.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"))
        .map((item) => {
          const name = item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() ?? "";
          const select = item.querySelector<HTMLSelectElement>("select");
          if (!select || !toolLabels.includes(name)) return null;
          return {
            name,
            value: select.value,
            label: select.selectedOptions[0]?.textContent?.trim() ?? "",
            options: Array.from(select.options).map((option) => option.value),
          };
        })
        .filter(
          (row): row is { name: string; value: string; label: string; options: string[] } => row !== null,
        );
    }, labels);

    expect(rows.map((row) => row.name).sort()).toEqual([...labels].sort());
    for (const tool of catalog) {
      const row = rows.find((candidate) => candidate.name === tool.label);
      expect(row?.value).toBe("default");
      expect(row?.label).toBe(`Default (${tool.mutating ? "ask" : "allow"})`);
    }
    // Dispatch offers Ask: it shows an approval card before the child starts.
    const subagentRow = rows.find((row) => row.name === "Dispatch subagent");
    expect(subagentRow?.options).toEqual(["default", "allow", "ask", "deny"]);
    if (process.env.AGENTIC_CHAT_SCREENSHOT_DIR) {
      await browser.execute((firstLabel) => {
        const row = Array.from(
          document.querySelectorAll<HTMLElement>(".setting-item:not(.agentic-chat-settings-block)"),
        ).find((item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === firstLabel);
        row?.scrollIntoView({ block: "center" });
      }, TOOL_CATALOG[0].label);
      await browser.saveScreenshot(`${process.env.AGENTIC_CHAT_SCREENSHOT_DIR}/settings-tool-rows.png`);
    }
  });

  it("shows a stored secret as dots instead of an empty field", async function () {
    await selectSettingsTab("Models");
    await setSettingSelect("Default profile", "openrouter");
    await waitForSetting("OpenRouter API key");

    expect(await readSettingPlaceholder("OpenRouter API key")).toBe("••••••••");
    expect(await readSettingText("OpenRouter API key")).toBe("");
    if (process.env.AGENTIC_CHAT_SCREENSHOT_DIR) {
      await browser.saveScreenshot(`${process.env.AGENTIC_CHAT_SCREENSHOT_DIR}/settings-secret-placeholder.png`);
    }

    // Leave the provider state the later persistence tests expect.
    await setSettingSelect("Default profile", "openai-compatible");
    await waitForSetting("Base URL");
  });

  it("removes the working-directory section and still saves approval controls", async function () {
    await selectSettingsTab("Agent");
    await waitForSetting("Write file");

    const body = await readSettingsBodyText();
    expect(body).not.toContain("Working directories");
    expect(body).not.toContain("Add folder");
    // ADR 0017: no global policy row; the rows and the mode decide.
    expect(body).not.toContain("Before mutating tools");

    await setSettingSelect("Write file", "ask");
    await setSettingSelect("Delete file or folder", "deny");

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return snapshot.approval.perTool.write === "ask" && snapshot.approval.perTool.delete === "deny" && !("mutating" in snapshot.approval);
    }, "Approval settings were not persisted from the settings UI");
  });

  it("keeps the context window section and drops the retired tool and threshold rows", async function () {
    await selectSettingsTab("Agent");
    await waitForSetting("Auto-compaction");

    const body = await readSettingsBodyText();
    expect(body).not.toContain("Compact at (% of context window)");
    expect(body).not.toContain("Tool budget");
    expect(body).not.toContain("Drop optional tools when schemas are large");
    expect(body).not.toContain("Drop tools when schemas exceed");

    const stored = await readAgenticChatSettings<Record<string, unknown>>();
    expect("toolBudget" in stored).toBe(false);
  });

  it("removes the turn, subagent, sampling, and prompt rows", async function () {
    await selectSettingsTab("Agent");
    const agentBody = await readSettingsBodyText();
    for (const label of [
      "Max turns per prompt",
      "Max response tokens",
      "Temperature",
      "Request timeout (seconds)",
      "Network retries",
      "System prompt",
      "Standing instructions",
      "Compact at (% of context window)",
    ]) {
      expect(agentBody).not.toContain(label);
    }
    await selectSettingsTab("Advanced");
    const advancedBody = await readSettingsBodyText();
    expect(advancedBody).not.toContain("Subagent timeout");
    expect(advancedBody).not.toContain("Parallel subagents");
    expect(advancedBody).not.toContain("Search results");
    expect(advancedBody).not.toContain("Fetched page character limit");

    const stored = await readAgenticChatSettings<Record<string, unknown>>();
    for (const key of [
      "maxTokens",
      "temperature",
      "requestTimeoutMs",
      "maxNetworkRetries",
      "systemPrompt",
      "maxParallelSubagents",
    ]) {
      expect(key in stored).toBe(false);
    }
  });

  it("persists web access settings through the Advanced tab", async function () {
    await selectSettingsTab("Advanced");
    await setSettingToggle("Enable web search & fetch", true);
    await waitForSetting("Search provider");
    await setSettingText("Search API key", WEB_SEARCH_KEY);

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return snapshot.web.enabled && snapshot.web.searchApiKey === WEB_SEARCH_KEY;
    }, "Web search API key was not persisted from the settings UI");

    expect(await readSecret(WEB_SEARCH_KEY_SECRET_ID)).toBe(WEB_SEARCH_KEY);
    {
      const storedAfter = await readStoredData();
      const storedWeb = storedAfter.web as Record<string, unknown>;
      expect("searchApiKey" in storedWeb).toBe(false);
    }

    await setSettingSelect("Search provider", "searxng");
    await waitForSetting("SearXNG instance URL");
    await setSettingText("SearXNG instance URL", "https://search.example.com");

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return (
        snapshot.web.enabled &&
        snapshot.web.searchProvider === "searxng" &&
        snapshot.web.searxngUrl === "https://search.example.com"
      );
    }, "Web settings were not persisted from the settings UI");
  });

  it("generates a plugin package and persists its MCP server through the Advanced tab", async function () {
    await selectSettingsTab("Advanced");
    await setSettingToggle("Enable MCP", true);
    await waitForMcpAddRow();
    await setSettingTextByPlaceholder("Server name", "docs");
    await setSettingTextByPlaceholder("MCP endpoint URL", "https://docs.example.com/mcp");
    await clickMcpAddButton("Add MCP server");
    await waitForSetting("Approval");
    expect(await readSettingsBodyText()).toContain("A per-tool setting replaces it.");
    await setSettingSelect("Approval", "allow");
    await openMcpAdvancedFolds();
    await setSettingSelect("Authentication", "header");
    await waitForSetting("Auth header");
    await setSettingText("Auth header", "X-E2E-Key");
    await setSettingText("Auth value", "mcp-secret");
    // U7 #7: the Setup guide row and Copy config are gone.
    expect(await readSettingsBodyText()).not.toContain("Copy config");

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      const state = snapshot.plugins.mcpState?.["plugin_docs_docs_889dfa93cd1a"];
      return (
        snapshot.mcp.enabled &&
        state?.enabled === true &&
        state?.lastUrl === "https://docs.example.com/mcp" &&
        state?.approval === "allow" &&
        state?.authType === "header" &&
        state?.authHeaderName === "X-E2E-Key" &&
        state?.authHeaderValue === "mcp-secret"
      );
    }, "MCP settings were not persisted from the settings UI");

    const mcpSettingsNow = await readAgenticChatSettings<SettingsSnapshot>();
    const mcpSecretIdForDocs = mcpSettingsNow.plugins.mcpState?.["plugin_docs_docs_889dfa93cd1a"]?.authHeaderValueSecretId;
    expect(mcpSecretIdForDocs).toBeTruthy();
    expect(await readSecret(mcpSecretIdForDocs as string)).toBe("mcp-secret");
    {
      const storedAfter = await readStoredData();
      const storedPlugins = storedAfter.plugins as {
        mcpState?: Record<string, Record<string, unknown>>;
      };
      const storedState = storedPlugins.mcpState?.["plugin_docs_docs_889dfa93cd1a"] ?? {};
      expect("authHeaderValue" in storedState).toBe(false);
    }
  });

  it("turns on an experiment in the Experimental section, and its tool row shows at once (#597)", async function () {
    await selectSettingsTab("Agent");
    await waitForSetting("Scripts (run_script)", "experimental");
    await expectUserSees('.agentic-chat-settings-section[data-settings-section="experimental"]');
    expect(await readSettingsBodyText()).toContain("not part of the stable 1.x contract");
    const approvalNames = async () =>
      await browser.execute(() =>
        Array.from(document.querySelectorAll<HTMLElement>('.agentic-chat-settings-section[data-settings-section="approval"] .setting-item-name')).map((el) => el.innerText.trim()),
      );
    expect(await approvalNames()).not.toContain("Run script");
    await setSettingToggle("Scripts (run_script)", true);
    await waitForAgenticChatSetting((settings) => (settings as unknown as SettingsSnapshot).experiments.codemode === true, "turning Scripts on was not saved");
    await waitForSetting("Run script", "approval");
    await setSettingToggle("Scripts (run_script)", false);
    await waitForAgenticChatSetting((settings) => (settings as unknown as SettingsSnapshot).experiments.codemode === false, "turning Scripts off was not saved");
    await browser.waitUntil(async () => !(await approvalNames()).includes("Run script"), { timeout: 5_000, timeoutMsg: "the Run script row stayed after Scripts was turned off" });
  });

  it("shows the built-in skills as a builtins plugin row that turns them off (#498)", async function () {
    await selectSettingsTab("Advanced");
    // #580 N3: with web access off, deep-research is not offered, so the row must not count it.
    await setSettingToggle("Enable web search & fetch", false);
    await waitForAgenticChatSetting((settings) => !(settings as unknown as SettingsSnapshot).web.enabled, "web access was not turned off");
    await expectUserSees('[data-ac-plugin="builtins"]');
    // The tab redraws after the save, so the row still shows the old count for a moment.
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelector<HTMLElement>('[data-ac-plugin="builtins"]')?.innerText ?? "")).includes("2 skills"),
      { timeout: 5_000, timeoutMsg: "with web access off the builtins row does not say 2 skills" },
    );
    const row = await browser.execute(() => {
      const el = document.querySelector<HTMLElement>('[data-ac-plugin="builtins"]');
      return { text: el?.innerText ?? "", buttons: Array.from(el?.querySelectorAll("button") ?? []).map((b) => b.innerText.trim()) };
    });
    expect(row.text).toContain("Ships with the plugin");
    expect(row.text).toContain("2 skills");
    // Served from code: no folder to open or remove.
    expect(row.buttons).toEqual([]);
    await setPluginToggle("builtins", false);
    await waitForAgenticChatSetting(
      (settings) => (settings as unknown as SettingsSnapshot).plugins.enabled?.builtins === false,
      "turning the builtins row off was not saved",
    );
    await setPluginToggle("builtins", true);
    await waitForAgenticChatSetting(
      (settings) => (settings as unknown as SettingsSnapshot).plugins.enabled?.builtins === true,
      "turning the builtins row back on was not saved",
    );
    // Restore the web state the earlier web test in this spec turned on.
    await setSettingToggle("Enable web search & fetch", true);
    await waitForAgenticChatSetting((settings) => (settings as unknown as SettingsSnapshot).web.enabled, "web access was not turned back on");
  });

  it("Vault folder… and Archive file… in the Install plugin modal open a file picker", async () => {
    await selectSettingsTab("Advanced");
    await clickSettingButton("Import", "Install plugin…");
    await browser.waitUntil(async () => (await $(".agentic-chat-install-url").isExisting()), {
      timeout: 5_000,
      timeoutMsg: "Install plugin modal did not open",
    });
    const picks = await browser.execute(() => {
      const seen: Array<{ folder: boolean; ownWindow: boolean }> = [];
      // A capture listener sees the click of an attached input, whichever window
      // made it, and keeps the native dialog, which no test can close, shut.
      const watch = (event: Event) => {
        const input = event.target as HTMLInputElement;
        if (input.type !== "file") return;
        event.preventDefault();
        // Settings is a window of its own: an input made by the main window is not one of its inputs.
        seen.push({ folder: input.hasAttribute("webkitdirectory"), ownWindow: input instanceof HTMLInputElement });
        input.dispatchEvent(new Event("cancel"));
      };
      document.addEventListener("click", watch, true);
      try {
        for (const label of ["Vault folder…", "Archive file…"]) {
          Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
            .find((button) => button.innerText.trim() === label)
            ?.click();
        }
      } finally {
        document.removeEventListener("click", watch, true);
      }
      return seen;
    });
    await browser.keys("Escape");
    await browser.waitUntil(async () => !(await $(".agentic-chat-install-url").isExisting()), {
      timeout: 5_000,
      timeoutMsg: "Install plugin modal did not close",
    });
    // One picker each: the folder one first, then the archive one.
    expect(picks).toEqual([
      { folder: true, ownWindow: true },
      { folder: false, ownWindow: true },
    ]);
  });

  it("installs a plugin package from an archive URL through the Install plugin modal", async function () {
    this.timeout(30_000);
    const encoder = new TextEncoder();
    const packageZip = zipSync({
      "plugin.json": encoder.encode(
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: "my-tool",
          version: "1.0.0",
          description: "E2E import fixture",
        }),
      ),
      "skills/my-tool/SKILL.md": encoder.encode("---\nname: my-tool\ndescription: E2E import fixture skill\n---\n# My tool\n\nUse it well."),
      "mcp.json": encoder.encode(
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: { files: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
        }),
      ),
    });
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/zip" });
      res.end(Buffer.from(packageZip));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("archive server did not bind");
    const archiveUrl = `http://127.0.0.1:${address.port}/my-tool.zip`;
    try {
      await selectSettingsTab("Advanced");
      await clickSettingButton("Import", "Install plugin…");
      await browser.waitUntil(
        async () => (await $(".agentic-chat-install-url").isExisting()),
        { timeout: 5_000, timeoutMsg: "Install plugin modal did not open" },
      );
      // The modal lives outside the settings tab body, so drive it with
      // whole-document queries in the settings window.
      await browser.execute(
        (url) => {
          const input = Array.from(document.querySelectorAll<HTMLInputElement>("input.agentic-chat-install-url"));
          if (input.length === 0) throw new Error("Install URL input not found");
          const target = input[input.length - 1] as HTMLInputElement;
          target.value = url;
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
        },
        archiveUrl,
      );
      await browser.execute(() => {
        const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".setting-item button"))
          .find((candidate) => candidate.innerText.trim() === "Install");
        if (!button) throw new Error("Install button not found in modal");
        button.click();
      });

      await waitForAgenticChatSetting(
        (settings) => (settings as unknown as SettingsSnapshot).plugins.sources?.["my-tool"] === archiveUrl,
        "Imported package source was not persisted",
      );
      await waitForAgenticChatSetting((settings) => {
        const snapshot = settings as unknown as SettingsSnapshot;
        const key = Object.keys(snapshot.plugins.mcpState ?? {}).find((candidate) => candidate.startsWith("plugin_my_tool_"));
        return key !== undefined && snapshot.plugins.mcpState?.[key]?.enabled === false;
      }, "Imported MCP server did not persist disabled by default");

      await browser.waitUntil(
        async () => !(await $(".agentic-chat-install-url").isExisting()),
        { timeout: 5_000, timeoutMsg: "Install plugin modal did not close" },
      );
      await browser.waitUntil(
        async () =>
          await browser.execute(() => {
            const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document;
            const text = root.textContent ?? "";
            return text.includes("my-tool") && text.includes("Source:");
          }),
        { timeout: 5_000, timeoutMsg: "Installed package row did not render in Advanced" },
      );

      // A package the user installs starts enabled, and the toggle persists an
      // explicit true instead of deleting the key.
      await waitForAgenticChatSetting(
        (settings) => (settings as unknown as SettingsSnapshot).plugins.enabled?.["my-tool"] === true,
        "Installed package was not recorded as enabled",
      );
      await setPluginToggle("my-tool", false);
      await waitForAgenticChatSetting(
        (settings) => (settings as unknown as SettingsSnapshot).plugins.enabled?.["my-tool"] === false,
        "Disabling the installed package did not persist false",
      );
      await setPluginToggle("my-tool", true);
      await waitForAgenticChatSetting(
        (settings) => (settings as unknown as SettingsSnapshot).plugins.enabled?.["my-tool"] === true,
        "Re-enabling the installed package did not persist true",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("asks before removing an agent plugin, and Cancel keeps it", async function () {
    this.timeout(30_000);
    const folder = ".agentic-plugins/e2e-remove";
    await closeAgenticChatSettings();
    await browser.executeObsidian(async ({ app }, target) => {
      const plugin = (app as unknown as {
        plugins: {
          plugins: Record<
            string,
            {
              pluginService: {
                scaffoldSkill: (input: { name: string; description: string; body: string }) => Promise<unknown>;
              };
              saveSettings?: () => Promise<void>;
            }
          >;
        };
      }).plugins.plugins["agentic-chat"];
      const existing = app.vault.getAbstractFileByPath(target);
      if (existing) await app.vault.delete(existing, true);
      await plugin.pluginService.scaffoldSkill({ name: "e2e-remove", description: "E2E remove", body: "# E2E" });
      await plugin.saveSettings?.();
    }, folder);
    const modalHas = async (text: string): Promise<boolean> => {
      for (const handle of await browser.getWindowHandles()) {
        await browser.switchToWindow(handle);
        const found = await browser.execute(
          (needle) => (document.querySelector(".modal-container .modal")?.textContent ?? "").includes(needle),
          text,
        );
        if (found) return true;
      }
      return false;
    };
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Advanced");
      await waitForPluginRow("e2e-remove");
      await expectUserSees('[data-ac-plugin="e2e-remove"]');
      const clickRowRemove = async (): Promise<void> => {
        await browser.execute(() => {
          const row = document.querySelector('[data-ac-plugin="e2e-remove"]');
          Array.from(row?.querySelectorAll("button") ?? [])
            .find((button) => button.innerText.trim() === "Remove")
            ?.click();
        });
        await browser.waitUntil(async () => await modalHas("Remove e2e-remove?"), {
          timeout: 5_000,
          timeoutMsg: "the plugin Remove confirmation did not open",
        });
        expect(await modalHas("This deletes its folder from the vault.")).toBe(true);
      };
      await clickRowRemove();
      await clickConfirmModalButton("Cancel");
      await waitForPluginRow("e2e-remove");
      await clickRowRemove();
      await clickConfirmModalButton("Remove");
      await browser.waitUntil(
        async () => {
          const settings = await readAgenticChatSettings<{
            plugins?: { enabled?: Record<string, boolean> };
          }>();
          return !settings.plugins?.enabled?.["e2e-remove"];
        },
        { timeout: 5_000, timeoutMsg: "confirmed plugin Remove did not delete the plugin" },
      );
      await browser.waitUntil(
        async () => !(await $('[data-ac-plugin="e2e-remove"]').isExisting()),
        { timeout: 5_000, timeoutMsg: "the removed plugin row did not leave the settings page" },
      );
    } finally {
      await closeAgenticChatSettings();
      await browser.executeObsidian(async ({ app }, target) => {
        const existing = app.vault.getAbstractFileByPath(target);
        if (existing) await app.vault.delete(existing, true);
      }, folder);
      await openAgenticChatSettings();
    }
  });

  it("persists observability settings through the Advanced tab", async function () {
    await selectSettingsTab("Advanced");
    await setSettingToggle("Enable observability", true);
    await waitForSetting("Backend");
    await setSettingSelect("Backend", "langfuse");
    await waitForSetting("Langfuse base URL");
    await setSettingText("Langfuse base URL", "https://langfuse.corp.example");
    await setSettingSelect("Payload detail", "redacted-previews");
    await setSettingRange("Sample rate", 25);
    // The canonical form: a reload of data.json (Obsidian can take our own save for an external change) adds the slash.
    await setSettingText("HTTP proxy", "http://192.0.2.10:3128/", "observability");
    await setSettingText("No proxy", "localhost,*.corp.example", "observability");
    await setSettingText("Langfuse public key", "pk-lf-e2e");
    await setSettingText("Langfuse secret key", "sk-lf-e2e");

    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot;
      return (
        snapshot.observability.enabled &&
        snapshot.observability.backend === "langfuse" &&
        snapshot.observability.endpoint === "https://langfuse.corp.example" &&
        snapshot.observability.payloadMode === "redacted-previews" &&
        snapshot.observability.sampleRate === 25 &&
        snapshot.observability.proxyUrl === "http://192.0.2.10:3128/" &&
        snapshot.observability.noProxy === "localhost,*.corp.example" &&
        snapshot.observability.langfusePublicKey === "pk-lf-e2e" &&
        snapshot.observability.langfuseSecretKey === "sk-lf-e2e"
      );
    }, "Observability settings were not persisted from the settings UI");

    expect(await readSecret(LANGFUSE_PUBLIC_KEY_SECRET_ID)).toBe("pk-lf-e2e");
    expect(await readSecret(LANGFUSE_SECRET_KEY_SECRET_ID)).toBe("sk-lf-e2e");
    const stored = await readStoredData();
    const storedObservability = stored.observability as { langfusePublicKey?: string; langfuseSecretKey?: string; authHeaderValue?: string };
    expect(storedObservability.langfusePublicKey).toBeUndefined();
    expect(storedObservability.langfuseSecretKey).toBeUndefined();
    expect(storedObservability.authHeaderValue).toBeUndefined();
    expect("langfusePublicKey" in storedObservability).toBe(false);
    expect("langfuseSecretKey" in storedObservability).toBe(false);
    expect("authHeaderValue" in storedObservability).toBe(false);
  });

  it("moves a proxy password typed in the Advanced tab to secret storage (#471)", async function () {
    await selectSettingsTab("Advanced");
    await setSettingToggle("Enable observability", true);
    await waitForSetting("HTTP proxy", "observability");
    await setSettingText("HTTP proxy", "http://proxyuser:e2e-proxy-pass@192.0.2.10:3128/", "observability");

    // The redraw runs only after the save resolves, so once the field shows the
    // stored state, data.json and the secret store hold this write.
    await browser.waitUntil(
      async () => {
        const row = await readSectionRow("observability", "HTTP proxy");
        return row.value === "http://192.0.2.10:3128/" && row.desc.includes("Proxy credentials are stored");
      },
      { timeout: 5_000, timeoutMsg: "The HTTP proxy field did not show the stored-credentials state" },
    );
    expect(
      ((await readAgenticChatSettings()) as unknown as SettingsSnapshot).observability.proxyUrl,
    ).toBe("http://192.0.2.10:3128/");
    expect(await readSecret(OBSERVABILITY_PROXY_CREDENTIALS_SECRET_ID)).toBe("proxyuser:e2e-proxy-pass");
    const stored = await readStoredData();
    expect(JSON.stringify(stored)).not.toContain("e2e-proxy-pass");
    expect((stored.observability as { proxyUrl?: string }).proxyUrl).toBe("http://192.0.2.10:3128/");
    if (process.env.AGENTIC_CHAT_SCREENSHOT_DIR) {
      await browser.saveScreenshot(`${process.env.AGENTIC_CHAT_SCREENSHOT_DIR}/settings-proxy-credentials.png`);
    }
  });

  it("persists plugin folder (Advanced) and ignored globs (Agent)", async function () {
    await selectSettingsTab("Advanced");
    await setSettingText("Plugins folder", ".agentic-plugins-e2e");
    await selectSettingsTab("Agent");
    await setSettingText("Ignored paths", "Private/\n*.secret.md");

    const settings = await readAgenticChatSettings<SettingsSnapshot>();
    expect(settings.plugins.folder).toBe(".agentic-plugins-e2e");
    expect(settings.ignoredGlobs).toBe("Private/\n*.secret.md");
  });

  it("says so when a typed number is out of range, and clamps the field (SET-11)", async function () {
    await selectSettingsTab("Agent");
    await setSettingText("Cost alert (USD)", "-5");
    await browser.waitUntil(
      async () => (await readSettingText("Cost alert (USD)")) === "0",
      { timeout: 5_000, timeoutMsg: "the field kept the out-of-range value -5" },
    );
    const note = await browser.execute(() => {
      const items = Array.from(document.querySelectorAll<HTMLElement>(".setting-item"));
      const item = items.find((el) => el.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === "Cost alert (USD)");
      const el = item?.querySelector<HTMLElement>(".agentic-chat-settings-note");
      return { text: el?.innerText ?? "", shown: Boolean(el && el.getBoundingClientRect().height > 0) };
    });
    expect(note.text).toContain("-5 is outside 0 to 1,000,000");
    expect(note.shown).toBe(true);
  });

  it("saves the spend cap for all conversations to data.json", async function () {
    await selectSettingsTab("Agent");
    await setSettingText("Spend cap, all conversations (USD)", "12.5");
    await browser.waitUntil(
      async () => {
        const stored = await readStoredData();
        return (stored.notifications as { totalCapUsd?: number } | undefined)?.totalCapUsd === 12.5;
      },
      { timeout: 5_000, timeoutMsg: "Spend cap, all conversations was not saved to data.json" },
    );
    await setSettingText("Spend cap, all conversations (USD)", "0");
  });

  it("puts the network proxy group at the end of the Models tab", async function () {
    await selectSettingsTab("Models");
    const names = await browser.execute(() => {
      const root = document.querySelector(".agentic-chat-settings-tabbody") ?? document;
      return Array.from(root.querySelectorAll<HTMLElement>(".setting-item .setting-item-name")).map((el) => el.innerText.trim());
    });
    expect(names.slice(-3)).toEqual(["Network proxy (all profiles, advanced)", "HTTP proxy", "No proxy"]);
  });

  it("keeps a moved setting (cost alert) after close and reopen", async function () {
    await selectSettingsTab("Agent");
    await setSettingText("Cost alert (USD)", "3.5");
    await browser.waitUntil(
      async () => {
        const stored = await readStoredData();
        const notifications = stored.notifications as { costAlertUsd?: number } | undefined;
        return notifications?.costAlertUsd === 3.5;
      },
      { timeout: 5_000, timeoutMsg: "Cost alert was not saved to data.json" },
    );

    await closeAgenticChatSettings();
    await openAgenticChatSettings();
    await selectSettingsTab("Agent");
    expect(await readSettingText("Cost alert (USD)")).toBe("3.5");
  });

  it("rejects an ignore rule the matcher would drop, with a note, and keeps the saved rules", async function () {
    await selectSettingsTab("Agent");
    const before = (await readStoredData()).ignoredGlobs;
    await setSettingText("Ignored paths", `${"a".repeat(201)}/`);
    const note = await browser.execute(() => {
      const items = Array.from(document.querySelectorAll<HTMLElement>(".setting-item"));
      const item = items.find((el) => el.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === "Ignored paths");
      const el = item?.querySelector<HTMLElement>(".agentic-chat-settings-note");
      return { text: el?.innerText ?? "", shown: Boolean(el && el.getBoundingClientRect().height > 0) };
    });
    expect(note.text).toContain("characters (the limit is 200)");
    expect(note.shown).toBe(true);
    // Nothing was saved: a rule that would be dropped must never look protected.
    expect((await readStoredData()).ignoredGlobs).toBe(before);
  });

  it("keeps one changed setting per tab after close and reopen", async function () {
    // Set the values here, so the test also passes alone (--grep) and not only after the tests above.
    await selectSettingsTab("Models");
    await setSettingSelect("Default profile", "openai-compatible");
    await waitForSetting("Base URL");
    await setSettingText("Base URL", "https://llm.example/api");
    await selectSettingsTab("Agent");
    await setSettingSelect("Write file", "deny");
    await setSettingText("Cost alert (USD)", "3.5");
    await selectSettingsTab("Advanced");
    await setSettingText("Plugins folder", ".agentic-plugins-e2e");
    await waitForAgenticChatSetting((settings) => {
      const snapshot = settings as unknown as SettingsSnapshot & {
        notifications: { costAlertUsd: number };
        plugins: { folder: string };
      };
      return (
        snapshot.openaiCompatibleBaseUrl === "https://llm.example/api" &&
        snapshot.approval.perTool.write === "deny" &&
        snapshot.notifications.costAlertUsd === 3.5 &&
        snapshot.plugins.folder === ".agentic-plugins-e2e"
      );
    }, "the four changed settings were not saved");
    await closeAgenticChatSettings();
    await openAgenticChatSettings();

    await selectSettingsTab("Models");
    expect(await readSettingText("Base URL")).toBe("https://llm.example/api");

    await selectSettingsTab("Agent");
    expect(await readSettingSelect("Write file")).toBe("deny");
    expect(await readSettingText("Cost alert (USD)")).toBe("3.5");

    await selectSettingsTab("Advanced");
    expect(await readSettingText("Plugins folder")).toBe(".agentic-plugins-e2e");
  });
});

// Settings <-> composer mode sync (was settings-mode-sync.e2e.ts, #393 T13).
/** Seed the note the chat view points at, so opening the chat has an active file. */
async function seedWelcomeNote(): Promise<void> {
  await browser.executeObsidian(async ({ app, obsidian }) => {
    const body = "# Welcome\n\nSettings mode sync fixture.";
    const existing = app.vault.getAbstractFileByPath("Welcome.md");
    const file = existing instanceof obsidian.TFile ? existing : await app.vault.create("Welcome.md", body);
    if (existing instanceof obsidian.TFile) await app.vault.modify(existing, body);
    await app.workspace.getLeaf(false).openFile(file);
  });
}

async function readToggleState(): Promise<{ checked: string | null; label: string | null }> {
  return await browser.execute(() => {
    const toggle = document.querySelector<HTMLElement>('[data-ac="mode-toggle"]');
    if (!toggle) throw new Error("composer mode toggle not found");
    return { checked: toggle.getAttribute("aria-checked"), label: toggle.getAttribute("aria-label") };
  });
}

/** Settings persist before the mode broadcast repaints the composer; poll the DOM. */
async function waitForToggleState(expected: { checked: string; label: string }): Promise<void> {
  await browser.waitUntil(
    async () => {
      const state = await readToggleState();
      return state.checked === expected.checked && state.label === expected.label;
    },
    {
      interval: 250,
      timeout: 5_000,
      timeoutMsg: `composer toggle did not become ${expected.checked} / ${expected.label}`,
    },
  );
}

describe("agentic-chat runtime mode", function () {
  before(async function () {
    // The settings UI suite above leaves its window open.
    await closeAgenticChatSettings();
    await seedWelcomeNote();
    await browser.executeObsidianCommand("agentic-chat:open-chat");
    await $('[data-ac="view"]').waitForExist();
    await waitForComposerReady();
  });

  after(async function () {
    await closeAgenticChatSettings();
  });

  it("has no Permission mode setting row and starts in Safe", async function () {
    await openAgenticChatSettings();
    await selectSettingsTab("Agent");
    expect(await readSettingsBodyText()).not.toContain("Permission mode");
    await closeAgenticChatSettings();

    expect(await readToggleState()).toMatchObject({
      checked: "false",
      label: "Permission mode: Safe",
    });
  });

  it("keeps the composer toggle runtime-only", async function () {
    await focusMainWindow();
    await $('[data-ac="mode-toggle"]').click();
    const dialog = $(".modal-container .modal");
    await dialog.waitForExist({ timeout: 5_000, timeoutMsg: "switching to YOLO did not ask to confirm" });
    await browser.execute(() => {
      Array.from(document.querySelectorAll<HTMLButtonElement>(".modal-container .modal button"))
        .find((button) => button.textContent === "Switch to YOLO")
        ?.click();
    });
    await waitForToggleState({ checked: "true", label: "Permission mode: YOLO" });

    const stored = await browser.executeObsidian(async ({ app }) => {
      const raw = await app.vault.adapter.read(`${app.vault.configDir}/plugins/agentic-chat/data.json`);
      return JSON.parse(raw) as Record<string, unknown>;
    });
    expect("mode" in stored).toBe(false);
  });
});
