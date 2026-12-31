import { browser } from "@wdio/globals";
import { submitComposer, waitForIdle, waitForTranscript } from "../support/chat";
import { addServerInSettings, installStubPackage, mcpToolNames, must, PACKAGE, readSignInLink, removeStubPackage, setMobilePlatform } from "../support/mcp-scenario";
import { startMcpStub, stopMcpStub, type McpStubOptions } from "../support/mcp-stub";
import type { Scenario } from "../support/scenario";
import { noticeText, restartPlugin, secretsNow, storedText } from "../support/settings-scenario";
import {
  clickConfirmModalButton,
  clickMcpAddButton,
  closeAgenticChatSettings,
  focusMainWindow,
  focusSettingsWindow,
  openAgenticChatSettings,
  openMcpAdvancedFolds,
  readAgenticChatSettings,
  readSettingsBodyText,
  selectSettingsTab,
  setSettingSelect,
  setSettingText,
  setSettingTextByPlaceholder,
  waitForMcpAddRow,
  waitForSetting,
} from "../support/settings-ui";
import { expectUserSees } from "../support/visible";
import { text, tool } from "../../support/fake-gateway";

/** What the user does with an MCP server in Settings: its address, its secret, its removal, and its sign-in. */

const HEADER = ".agentic-chat-mcp-server-header";
const BANNER = ".agentic-chat-oauth-banner";

async function openMcpSettings(): Promise<void> {
  await openAgenticChatSettings();
  await selectSettingsTab("Advanced");
  await waitForMcpAddRow();
}

/** The names and lines of the servers that Settings lists. */
async function serverRows(): Promise<string[]> {
  await focusSettingsWindow();
  return await browser.execute((selector) => Array.from(document.querySelectorAll<HTMLElement>(selector)).map((row) => row.innerText), HEADER);
}

