import { readFileSync } from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { TOOL_CATALOG } from "../../../src/tools/tool-catalog";
import { denyApproval, submitComposer, waitForApproval, waitForTranscript } from "../support/chat";
import { clearNotices, type Scenario } from "../support/scenario";
import { gatewayUrl, must, noticeText, restartPlugin, secretsNow, storedText } from "../support/settings-scenario";
import {
  clickSettingButton,
  closeAgenticChatSettings,
  focusMainWindow,
  focusSettingsWindow,
  openAgenticChatSettings,
  readAgenticChatSettings,
  readSecret,
  readSettingPlaceholder,
  readSettingSelect,
  readSettingsBodyText,
  readSettingsTabLabels,
  readSettingText,
  readStoredData,
  selectSettingsTab,
  setSettingSelect,
  setSettingText,
  setSettingToggle,
  waitForAgenticChatSetting,
  waitForSetting,
} from "../support/settings-ui";
import { pickSuggestion } from "../support/suggest";
import { expectUserSees } from "../support/visible";
import { text, tool } from "../../support/fake-gateway";

/** Settings: secrets, saved values, and an older data.json. Each `act` uses the real settings window. */

const GATEWAY_KEY_ID = "agentic-chat-openai-compatible-api-key";
const OPENROUTER_KEY_ID = "agentic-chat-openrouter-api-key";
const WEB_KEY_ID = "agentic-chat-web-search-api-key";
const MCP_BEARER_ID = "scenario-old-mcp-bearer";
const MCP_CLIENT_ID = "scenario-old-mcp-client";

/** Run `steps` with the settings window open, and close it also when a step fails: an open window breaks every later scenario. */
async function inSettings(steps: () => Promise<void>): Promise<void> {
  await openAgenticChatSettings();
  try {
    await steps();
  } finally {
    await closeAgenticChatSettings();
  }
}

/** data.json while the settings window has the focus. */
async function storedInSettings(): Promise<string> {
  return JSON.stringify(await readStoredData());
}

interface Row {
  name: string;
  value: string;
  shown: string;
  note: string;
  desc: string;
  disabled: boolean;
  on: boolean;
}

/** The rows of one settings section, as the page shows them. */
async function sectionRows(section: string): Promise<Row[]> {
  await focusSettingsWindow();
  return await browser.execute((id) => {
    const root = document.querySelector(`.agentic-chat-settings-section[data-settings-section="${id}"]`);
    return Array.from(root?.querySelectorAll<HTMLElement>(".setting-item") ?? []).map((item) => {
      const select = item.querySelector<HTMLSelectElement>("select");
      const note = item.querySelector<HTMLElement>(".agentic-chat-settings-note");
      const toggle = item.querySelector<HTMLElement>(".checkbox-container");
      return {
        name: item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() ?? "",
        value: select?.value ?? item.querySelector<HTMLInputElement>("input:not([type='checkbox'])")?.value ?? "",
        shown: select?.selectedOptions[0]?.textContent?.trim() ?? "",
        note: note && note.getBoundingClientRect().height > 0 ? note.innerText : "",
        desc: item.querySelector<HTMLElement>(".setting-item-description")?.innerText ?? "",
        disabled: toggle?.classList.contains("is-disabled") ?? false,
        on: toggle?.classList.contains("is-enabled") ?? false,
      };
    });
  }, section);
}

async function mustHoldSecrets(wanted: Record<string, string>): Promise<void> {
  const stored = await secretsNow(Object.keys(wanted));
  const wrong = Object.keys(wanted).filter((id) => stored[id] !== wanted[id]);
  must(wrong.length === 0, `secret storage lost or changed: ${wrong.map((id) => `${id} is ${JSON.stringify(stored[id])}`).join(", ")}`);
}

async function rowOf(section: string, name: string): Promise<Row | undefined> {
  return (await sectionRows(section)).find((row) => row.name === name);
}

export const typedKeyIsSecret: Scenario = {
  id: "SET-key-typed-is-secret",
  claims: ["SET-2", "SET-3"],
  settings: { web: { enabled: true, searchProvider: "tavily" } },
  turns: [text("Answered with the new key.")],
  act: async () => {
    const typed = ["typed-in-settings", "typed-for-the-web", "typed-for-a-profile"];
    const inFile = async (): Promise<string[]> => ((file) => typed.filter((key) => file.includes(key)))(await storedInSettings());
    await inSettings(async () => {
      await selectSettingsTab("Advanced");
      await setSettingText("Search API key", "typed-for-the-web");
      await browser.waitUntil(async () => (await readSecret(WEB_KEY_ID)) === "typed-for-the-web", { timeout: 5_000, timeoutMsg: "the typed web key never reached secret storage" });
      await selectSettingsTab("Models");
      // The runner sets the provider behind the page: choose it here too, so the page shows its key row.
      await setSettingSelect("Default profile", "openai-compatible");
      await setSettingText("API key", "typed-in-settings");
      await browser.waitUntil(async () => (await readSecret(GATEWAY_KEY_ID)) === "typed-in-settings", { timeout: 5_000, timeoutMsg: "the typed key never reached secret storage" });
      // The key of an added profile is stored in another way.
      await clickSettingButton("Profile", "Add profile");
      await pickSuggestion("OpenAI-compatible", { anyWindow: true });
      await browser.waitUntil(async () => (await readSettingText("Name")) === "New profile", { timeout: 5_000, timeoutMsg: "the new profile is not shown" });
      const profileId = Object.entries((await readAgenticChatSettings<{ profiles: Record<string, { name?: string }> }>()).profiles).find(([, profile]) => profile.name === "New profile")?.[0] ?? "";
      await setSettingText("API key", "typed-for-a-profile");
      await browser.waitUntil(async () => (await readSecret(`agentic-chat-profile-${profileId}-api-key`)) === "typed-for-a-profile", { timeout: 5_000, timeoutMsg: "the typed key of the profile never reached secret storage" });
      // The secret is stored before the file is written: a later save that is in the file proves that the file is current.
      await setSettingText("No proxy", "localhost,127.0.0.1,::1,saved-after.example");
      await browser.waitUntil(async () => (await storedInSettings()).includes("saved-after.example"), { timeout: 5_000, timeoutMsg: "the change after the key was not saved" });
      must((await inFile()).length === 0, `data.json holds the typed key: ${(await inFile()).join(", ")}`);
    });
    // A new window reads what is stored: dots, and the value nowhere on the page.
    await inSettings(async () => {
      for (const [tab, row] of [["Models", "API key"], ["Advanced", "Search API key"]]) {
        await selectSettingsTab(tab);
        must((await readSettingPlaceholder(row)) === "••••••••", `a stored key does not show as dots: ${row}`);
        const page = await browser.execute(() => [document.documentElement.outerHTML, ...Array.from(document.querySelectorAll("input, textarea")).map((el) => (el as HTMLInputElement).value)].join("\n"));
        must(!typed.some((key) => page.includes(key)), `the settings page holds the value of a stored key: ${row}`);
      }
    });
    await submitComposer("hello");
    await waitForTranscript("Answered with the new key.", 30_000);
  },
  expect: {
    sees: ["Answered with the new key."],
    wire: { requests: 1, custom: (requests) => (requests[0]?.headers?.authorization === "Bearer typed-in-settings" ? [] : [`the turn used ${String(requests[0]?.headers?.authorization)}, not the typed key`]) },
  },
};