/** Press a button in the one server's own row. */
async function clickServerButton(label: string): Promise<void> {
  await focusSettingsWindow();
  await browser.waitUntil(
    async () =>
      await browser.execute(
        (selector, name) => {
          const button = Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`)).find((candidate) => candidate.innerText.trim() === name && !candidate.disabled);
          button?.click();
          return button !== undefined;
        },
        HEADER,
        label,
      ),
    { timeout: 10_000, timeoutMsg: `the server row has no enabled "${label}" button` },
  );
}

async function packageExists(name = PACKAGE): Promise<boolean> {
  return await browser.executeObsidian(async ({ app }, folder) => await app.vault.adapter.exists(`.agentic-plugins/${folder}`), name);
}

async function addServer(name: string, url: string): Promise<void> {
  await setSettingTextByPlaceholder("Server name", name);
  await setSettingTextByPlaceholder("MCP endpoint URL", url);
  await clickMcpAddButton("Add MCP server");
}

const useEcho = [tool("search_tools", { query: "echo" }, { id: "call_find" }), text("I can use echo.")];

export const serverAddress: Scenario = {
  id: "MCP-server-address",
  claims: ["MCP-2"],
  settings: { mcp: { enabled: true } },
  turns: useEcho,
  act: async () => {
    const stub = await startMcpStub();
    try {
      await openMcpSettings();
      await addServer("plain-http", "http://mcp.example.com/mcp");
      await browser.waitUntil(async () => /must use https/i.test(await noticeText()), { timeout: 5_000, timeoutMsg: "no word on why a plain HTTP address is refused" });
      must((await serverRows()).length === 0 && !(await packageExists("plain-http")), "a plain HTTP address was added");
      // HTTPS, and the other two names of this computer over plain HTTP. `.invalid` is no real host.
      for (const [name, url] of [["with-https", "https://mcp.invalid/mcp"], ["localhost", stub.url.replace("127.0.0.1", "localhost")], ["loopback-v6", stub.url.replace("127.0.0.1", "[::1]")]]) {
        await addServer(name, url);
        await browser.waitUntil(async () => (await serverRows()).some((row) => row.includes(name)), { timeout: 10_000, timeoutMsg: `${url} is refused` });
        await clickServerButton("Remove");
        await clickConfirmModalButton("Remove");
        await browser.waitUntil(async () => (await serverRows()).length === 0, { timeout: 10_000, timeoutMsg: `the server ${name} is not removed` });
      }
      await closeAgenticChatSettings();
      // The same rule for a package that somebody put in the vault: its server is not loaded, and Settings says so.
      await installStubPackage("http://mcp.example.com/mcp");
      await openMcpSettings();
      await browser.waitUntil(async () => (await readSettingsBodyText()).includes('server "stub" is invalid'), { timeout: 10_000, timeoutMsg: "Settings does not name the bad server of the package" });
      must((await serverRows()).length === 0, "a package brought in a plain HTTP server");
      await closeAgenticChatSettings();
      await removeStubPackage();
      // A loopback address over plain HTTP is not only accepted: it works.
      must(stub.url.startsWith("http://127.0.0.1:"), `the stub is on ${stub.url}`);
      await addServerInSettings(stub.url);
      await submitComposer("find the echo tool");
      await waitForTranscript("I can use echo.", 30_000);
    } finally {
      await closeAgenticChatSettings();
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: { sees: ["I can use echo."], wire: { requests: 2, custom: (requests) => (mcpToolNames(requests[1]).some((name) => name.endsWith("echo")) ? [] : ["wire: the tool of the loopback server did not reach the model"]) } },
};

const AUTH_VALUE = "typed-mcp-header-value-5521";

export const headerValueIsSecret: Scenario = {
  id: "MCP-header-value-is-secret",
  claims: ["MCP-3"],
  settings: { mcp: { enabled: true } },
  turns: useEcho,
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      await openMcpSettings();
      await openMcpAdvancedFolds();
      await setSettingSelect("Authentication", "header");
      await waitForSetting("Auth header");
      await setSettingText("Auth header", "X-Scenario-Key");
      await setSettingText("Auth value", AUTH_VALUE);
      await closeAgenticChatSettings();
      const state = async () => Object.values((await readAgenticChatSettings<{ plugins: { mcpState: Record<string, { authHeaderName: string; authHeaderValueSecretId: string }> } }>()).plugins.mcpState)[0];
      const secretId = (await state()).authHeaderValueSecretId;
      await browser.waitUntil(async () => (await secretsNow([secretId]))[secretId] === AUTH_VALUE, { timeout: 5_000, timeoutMsg: "the header value is not in Obsidian secret storage" });
      await browser.waitUntil(async () => (await storedText()).includes("X-Scenario-Key"), { timeout: 5_000, timeoutMsg: "the header name is not saved" });
      must(!(await storedText()).includes(AUTH_VALUE), "data.json holds the header value");
      // After a restart the value can only come from secret storage, and the server still gets it.
      await restartPlugin();
      must(!(await storedText()).includes(AUTH_VALUE), "data.json holds the header value after a restart");
      const before = stub.headers.length;
      await submitComposer("find the echo tool");
      await waitForTranscript("I can use echo.", 30_000);
      const sent = stub.headers.slice(before).map((headers) => headers["x-scenario-key"]);
      must(sent.length > 0 && sent.every((value) => value === AUTH_VALUE), `after a restart the server got ${JSON.stringify(sent)}`);
    } finally {
      await closeAgenticChatSettings();
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: { sees: ["I can use echo."], wire: { requests: 2, bodyAbsent: [AUTH_VALUE] }, session: { absent: [AUTH_VALUE] } },
};

export const removeAsks: Scenario = {
  id: "MCP-remove-asks",
  claims: ["MCP-5"],
  settings: { mcp: { enabled: true } },
  turns: [...useEcho, text("No server is left.")],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      await openMcpSettings();
      await browser.waitUntil(async () => (await serverRows()).length === 1, { timeout: 5_000, timeoutMsg: "the added server is not listed" });
      await clickServerButton("Remove");
      await clickConfirmModalButton("Cancel");
      must((await serverRows()).length === 1 && (await packageExists()), "Cancel removed the server");
      await closeAgenticChatSettings();
      // It is not only still listed: it still works.
      await submitComposer("find the echo tool");
      await waitForTranscript("I can use echo.", 30_000);
      await waitForIdle();
      await openMcpSettings();
      await clickServerButton("Remove");
      must((await serverRows()).length === 1 && (await packageExists()), "the server was removed before the answer");
      await clickConfirmModalButton("Remove");
      await browser.waitUntil(async () => (await serverRows()).length === 0 && !(await packageExists()), { timeout: 10_000, timeoutMsg: "Remove kept the server" });
    } finally {
      await closeAgenticChatSettings();
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
    await submitComposer("/new");
    await waitForIdle();
    await submitComposer("and now");
    await waitForTranscript("No server is left.", 30_000);
  },
  expect: {
    sees: ["No server is left."],
    wire: {
      requests: 3,
      custom: (requests) => [
        ...(mcpToolNames(requests[1]).length > 0 ? [] : ["wire: after Cancel the server's tool did not reach the model"]),
        ...(JSON.stringify(requests[2]?.body).includes(PACKAGE) ? ["wire: the removed server is still in the prompt"] : []),
      ],
    },
  },
};

export const signInBanner: Scenario = {
  id: "MCP-sign-in-banner",
  claims: ["MCP-8"],
  settings: { mcp: { enabled: true } },
  turns: [text("Not signed in.")],
  act: async () => {
    // The plugin shows a banner only for a challenge with an https address. The sign-in itself then needs the stub's own.
    const options: McpStubOptions = { oauth: true, challengeUrl: "https://mcp.example.com/.well-known/oauth-protected-resource" };
    const stub = await startMcpStub(options);
    // A sign-in registers the app or asks for a token, and shows a link (a phone shows it in a notice).
    const signInTraces = async (): Promise<string[]> => [
      ...stub.requests.filter((request) => /\/(register|token|authorize)$/.test(request)),
      ...(await browser.execute(() => Array.from(document.querySelectorAll<HTMLAnchorElement>("a.agentic-chat-signin-open")).map((link) => link.href))),
    ];
    try {
      await addServerInSettings(stub.url);
      await setMobilePlatform(true);
      // The plugin asks a new server for its tools by itself; the 401 it gets says that the server needs OAuth.
      await openMcpSettings();
      await browser.waitUntil(async () => (await focusSettingsWindow(), await browser.execute((selector) => document.querySelector(selector) !== null, BANNER)), { timeout: 15_000, timeoutMsg: "no sign-in banner for a server that needs OAuth" });
      await expectUserSees(BANNER);
      const banner = await browser.execute((selector) => document.querySelector<HTMLElement>(selector)?.innerText ?? "", BANNER);
      must(/requires OAuth/.test(banner) && banner.includes("Authenticate & test"), `the banner says ${JSON.stringify(banner)}`);
      // Neither reopening the settings page nor a chat turn may start sign-in on its own (while HTTPS challengeUrl is still active).
      await closeAgenticChatSettings();
      await openMcpSettings();
      await expectUserSees(BANNER);
      await closeAgenticChatSettings();
      await focusMainWindow();
      await submitComposer("hello");
      await waitForTranscript("Not signed in.", 30_000);
      await waitForIdle();
      const early = await signInTraces();
      must(early.length === 0, `a sign-in started on its own: ${early.join(", ")}`);
      // Now switch to the stub's own address so the explicit Authenticate & test button can complete sign-in.
      options.challengeUrl = undefined;
      await openMcpSettings();
      await clickServerButton("Authenticate & test");
      const link = await readSignInLink();
      must(link.pathname === "/authorize" && stub.requests.includes("POST /register"), `the click opened ${link.href}`);
    } finally {
      await setMobilePlatform(false);
      await closeAgenticChatSettings();
      await focusMainWindow();
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: { wire: { requests: 1 } },
};