export const threeTabsKeepTheirSettings: Scenario = {
  id: "SET-tabs-rows-and-saved-values",
  claims: ["SET-1", "SET-4", "SET-5"],
  vault: { "Scenario/Read.md": "The reading note." },
  turns: [
    tool("read", { path: "Scenario/Read.md" }, { id: "call_read" }),
    tool("write", { path: "Scenario/New.md", content: "new" }, { id: "call_write" }),
    text("Read it, did not write it."),
  ],
  act: async () => {
    await inSettings(async () => {
      const tabs = await readSettingsTabLabels();
      must(JSON.stringify(tabs) === '["Models","Agent","Advanced"]', `the settings tabs are ${JSON.stringify(tabs)}`);
      await selectSettingsTab("Agent");
      await waitForSetting("Search tools", "approval");
      // One row per tool, each on its default, with the default named. An experiment's tool has none while it is off.
      const catalog = TOOL_CATALOG.filter((entry) => !entry.experiment);
      const rows = (await sectionRows("approval")).filter((row) => row.shown !== "");
      const shown = rows.map((row) => `${row.name}: ${row.shown}`).sort();
      const wanted = catalog.map((entry) => `${entry.label}: Default (${entry.mutating ? "ask" : "allow"})`).sort();
      must(JSON.stringify(shown) === JSON.stringify(wanted), `the approval rows are ${JSON.stringify(shown)}, expected ${JSON.stringify(wanted)}`);
      // One change in each tab.
      await setSettingText("Cost alert (USD)", "3.5");
      await setSettingSelect("Delete file or folder", "deny");
      await selectSettingsTab("Models");
      await setSettingText("No proxy", "localhost,127.0.0.1,::1,kept.example");
      await selectSettingsTab("Advanced");
      await setSettingText("Plugins folder", ".agentic-plugins-kept");
      await waitForAgenticChatSetting((settings) => (settings.plugins as { folder: string }).folder === ".agentic-plugins-kept", "the plugins folder was not saved");
    });
    await inSettings(async () => {
      await selectSettingsTab("Agent");
      must((await readSettingText("Cost alert (USD)")) === "3.5", "the cost alert did not survive close and reopen");
      must((await readSettingSelect("Delete file or folder")) === "deny", "the Deny row did not survive close and reopen");
      await selectSettingsTab("Models");
      must((await readSettingText("No proxy")) === "localhost,127.0.0.1,::1,kept.example", "the no-proxy list did not survive close and reopen");
      await selectSettingsTab("Advanced");
      must((await readSettingText("Plugins folder")) === ".agentic-plugins-kept", "the plugins folder did not survive close and reopen");
    });
    // The default is the real one: a read runs, a write asks.
    await submitComposer("read, then write");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("Read it, did not write it.", 30_000);
  },
  expect: {
    sees: ["Read it, did not write it."],
    session: { toolResults: { call_read: { isError: false }, call_write: { isError: true } }, contains: ["The reading note."] },
    wire: { requests: 3 },
  },
};

export const oldDataFileLoads: Scenario = {
  id: "SET-old-data-file",
  claims: ["SET-6", "SET-7"],
  turns: [tool("write", { path: "Scenario/Old.md", content: "x" }, { id: "call_old" }), text("Not written.")],
  act: async () => {
    // A file from before secret storage: two keys and the secrets of an MCP server in plain text, a stored mode, and one key that is already a secret.
    const data = {
      provider: "openai-compatible",
      openaiCompatibleBaseUrl: await gatewayUrl(),
      openaiCompatibleModel: "fake-model",
      openaiCompatibleApiKey: "old-plain-gateway",
      openrouterApiKeySecretId: OPENROUTER_KEY_ID,
      mode: "yolo",
      web: { enabled: false, searchProvider: "tavily", searchApiKey: "old-plain-search" },
      plugins: { mcpState: { "old-server": { authType: "bearer", authHeaderValue: "old-plain-bearer", authHeaderValueSecretId: MCP_BEARER_ID, oauth: { clientSecret: "old-plain-client", clientSecretSecretId: MCP_CLIENT_ID } } } },
    };
    await restartPlugin({ data, secrets: { [GATEWAY_KEY_ID]: "", [WEB_KEY_ID]: "", [MCP_BEARER_ID]: "", [MCP_CLIENT_ID]: "", [OPENROUTER_KEY_ID]: "already-secret" } });
    await browser.waitUntil(async () => !(await storedText()).includes("old-plain"), { timeout: 10_000, timeoutMsg: "data.json still holds a key in plain text" });
    await mustHoldSecrets({ [GATEWAY_KEY_ID]: "old-plain-gateway", [WEB_KEY_ID]: "old-plain-search", [MCP_BEARER_ID]: "old-plain-bearer", [MCP_CLIENT_ID]: "old-plain-client", [OPENROUTER_KEY_ID]: "already-secret" });
    // The stored YOLO does not count: the plugin starts in Safe, so the write asks.
    await submitComposer("write the old note");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("Not written.", 30_000);
    must(!(await noticeText()).includes("Allow automatically"), "a stored YOLO shows the notice about the global allow");
    // A switch to YOLO is not saved either, and Settings has no row for it.
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="mode-toggle"]')?.click());
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>(".modal-container .modal button")).find((button) => button.textContent === "Switch to YOLO");
          confirm?.click();
          return document.querySelector('[data-ac="mode-toggle"]')?.getAttribute("aria-checked") === "true";
        }),
      { timeout: 5_000, timeoutMsg: "the switch to YOLO did not happen" },
    );
    await inSettings(async () => {
      await selectSettingsTab("Agent");
      must(!/permission mode/i.test(await readSettingsBodyText()), "Settings has a Permission mode row");
      // A save after the switch: the file must still not know the mode.
      await setSettingText("Cost alert (USD)", "2");
      await browser.waitUntil(async () => ((await readStoredData()).notifications as { costAlertUsd: number }).costAlertUsd === 2, { timeout: 5_000, timeoutMsg: "the cost alert was not saved" });
      const stored = await readStoredData();
      must(!("mode" in stored) && !JSON.stringify(stored).includes('"yolo"'), "data.json holds the permission mode");
    });
  },
  expect: {
    sees: ["Not written."],
    session: { toolResults: { call_old: { isError: true } } },
    wire: { requests: 2, custom: (requests) => (requests[0]?.headers?.authorization === "Bearer old-plain-gateway" ? [] : ["the turn did not use the migrated key"]) },
  },
};

const FIXTURE = path.join("test", "fixtures", "releases", "1.1.0");
const GLOBAL_ALLOW_NOTICE = '"Allow automatically" for vault changes was removed.';

export const upgradeFrom110: Scenario = {
  id: "SET-upgrade-from-1.1.0",
  claims: ["SET-12", "SET-15"],
  turns: [tool("write", { path: "Scenario/Upgraded.md", content: "x" }, { id: "call_up" }), text("The upgrade asks.")],
  act: async () => {
    // The file and the secret ids that release 1.1.0 wrote; only the gateway and the policy are this test's.
    const captured = JSON.parse(readFileSync(path.join(FIXTURE, "data.json"), "utf8")) as Record<string, unknown>;
    const ids = Object.keys(JSON.parse(readFileSync(path.join(FIXTURE, "secrets.json"), "utf8")) as Record<string, string>);
    const secrets = Object.fromEntries(ids.map((id, index) => [id, `kept-secret-${index}`]));
    const url = await gatewayUrl();
    // A proxy password exists only with a proxy URL. The fake gateway is on localhost, which bypasses it.
    const withProxy = (group: string) => ({ ...(captured[group] as object), proxyUrl: "http://192.0.2.10:3128/" });
    const fileWith = (mutating: string) => ({
      ...captured,
      provider: "openai-compatible",
      openaiCompatibleBaseUrl: url,
      openaiCompatibleModel: "fake-model",
      approval: { mutating, perTool: {} },
      network: withProxy("network"),
      mcp: withProxy("mcp"),
      observability: withProxy("observability"),
    });
    // Ask and Deny lose nothing the user must know about: no notice.
    for (const policy of ["ask", "deny"]) {
      await clearNotices();
      await restartPlugin({ data: fileWith(policy), secrets });
      must(!(await noticeText()).includes("Allow automatically"), `a stored global ${policy} shows the notice about allow`);
    }
    await clearNotices();
    await restartPlugin({ data: fileWith("allow"), secrets });
    await browser.waitUntil(async () => (await noticeText()).includes(GLOBAL_ALLOW_NOTICE), { timeout: 10_000, timeoutMsg: "no notice says that the global allow was removed" });
    const notice = await noticeText();
    must(notice.includes("set its row to Allow in Settings → Agent → Per-tool overrides"), `the notice does not say how to allow a tool: ${notice}`);
    await expectUserSees(".notice");
    await mustHoldSecrets(secrets);
    must(!(await storedText()).includes("kept-secret"), "the upgrade wrote a secret to data.json");
    // Once: the next start is silent, and the file loads as Ask, so a write asks.
    await clearNotices();
    await restartPlugin();
    must(!(await noticeText()).includes("Allow automatically"), "the notice shows again on the next start");
    await submitComposer("write after the upgrade");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("The upgrade asks.", 30_000);
  },
  expect: {
    sees: ["The upgrade asks."],
    session: { toolResults: { call_up: { isError: true } } },
    wire: {
      requests: 2,
      custom: (requests) => (/^Bearer kept-secret-\d$/.test(String(requests[0]?.headers?.authorization)) ? [] : [`the turn used ${String(requests[0]?.headers?.authorization)}, not the key 1.1.0 stored`]),
    },
  },
};

const PROXIES = [
  { tab: "Models", section: "models", secret: "agentic-chat-network-proxy-credentials" },
  { tab: "Advanced", section: "mcp", secret: "agentic-chat-mcp-proxy-credentials" },
  { tab: "Advanced", section: "observability", secret: "agentic-chat-observability-proxy-credentials" },
];

export const proxyPasswordIsSecret: Scenario = {
  id: "SET-proxy-password",
  claims: ["SET-9"],
  settings: { mcp: { enabled: true }, observability: { enabled: true } },
  turns: [],
  act: async () => {
    await inSettings(async () => {
      for (const { tab, section, secret } of PROXIES) {
        await selectSettingsTab(tab);
        await setSettingText("HTTP proxy", `http://user:proxy-pass-${section}@192.0.2.10:3128/`, section);
        // The row redraws after the save: the URL without the password, and a line that says where it went.
        await browser.waitUntil(
          async () => {
            const row = await rowOf(section, "HTTP proxy");
            return row?.value === "http://192.0.2.10:3128/" && row.desc.includes("Proxy credentials are stored");
          },
          { timeout: 5_000, timeoutMsg: `the ${section} proxy field still shows the password, or does not say that it is stored` },
        );
        must((await readSecret(secret)) === `user:proxy-pass-${section}`, `secret storage lacks the ${section} proxy password`);
      }
      const stored = await storedInSettings();
      must(!stored.includes("proxy-pass"), "data.json holds a proxy password");
      must(stored.split("http://192.0.2.10:3128/").length === PROXIES.length + 1, "data.json lacks a proxy URL");
    });
  },
  expect: { wire: { requests: 0 } },
};

export const numbersAreClamped: Scenario = {
  id: "SET-number-clamped",
  claims: ["SET-11"],
  turns: [],
  act: async () => {
    await inSettings(async () => {
      await selectSettingsTab("Agent");
      const typed = [
        { name: "Cost alert (USD)", raw: "-5", saved: "0", note: "-5 is outside 0 to 1,000,000. Saved 0.", key: "costAlertUsd" },
        { name: "Spend cap per conversation (USD)", raw: "2000000", saved: "1000000", note: "2000000 is outside 0 to 1,000,000. Saved 1,000,000.", key: "costCapUsd" },
      ];
      for (const { name, raw, saved, note, key } of typed) {
        // Start from another value, so the clamped one is a real write.
        await setSettingText(name, "7");
        await setSettingText(name, raw);
        await browser.waitUntil(async () => (await rowOf("notifications", name))?.value === saved, { timeout: 5_000, timeoutMsg: `${name} did not clamp ${raw} to ${saved}` });
        const row = await rowOf("notifications", name);
        must(row?.note === note, `the note beside ${name} is ${JSON.stringify(row?.note)}, expected ${JSON.stringify(note)}`);
        await browser.waitUntil(async () => String(((await readStoredData()).notifications as Record<string, number>)[key]) === saved, { timeout: 5_000, timeoutMsg: `data.json does not hold ${saved} for ${name}` });
      }
    });
  },
  expect: { wire: { requests: 0 } },
};

const SCRIPTS = "Scripts (run_script)";

export const experimentsAreOptIn: Scenario = {
  id: "SET-experiments",
  claims: ["SET-16"],
  turns: [],
  act: async () => {
    // A first start, with no data.json values: everything experimental is off.
    await restartPlugin({ data: {} });
    await inSettings(async () => {
      await selectSettingsTab("Agent");
      await waitForSetting(SCRIPTS, "experimental");
      const toggles = (await sectionRows("experimental")).filter((row) => row.name !== "" && row.name !== "Experimental");
      must(toggles.length > 0 && toggles.every((row) => !row.on), "an experiment is on in a new install");
      must((await rowOf("approval", "Run script")) === undefined, "the tool of an experiment that is off has a row");
      await setSettingToggle(SCRIPTS, true);
      await waitForSetting("Run script", "approval");
      await waitForAgenticChatSetting((settings) => (settings.experiments as Record<string, boolean>).codemode === true, "turning Scripts on was not saved");
    });
    // The same settings on a device with no worker: off, locked, and it says why.
    await browser.execute(() => {
      const page = window as unknown as { Worker?: unknown; e2eWorker?: unknown };
      page.e2eWorker = page.Worker;
      page.Worker = undefined;
    });
    try {
      await restartPlugin();
      await inSettings(async () => {
        await selectSettingsTab("Agent");
        await waitForSetting(SCRIPTS, "experimental");
        const row = await rowOf("experimental", SCRIPTS);
        must(row?.on === false && row.disabled, `without a worker the toggle is ${JSON.stringify(row)}`);
        must(row.desc.includes("Not available on this device: this app has no Web Worker."), `without a worker the reason is ${JSON.stringify(row.desc)}`);
      });
    } finally {
      await focusMainWindow();
      await browser.execute(() => {
        const page = window as unknown as { Worker?: unknown; e2eWorker?: unknown };
        page.Worker = page.e2eWorker;
      });
    }
  },
  expect: { wire: { requests: 0 } },
};

export const newServerRemovesKey: Scenario = {
  id: "SET-new-server-removes-key",
  claims: ["SET-23"],
  turns: [text("Never asked.")],
  act: async (gateway) => {
    await inSettings(async () => {
      await selectSettingsTab("Models");
      // The runner sets the provider behind the page: choose it here too, so the page shows its key row.
      await setSettingSelect("Default profile", "openai-compatible");
      must((await readSettingPlaceholder("API key")) === "••••••••", "the scenario starts without a stored key");
      await setSettingText("Base URL", "https://other-server.invalid/v1");
      await browser.waitUntil(async () => (await secretsNow([GATEWAY_KEY_ID]))[GATEWAY_KEY_ID] === "", { timeout: 5_000, timeoutMsg: "the key of the previous server is still stored" });
      must((await readSettingPlaceholder("API key")) !== "••••••••", "the field still shows a stored key");
      // The notice is in the window the user looks at, so read it before the window closes.
      await browser.waitUntil(async () => (await noticeText()).includes("The API key was removed, because it belongs to the previous server."), { timeout: 5_000, timeoutMsg: "no notice in the settings window says that the key was removed" });
    });
    must(gateway.chatRequests.length === 0, "a request went out");
  },
  expect: { wire: { requests: 0 } },
};
