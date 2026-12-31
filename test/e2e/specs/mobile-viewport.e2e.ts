import { mkdirSync } from "node:fs";
import { $, $$, browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { expectWithinWindow, waitForStableBox } from "../support/layout";
import { expectUserSees } from "../support/visible";
import { text, tool } from "../../support/fake-gateway";
import { closeGateway, useGateway } from "../support/wire";
import { openAgenticChatSettings, openMcpAdvancedFolds, closeAgenticChatSettings, selectSettingsTab, waitForSetting, waitForSettingButton } from "../support/settings-ui";
import { openChat, sendPrompt, noteExists } from "../support/chat";

const VIEW_TYPE_AGENT_CHAT = "agentic-chat-chat-view";
const MOBILE_WIDTH = Number(process.env.AGENTIC_CHAT_E2E_VIEWPORT_WIDTH || 390);
const MOBILE_HEIGHT = Number(process.env.AGENTIC_CHAT_E2E_VIEWPORT_HEIGHT || 844);
/** The parts of the chat a phone user must reach. */
const COMPOSER_PARTS = ['[data-ac="view"]', '[data-ac="composer-input"]', '[data-ac="send"]'];
const MOBILE_WRITE_PATH = "Mobile/E2E-Mobile-Approval.md";
const MOBILE_WRITE_BODY = "mobile approval write ok";
const MOBILE_BIG_WRITE_PATH = "Mobile/E2E-Mobile-Big.md";

async function setMobileViewport(): Promise<void> {
  const cdpBrowser = browser as typeof browser & {
    cdp?: (domain: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  if (cdpBrowser.cdp) {
    await cdpBrowser.cdp("Emulation", "setDeviceMetricsOverride", {
      width: MOBILE_WIDTH,
      height: MOBILE_HEIGHT,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await cdpBrowser.cdp("Emulation", "setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  }
  await browser.waitUntil(
    async () => {
      const width = await browser.execute(() => window.innerWidth);
      return width <= MOBILE_WIDTH + 80;
    },
    {
      timeout: 5_000,
      timeoutMsg: `Browser did not enter a phone-sized viewport (wanted ${MOBILE_WIDTH}px, got ${await browser.execute(() => window.innerWidth)}px)`,
    },
  );
}

async function runSlashCommand(command: string): Promise<void> {
  await sendPrompt(command);
}

async function closeOpenModals(): Promise<void> {
  await browser.execute(() => {
    for (const close of Array.from(document.querySelectorAll<HTMLElement>(".modal-close-button"))) close.click();
    for (const backdrop of Array.from(document.querySelectorAll<HTMLElement>(".modal-bg"))) backdrop.click();
  });
}

async function seedMobileState(): Promise<void> {
  await browser.executeObsidian(async ({ app, obsidian }, writePath) => {
    const plugin = (app as unknown as {
      plugins?: {
        plugins?: Record<
          string,
          {
            settings?: Record<string, unknown>;
            saveSettings?: () => Promise<void>;
            pluginService?: {
              invalidate?: () => void;
              reload?: () => Promise<unknown>;
              generateMcpServerPackage?: (input: { serverName: string; url: string }) => Promise<unknown>;
            };
          }
        >;
      };
      secretStorage?: { setSecret?: (id: string, value: string) => void };
    }).plugins?.plugins?.["agentic-chat"];
    if (!plugin?.settings) throw new Error("agentic-chat plugin not found");

    const settings = plugin.settings as {
      provider: string;
      openrouterApiKey: string;
      openrouterModel: string;
      mode: string;
      approval: { perTool: Record<string, string> };
      web: { enabled: boolean };
      mcp: { enabled: boolean; proxyUrl: string; noProxy: string };
      plugins: { mcpState: Record<string, unknown> };
      network: { proxyUrl: string; noProxy: string };
    };
    settings.provider = "openrouter";
    settings.openrouterApiKey = "e2e-mobile-scripted-key";
    settings.openrouterModel = "openai/gpt-4o-mini";
    settings.approval = { perTool: {} };
    settings.web.enabled = false;
    settings.mcp = {
      enabled: true,
      proxyUrl: "",
      noProxy: "localhost,127.0.0.1,::1",
    };
    // MCP endpoints live in plugin packages now. Generate one through the real
    // path so the settings header has a server card to measure.
    if (!plugin.pluginService?.generateMcpServerPackage) throw new Error("pluginService is unavailable");
    await plugin.pluginService.generateMcpServerPackage({
      serverName: "demo",
      url: "https://mcp.example.com/mcp",
    });
    // Keep the scripted turns offline: the card still renders while disabled.
    for (const state of Object.values(settings.plugins.mcpState)) {
      (state as { enabled?: boolean }).enabled = false;
    }
    settings.network = { proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" };
    app.secretStorage?.setSecret?.("agentic-chat-openrouter-api-key", "e2e-mobile-scripted-key");
    await plugin.saveSettings?.();

    const existingMobileFolder = app.vault.getAbstractFileByPath("Mobile");
    if (!existingMobileFolder) await app.vault.createFolder("Mobile");
    const existingWrite = app.vault.getAbstractFileByPath(writePath);
    if (existingWrite instanceof obsidian.TFile) await app.vault.trash(existingWrite, true);

    const adapter = app.vault.adapter as unknown as {
      list: (path: string) => Promise<{ files: string[]; folders: string[] }>;
      mkdir: (path: string) => Promise<void>;
      exists: (path: string) => Promise<boolean>;
      remove: (path: string) => Promise<void>;
      write: (path: string, data: string) => Promise<void>;
    };
    const sessionsDir = `${app.vault.configDir}/plugins/agentic-chat/sessions`;
    try {
      const listing = await adapter.list(sessionsDir);
      await Promise.all(listing.files.filter((file) => file.endsWith(".jsonl")).map((file) => adapter.remove(file)));
    } catch {
      await adapter.mkdir(sessionsDir);
    }

    const cwd = `obsidian-vault:${app.vault.getName()}`;
    const session = (id: string, name: string, prompt: string, answer: string, timestamp: string) =>
      `${[
        { type: "session", version: 1, id, timestamp, cwd },
        { type: "message", id: `${id}-user`, parentId: null, timestamp, message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: 1 } },
        { type: "message", id: `${id}-assistant`, parentId: `${id}-user`, timestamp, message: { role: "assistant", content: [{ type: "text", text: answer }], provider: "openrouter", model: "openai/gpt-4o-mini", timestamp: 1 } },
        { type: "session_info", id: `${id}-info`, parentId: `${id}-assistant`, timestamp, name },
      ].map((entry) => JSON.stringify(entry)).join("\n")}\n`;

    await adapter.write(
      `${sessionsDir}/2026-06-25T00-00-00-000Z_mobile-alpha.jsonl`,
      session("mobile-alpha", "Mobile Alpha", "alpha prompt", "alpha answer", "2026-06-25T00:00:00.000Z"),
    );
    await adapter.write(
      `${sessionsDir}/2026-06-25T00-01-00-000Z_mobile-beta.jsonl`,
      session("mobile-beta", "Mobile Beta", "beta prompt", "beta answer", "2026-06-25T00:01:00.000Z"),
    );

    // Seed one agent plugin package so the Advanced tab renders a real
    // installed-plugin row and the narrow-viewport row layout is exercised.
    const pluginRoot = ".agentic-plugins/mobile-demo";
    const ensureDirs = async (rel: string[]) => {
      let current = "";
      for (const segment of rel) {
        current = current ? `${current}/${segment}` : segment;
        if (!(await adapter.exists(current))) await adapter.mkdir(current);
      }
    };
    await ensureDirs(pluginRoot.split("/"));
    const pluginFiles = [
      ["plugin.json", JSON.stringify({
        $schema: "https://agent-plugins.dev/schema/v1.0.0/plugin.schema.json",
        name: "mobile-demo",
        version: "1.0.0",
        description: "Mobile viewport row-layout sample",
      }, null, 2) + "\n"],
      ["skills/hello/SKILL.md", "---\nname: hello\ndescription: Sample skill for the mobile demo package.\n---\n# Hello\n\nA tiny sample skill.\n"],
    ];
    const skillParent = `${pluginRoot}/skills/hello`;
    await ensureDirs(skillParent.split("/"));
    for (const [rel, content] of pluginFiles) {
      await adapter.write(`${pluginRoot}/${rel}`, content);
    }
  }, MOBILE_WRITE_PATH);
}

/** The settings sections on the open tab, top to bottom. */
async function settingsSectionsInOrder(): Promise<string[]> {
  return await browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-settings-section"))
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map((section) => section.dataset.settingsSection ?? ""),
  );
}

async function assertFits(rootSelector: string, label: string): Promise<void> {
  const result = await browser.execute((selector) => {
    const root = document.querySelector<HTMLElement>(selector);
    if (!root) return { missing: selector, offenders: [] as string[], root: null };
    const rootRect = root.getBoundingClientRect();
    const offenders: string[] = [];
    const elements = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      if (rect.width === 0 || rect.height === 0 || style.display === "none" || style.visibility === "hidden") continue;
      if (rect.left < rootRect.left - 2 || rect.right > rootRect.right + 2) {
        offenders.push(`${element.className || element.tagName} ${Math.round(rect.width)}w scroll=${element.scrollWidth}/${element.clientWidth}`);
      }
    }
    return {
      missing: "",
      offenders: offenders.slice(0, 8),
      root: {
        width: Math.round(rootRect.width),
        scrollWidth: root.scrollWidth,
        clientWidth: root.clientWidth,
      },
    };
  }, rootSelector);

  if (result.missing) throw new Error(`${label} root ${result.missing} was not found`);
  if (result.root && result.root.scrollWidth > result.root.clientWidth + 2) {
    throw new Error(`${label} root overflows horizontally: ${JSON.stringify(result.root)}`);
  }
  if (result.offenders.length > 0) throw new Error(`${label} has horizontal overflow: ${result.offenders.join("; ")}`);
}

type HeadingRowMetrics = {
  missing: boolean;
  isPhone: boolean;
  hasClass: boolean;
  headerWidth: number;
  headerRight: number;
  infoWidth: number;
  nameWidth: number;
  nameHeight: number;
  controlWidth: number;
  controlRight: number;
  controlCenters: number[];
  buttonWidths: number[];
  bodyOverflow: boolean;
};

/** Measure the rendered geometry of a named settings heading row. */
async function measureHeadingRow(name: string): Promise<HeadingRowMetrics> {
  return await browser.execute((rowName) => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-settings-tabbody .setting-item:not(.agentic-chat-settings-block)"));
    const header = rows.find(
      (row) => row.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === rowName,
    );
    const body = document.querySelector<HTMLElement>(".agentic-chat-settings-tabbody");
    if (!header) {
      return {
        missing: true,
        isPhone: document.body.classList.contains("is-phone"),
        hasClass: false,
        headerWidth: 0,
        headerRight: 0,
        infoWidth: 0,
        nameWidth: 0,
        nameHeight: 0,
        controlWidth: 0,
        controlRight: 0,
        controlCenters: [],
        buttonWidths: [],
        bodyOverflow: false,
      };
    }

    const box = (element: Element | null): DOMRect | null => element?.getBoundingClientRect() ?? null;
    const info = box(header.querySelector(".setting-item-info"));
    const nameEl = box(header.querySelector(".setting-item-name"));
    const control = header.querySelector<HTMLElement>(".setting-item-control");
    const controlBox = box(control);
    const headerBox = box(header);
    return {
      missing: false,
      isPhone: document.body.classList.contains("is-phone"),
      hasClass: header.classList.contains("agentic-chat-setting-heading-wrap"),
      headerWidth: Math.round(headerBox?.width ?? 0),
      headerRight: Math.round(headerBox?.right ?? 0),
      infoWidth: Math.round(info?.width ?? 0),
      nameWidth: Math.round(nameEl?.width ?? 0),
      nameHeight: Math.round(nameEl?.height ?? 0),
      controlWidth: Math.round(controlBox?.width ?? 0),
      controlRight: Math.round(controlBox?.right ?? 0),
      controlCenters: Array.from(control?.children ?? []).map((child) => {
        const rect = child.getBoundingClientRect();
        return Math.round(rect.top + rect.height / 2);
      }),
      buttonWidths: Array.from(control?.querySelectorAll<HTMLButtonElement>("button") ?? []).map((button) =>
        Math.round(button.getBoundingClientRect().width),
      ),
      bodyOverflow: body ? body.scrollWidth > body.clientWidth + 2 : false,
    };
  }, name);
}

/** Assert a heading row keeps its text readable and its controls aligned and contained. */
function assertHeadingRowReadable(metrics: HeadingRowMetrics, label: string, expectButtons = true): void {
  if (metrics.missing) throw new Error(`${label} did not render`);
  expect(metrics.isPhone).toBe(true);
  expect(metrics.hasClass).toBe(true);
  expect(metrics.headerWidth).toBeGreaterThan(250);
  // Before the wrap fix the info column collapsed to a few pixels and the name
  // wrapped one character per line.
  expect(metrics.infoWidth).toBeGreaterThanOrEqual(Math.round(metrics.headerWidth * 0.5));
  expect(metrics.nameWidth).toBeGreaterThanOrEqual(Math.round(metrics.headerWidth * 0.35));
  expect(metrics.nameHeight).toBeLessThan(48);
  expect(metrics.controlRight).toBeLessThanOrEqual(metrics.headerRight + 1);
  expect(metrics.bodyOverflow).toBe(false);
  // The phone override must keep buttons at their natural width instead of
  // stretching each one to the full control width.
  if (expectButtons) expect(metrics.buttonWidths.length).toBeGreaterThanOrEqual(1);
  else expect(metrics.buttonWidths).toEqual([]);
  for (const width of metrics.buttonWidths) {
    expect(width).toBeLessThanOrEqual(Math.round(metrics.headerWidth * 0.6));
  }
  // Toggle and buttons share one row when they fit.
  if (metrics.controlCenters.length > 1) {
    expect(Math.max(...metrics.controlCenters) - Math.min(...metrics.controlCenters)).toBeLessThanOrEqual(2);
  }
}

describe("agentic-chat mobile viewport", function () {
  before(async function () {
    await setMobileViewport();
    await seedMobileState();
    await useGateway(
      [
        tool("write", { path: MOBILE_WRITE_PATH, content: MOBILE_WRITE_BODY }, { id: "mobile-write" }),
        text("Wrote the mobile approval note."),
        tool(
          "write",
          {
            path: MOBILE_BIG_WRITE_PATH,
            content: Array.from({ length: 200 }, (_, index) => `line ${index + 1} of a long note body`).join("\n"),
          },
          { id: "mobile-big-write" },
        ),
        text("Wrote the long note."),
        text(`MobileWrap ${Array.from({ length: 30 }, (_, index) => `long-mobile-response-token-${index + 1}`).join("-")}`),
        text("Sent from the phone button."),
      ],
    );
  });

  after(async function () {
    await closeGateway();
    await closeOpenModals();
  });

  it("keeps the chat composer and toolbar usable at phone width", async function () {
    await expect($('[data-ac="composer-input"]')).toBeDisplayed();
    await expect($('[data-ac="send"]')).toBeDisplayed();
    await expect($('[data-ac="mode-toggle"]')).toBeDisplayed();
    await assertFits('[data-ac="view"]', "chat view");
    await assertFits('[data-ac="composer-card"]', "composer field");
    await expectWithinWindow(COMPOSER_PARTS);
  });

  it("keeps the mode readable when the label is hidden: the icon changes", async function () {
    const iconClass = async () =>
      await browser.execute(
        () => document.querySelector(".agentic-chat-mode-icon svg")?.getAttribute("class") ?? "",
      );
    const answerDialog = async (accept = true) => {
      const modal = $(".modal-container .modal");
      await modal.waitForExist({ timeout: 5_000 });
      await expectUserSees(".modal-container .modal");
      await browser.execute((confirm) => {
        const card = document.querySelector<HTMLElement>(".modal-container .modal");
        const label = confirm ? "Switch to YOLO" : "Cancel";
        Array.from(card?.querySelectorAll<HTMLButtonElement>("button") ?? [])
          .find((button) => button.textContent === label)
          ?.click();
      }, accept);
    };
    expect(await iconClass()).toContain("lucide-shield-check");
    expect(
      await browser.execute(
        () => getComputedStyle(document.querySelector(".agentic-chat-mode-label") as Element).display,
      ),
    ).toBe("none");

    await $('[data-ac="mode-toggle"]').click();
    try {
      await answerDialog(false);
      await browser.waitUntil(async () => (await iconClass()).includes("lucide-shield-check"), {
        timeout: 5_000,
        timeoutMsg: "Cancel on the YOLO confirmation still switched mode",
      });
      await $('[data-ac="mode-toggle"]').click();
      await answerDialog(true);
      await browser.waitUntil(async () => (await iconClass()).includes("lucide-zap"), {
        timeout: 5_000,
        timeoutMsg: "the mode icon did not switch to zap in YOLO",
      });
      if (process.env.AGENTIC_CHAT_SCREENSHOT_DIR) {
        await browser.saveScreenshot(`${process.env.AGENTIC_CHAT_SCREENSHOT_DIR}/mobile-mode-yolo.png`);
      }
      // "Don't ask again" skips the dialog on the next switch to YOLO.
      await $('[data-ac="mode-toggle"]').click();
      await browser.waitUntil(async () => (await iconClass()).includes("lucide-shield-check"), {
        timeout: 5_000,
        timeoutMsg: "the mode icon did not return to shield-check in Safe",
      });
      await $('[data-ac="mode-toggle"]').click();
      await $(".modal-container .modal").waitForExist({ timeout: 5_000 });
      await browser.execute(() => {
        const card = document.querySelector<HTMLElement>(".modal-container .modal");
        if (!card?.textContent?.includes("Don't ask again")) throw new Error("no Don't ask again checkbox");
        card.querySelector<HTMLElement>(".checkbox-container")?.click();
        Array.from(card.querySelectorAll<HTMLButtonElement>("button"))
          .find((button) => button.textContent === "Switch to YOLO")
          ?.click();
      });
      await browser.waitUntil(async () => (await iconClass()).includes("lucide-zap"), {
        timeout: 5_000,
        timeoutMsg: "the mode icon did not switch to zap in YOLO",
      });
      await $('[data-ac="mode-toggle"]').click();
      await browser.waitUntil(async () => (await iconClass()).includes("lucide-shield-check"), {
        timeout: 5_000,
        timeoutMsg: "the mode icon did not return to shield-check in Safe",
      });
      await $('[data-ac="mode-toggle"]').click();
      await browser.waitUntil(async () => (await iconClass()).includes("lucide-zap"), {
        timeout: 5_000,
        timeoutMsg: "Don't ask again did not skip the confirmation",
      });
      expect(await $(".modal-container .modal").isExisting()).toBe(false);
    } finally {
      // Leave Safe and restore the confirmation for later tests.
      if ((await iconClass()).includes("lucide-zap")) {
        await $('[data-ac="mode-toggle"]').click();
        await browser.waitUntil(async () => (await iconClass()).includes("lucide-shield-check"), {
          timeout: 5_000,
          timeoutMsg: "the mode icon did not return to shield-check in Safe",
        });
      }
      await browser.executeObsidian(async ({ app }) => {
        const plugin = (app as unknown as {
          plugins: { plugins: Record<string, { settings: { approval: Record<string, unknown> }; saveSettings?: () => Promise<void> }> };
        }).plugins.plugins["agentic-chat"];
        if (plugin) {
          plugin.settings.approval.confirmYolo = true;
          await plugin.saveSettings?.();
        }
      });
    }
  });

  it("lifts the composer above the keyboard in the sidebar drawer (U7 #1)", async function () {
    // On a phone the app container shrinks above the keyboard but the drawer does not.
    // Emulate that: shrink .app-container by 300px and check the composer ends above its
    // bottom (the keyboard top), without a big gap.
    const gap = await browser.execute(async () => {
      const app = document.querySelector<HTMLElement>(".app-container");
      const before = app?.style.height ?? "";
      if (app) app.style.height = `${app.getBoundingClientRect().height - 300}px`;
      await new Promise((resolve) => setTimeout(resolve, 600));
      const card = document.querySelector<HTMLElement>('[data-ac="composer-card"]')?.getBoundingClientRect();
      const appBottom = app?.getBoundingClientRect().bottom ?? -1;
      const inDrawer = Boolean(document.querySelector('.workspace-drawer [data-ac="view"]'));
      const room = card ? appBottom - card.bottom : -999;
      if (app) app.style.height = before;
      return { room, inDrawer };
    });
    expect(gap.inDrawer).toBe(true);
    expect(gap.room).toBeGreaterThanOrEqual(0);
    expect(gap.room).toBeLessThanOrEqual(40);
  });

  it("adds no keyboard room in Obsidian 1.16's own sidebar page", async function () {
    // There Obsidian pads the view above the keyboard itself. CI has no such page,
    // so the classes and a measured overlap stand in for it.
    const room = await browser.execute(() => {
      const view = document.querySelector<HTMLElement>('.workspace-drawer [data-ac="view"]');
      const composer = view?.querySelector<HTMLElement>('[data-ac="composer-card"]')?.parentElement;
      if (!view || !composer) return null;
      const classes = ["is-sidebar-web-view", "has-native-chrome"].filter((name) => !document.body.classList.contains(name));
      const before = view.style.getPropertyValue("--ac-keyboard-overlap");
      view.style.setProperty("--ac-keyboard-overlap", "300px");
      const old = Number.parseFloat(getComputedStyle(composer).paddingBottom);
      document.body.classList.add(...classes);
      const native = Number.parseFloat(getComputedStyle(composer).paddingBottom);
      document.body.classList.remove(...classes);
      view.style.setProperty("--ac-keyboard-overlap", before);
      return { old, native };
    });
    expect(room?.old).toBeGreaterThanOrEqual(300);
    expect(room?.native).toBeLessThanOrEqual(24);
  });

  it("keeps the settings tab UI usable at phone width", async function () {
    await openAgenticChatSettings();
    await selectSettingsTab("Models");
    await waitForSetting("Default profile");
    // #673: the profile rows keep every control inside a phone screen. The page
    // slides in on a phone, so measure it only once it has stopped moving.
    let lastLeft = Number.NaN;
    await browser.waitUntil(async () => {
      const left = await browser.execute(() => document.querySelector(".agentic-chat-settings-tabbody .setting-item")?.getBoundingClientRect().left ?? -1);
      const still = left === lastLeft;
      lastLeft = left;
      return still;
    }, { timeout: 5_000, interval: 150, timeoutMsg: "the Models settings page did not stop moving" });
    const outside = await browser.execute(() => {
      const names = ["Default profile", "Profile", "Name", "Copy or delete"];
      const rows = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-settings-tabbody .setting-item"));
      return names.flatMap((name) => {
        const controls = rows.find((row) => row.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === name)?.querySelectorAll<HTMLElement>("button, select, input");
        if (!controls?.length) return [`${name}: no controls`];
        return Array.from(controls).flatMap((control) => {
          const rect = control.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth ? [] : [`${name}: ${control.tagName} ${Math.round(rect.left)}-${Math.round(rect.right)}`];
        });
      });
    });
    expect(outside).toEqual([]);
    await selectSettingsTab("Advanced");
    await waitForSetting("Enable MCP");
    await waitForSetting("demo");
    assertHeadingRowReadable(await measureHeadingRow("demo"), "MCP server header");
    // U7 #8 and #6: each server is a card; its Advanced fold starts closed.
    const card = await browser.execute(() => {
      const el = document.querySelector<HTMLElement>(".agentic-chat-mcp-card");
      const fold = el?.querySelector<HTMLDetailsElement>("details.agentic-chat-mcp-advanced");
      const rect = el?.getBoundingClientRect();
      const border = el ? getComputedStyle(el).borderTopWidth : "0px";
      const body = document.querySelector<HTMLElement>(".agentic-chat-settings-tabbody");
      return {
        exists: Boolean(el),
        foldClosed: fold ? !fold.open : false,
        width: rect ? Math.round(rect.width) : 0,
        right: rect ? Math.round(rect.right) : 0,
        bodyRight: body ? Math.round(body.getBoundingClientRect().right) : 0,
        border: Number.parseFloat(border),
      };
    });
    expect(card.exists).toBe(true);
    expect(card.foldClosed).toBe(true);
    expect(card.border).toBeGreaterThan(0);
    expect(card.right).toBeLessThanOrEqual(card.bodyRight + 1);
    await openMcpAdvancedFolds();
    await waitForSetting("Tool approvals");
    // The seeded server is disabled, so it offers no Refresh tools (A11-M11).
    assertHeadingRowReadable(await measureHeadingRow("Tool approvals"), "Tool approvals heading", false);
    // Enable the card again and measure the Refresh tools button at phone width.
    await browser.execute(() => {
      document.querySelector<HTMLElement>(".agentic-chat-mcp-server-header .checkbox-container")?.click();
    });
    await waitForSettingButton("Tool approvals", "Refresh tools");
    await openMcpAdvancedFolds();
    assertHeadingRowReadable(await measureHeadingRow("Tool approvals"), "Tool approvals heading (enabled)", true);
    await browser.execute(() => {
      document.querySelector<HTMLElement>(".agentic-chat-mcp-server-header .checkbox-container")?.click();
    });
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const row = Array.from(document.querySelectorAll<HTMLElement>(".setting-item")).find(
            (item) => item.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() === "Tool approvals",
          );
          return row ? !Array.from(row.querySelectorAll("button")).some((button) => button.innerText.trim() === "Refresh tools") : false;
        }),
      { timeout: 5_000, timeoutMsg: "disabling the MCP server did not remove Refresh tools" },
    );
    await assertFits(".agentic-chat-settings-tabbody", "MCP settings body");
    await selectSettingsTab("Agent");
    await waitForSetting("Per-tool overrides");
    await assertFits(".agentic-chat-settings-tabbody", "Agent settings body");
    // The order a phone user scrolls through: what the agent may touch first, then what it may spend.
    expect(await settingsSectionsInOrder()).toEqual(["ignored-files", "approval", "notifications", "agent", "experimental"]);
    for (const heading of ["Ignored files", "Approval gates", "Spend limits", "Agent", "Experimental"]) {
      await waitForSetting(heading);
    }
    await selectSettingsTab("Advanced");
    expect(await settingsSectionsInOrder()).toEqual(["web", "plugins", "mcp", "observability"]);
    await waitForSetting("Plugins folder");
    // The seeded agent plugin must render an installed-plugin row so the
    // narrow-viewport row layout (title + controls) is actually exercised.
    await browser.waitUntil(
      async () =>
        await browser.execute(() =>
          document.querySelector(".agentic-chat-settings-tabbody")?.textContent?.includes("mobile-demo") ?? false,
        ),
      { timeout: 10_000, timeoutMsg: "seeded agent plugin row did not render in Advanced at phone width" },
    );
    // U7 #9: the path wrapped one letter per line because the controls took the row.
    const meta = await browser.execute(() => {
      // The path span is the first child of the meta line; extra lines (reports) follow it.
      const el = document.querySelector<HTMLElement>(".agentic-chat-plugin-meta > span");
      const rect = el?.getBoundingClientRect();
      const style = el ? getComputedStyle(el) : null;
      const line = Number.parseFloat(style?.lineHeight ?? "") || Number.parseFloat(style?.fontSize ?? "") * 1.4 || 16;
      return { width: rect ? Math.round(rect.width) : 0, lines: rect ? Math.round(rect.height / line) : 99 };
    });
    expect(meta.width).toBeGreaterThan(200);
    expect(meta.lines).toBeLessThanOrEqual(4);
    await assertFits(".setting-page-content", "settings tabs");
    await assertFits(".agentic-chat-settings-tabbody", "settings body");
    await closeAgenticChatSettings();
    await openChat();
  });

  it("keeps the approval card visible and touchable at phone width", async function () {
    await sendPrompt("mobile approval write");
    const card = await $('[data-ac="approval"]:not(.is-resolved)');
    await card.waitForExist({ timeout: 10_000 });
    await expect(card.$('[data-ac="approval-allow"]')).toBeDisplayed();
    await expect(card.$('[data-ac="approval-deny"]')).toBeDisplayed();
    await assertFits('[data-ac="approval"]:not(.is-resolved)', "approval card");
    // A phone has no Esc key: the deny reason box has its own Cancel button.
    await card.$('[data-ac="approval-deny"]').click();
    await expectUserSees('[data-ac="approval-deny-cancel"]');
    await $('[data-ac="approval-deny-cancel"]').click();
    await expect(card.$('[data-ac="approval-allow"]')).toBeDisplayed();
    await expect(card.$('[data-ac="approval-deny"]')).toBeDisplayed();
    await card.$('[data-ac="approval-allow"]').click();
    await card.waitForExist({ reverse: true, timeout: 5_000 });
    // Settling on a phone must not focus the composer and open the keyboard (A02-M24).
    const focusedComposer = await browser.execute(
      () => document.activeElement === document.querySelector('[data-ac="composer-input"]'),
    );
    expect(focusedComposer).toBe(false);
    await browser.waitUntil(async () => await noteExists(MOBILE_WRITE_PATH), {
      timeout: 10_000,
      timeoutMsg: "mobile approval write did not create the note",
    });
    // Touch has no hover: a long-press on the step's truncated path shows the full path.
    await browser.execute(async () => {
      const activities = Array.from(document.querySelectorAll<HTMLElement>('[data-ac="activity"]')).filter(
        (el) => !el.classList.contains("is-hidden"),
      );
      const activity = activities.at(-1);
      if (activity && !activity.classList.contains("is-open")) {
        activity.querySelector<HTMLElement>(".agentic-chat-activity-head")?.click();
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      const arg = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-step-arg")).find((el) =>
        (el.getAttribute("title") ?? "").includes("E2E-Mobile-Approval"),
      );
      if (!arg) throw new Error("approval step path not found");
      arg.scrollIntoView({ block: "center" });
      const box = arg.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      arg.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: x, clientY: y }));
      await new Promise((resolve) => setTimeout(resolve, 600));
      arg.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", clientX: x, clientY: y }));
    });
    await expectUserSees('[data-ac="path-reveal"]');
    const revealed = await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="path-reveal"]')?.textContent ?? "");
    expect(revealed).toBe("Mobile/E2E-Mobile-Approval");
    // A tap reveals the path too, and must not also open the linked note.
    const activeBefore = await browser.executeObsidian(({ app }) => app.workspace.getActiveFile()?.path ?? null);
    await browser.execute(() => {
      const reveal = document.querySelector<HTMLElement>('[data-ac="path-reveal"]');
      if (reveal) reveal.style.display = "none";
      const arg = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-step-arg")).find((el) =>
        (el.getAttribute("title") ?? "").includes("E2E-Mobile-Approval"),
      );
      // A real tap starts with a fresh pointerdown, which clears the long-press click swallow.
      arg?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      arg?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await expectUserSees('[data-ac="path-reveal"]');
    const activeAfter = await browser.executeObsidian(({ app }) => app.workspace.getActiveFile()?.path ?? null);
    expect(activeAfter).toBe(activeBefore);
  });

  it("keeps Allow and Deny on screen for a tall approval card (U7 #3)", async function () {
    await sendPrompt("mobile big approval write");
    const card = await $('[data-ac="approval"]:not(.is-resolved)');
    await card.waitForExist({ timeout: 10_000 });
    await expectWithinWindow(['[data-ac="approval-allow"]', '[data-ac="approval-deny"]']);
    // expectWithinWindow checks only the horizontal axis; check the vertical one too.
    const vertical = await browser.execute(() =>
      ['[data-ac="approval-allow"]', '[data-ac="approval-deny"]'].map((selector) => {
        const rect = document.querySelector<HTMLElement>(`[data-ac="approval"]:not(.is-resolved) ${selector}`)?.getBoundingClientRect();
        return rect ? { top: rect.top, bottom: rect.bottom, inner: window.innerHeight } : null;
      }),
    );
    for (const rect of vertical) {
      expect(rect).not.toBeNull();
      expect(rect!.top).toBeGreaterThanOrEqual(0);
      expect(rect!.bottom).toBeLessThanOrEqual(rect!.inner);
    }
    const height = await browser.execute(
      () => document.querySelector<HTMLElement>('[data-ac="approval"]:not(.is-resolved)')?.getBoundingClientRect().height ?? 0,
    );
    expect(height).toBeLessThanOrEqual(530);
    await card.$('[data-ac="approval-allow"]').click();
    await card.waitForExist({ reverse: true, timeout: 5_000 });
  });

  it("keeps the session history modal usable at phone width", async function () {
    await runSlashCommand("/sessions");
    await $(".agentic-chat-session-list").waitForExist();
    await expect($(".agentic-chat-session-row")).toBeDisplayed();
    await assertFits(".modal-container .modal", "session modal");
    await assertFits(".agentic-chat-session-list", "session list");

    // Delete asks first; Cancel keeps the conversation.
    const before = await $$(".agentic-chat-session-row").length;
    // A phone modal slides in; a click during the slide lands on the backdrop and closes it.
    await $(".modal-container .modal").waitForStable({ timeout: 5_000 });
    await $(".agentic-chat-session-row .agentic-chat-session-delete").click();
    const confirm = $("//div[contains(@class,'modal-container')]//button[normalize-space()='Delete']");
    await confirm.waitForDisplayed({ timeout: 5_000, timeoutMsg: "delete did not ask to confirm" });
    await expect(confirm).toBeDisplayedInViewport();
    mkdirSync("logs/pr-pv-shots", { recursive: true });
    await browser.saveScreenshot("logs/pr-pv-shots/delete-confirm-phone.png");
    const cancel = $("//div[contains(@class,'modal-container')]//button[normalize-space()='Cancel']");
    await cancel.waitForStable({ timeout: 5_000 });
    await cancel.click();
    await confirm.waitForExist({ reverse: true, timeout: 5_000 });
    expect(await $$(".agentic-chat-session-row").length).toBe(before);
    await closeOpenModals();
  });

  it("does not save a history rename that Escape cancels, and keeps the window open, at phone width", async function () {
    await runSlashCommand("/sessions");
    await $(".agentic-chat-session-row").waitForExist({ timeout: 10_000 });
    await $(".modal-container .modal").waitForStable({ timeout: 5_000 });
    const title = await $(".agentic-chat-session-row:has(.agentic-chat-session-rename) .agentic-chat-session-title");
    const before = await title.getText();
    await $(".agentic-chat-session-rename").click();
    await $(".agentic-chat-session-rename-input").waitForExist();
    await browser.keys("Typed by mistake");
    await browser.keys("Escape");
    await $(".agentic-chat-session-rename-input").waitForExist({ reverse: true, timeout: 5_000 });
    // The old window slid out after the key: wait for the slide before the check.
    await $(".modal-container .modal").waitForStable({ timeout: 5_000 });
    await expect(title).toBeDisplayed();
    expect(await title.getText()).toBe(before);
    await closeOpenModals();
  });

  it("gives the history rename and delete buttons a 44 px touch size on a phone (A03-M32)", async function () {
    await openChat();
    try {
      await browser.waitUntil(async () => await browser.execute(() => document.body.classList.contains("is-mobile")), { timeout: 5_000, timeoutMsg: "Obsidian did not switch to its phone layout" });
      await runSlashCommand("/sessions");
      await $(".agentic-chat-session-row").waitForExist({ timeout: 10_000 });
      await $(".modal-container .modal").waitForStable({ timeout: 5_000 });
      const sizes = await browser.execute(() =>
        Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-session-rename, .agentic-chat-session-delete")).map((el) => {
          const box = el.getBoundingClientRect();
          return { cls: el.className, width: Math.round(box.width), height: Math.round(box.height) };
        }),
      );
      expect(sizes.length).toBeGreaterThan(0);
      for (const size of sizes) {
        expect(size.width).toBeGreaterThanOrEqual(44);
        expect(size.height).toBeGreaterThanOrEqual(44);
      }
    } finally {
      await closeOpenModals();
    }
  });

  it("wraps a long report line inside the report modal at phone width (A08-M35)", async function () {
    // The real modal shows the stored report in this element; a long unbroken line must not run off the screen.
    const fit = await browser.execute((width) => {
      const modal = document.createElement("div");
      modal.className = "modal agentic-chat-report-modal";
      const body = document.createElement("pre");
      body.className = "agentic-chat-report-modal-body";
      body.textContent = "x".repeat(600);
      modal.appendChild(body);
      document.body.appendChild(modal);
      const result = { scrollWidth: body.scrollWidth, clientWidth: body.clientWidth, right: body.getBoundingClientRect().right, window: Math.max(width, window.innerWidth) };
      modal.remove();
      return result;
    }, MOBILE_WIDTH);
    expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
    expect(fit.right).toBeLessThanOrEqual(fit.window);
  });

  it("wraps a long unbroken line inside the subagent report block at phone width (#783)", async function () {
    await openChat();
    await browser.execute(() => {
      const messages = document.querySelector<HTMLElement>('[data-ac="messages"]');
      if (!messages) throw new Error("messages pane not found");
      const block = document.createElement("details");
      block.className = "agentic-chat-subagent-event is-done";
      block.setAttribute("data-ac", "subagent-event");
      block.open = true;
      const summary = document.createElement("summary");
      summary.textContent = "Subagent explorer (sa-783) reported back";
      const body = document.createElement("div");
      body.className = "agentic-chat-subagent-event-body";
      body.textContent = "x".repeat(600);
      block.append(summary, body);
      messages.appendChild(block);
    });
    try {
      await expectUserSees('[data-ac="subagent-event"] .agentic-chat-subagent-event-body');
      const fit = await browser.execute((width) => {
        const messages = document.querySelector<HTMLElement>('[data-ac="messages"]');
        const block = document.querySelector<HTMLElement>('[data-ac="subagent-event"]');
        const pre = block?.querySelector<HTMLElement>(".agentic-chat-subagent-event-body");
        const chat = document.querySelector<HTMLElement>('[data-ac="view"]');
        if (!messages || !block || !pre || !chat) return null;
        const blockRect = block.getBoundingClientRect();
        const preRect = pre.getBoundingClientRect();
        return {
          preScroll: pre.scrollWidth,
          preClient: pre.clientWidth,
          preRight: preRect.right,
          blockRight: blockRect.right,
          messageRight: messages.getBoundingClientRect().right,
          chatRight: chat.getBoundingClientRect().right,
          messagesOverflow: messages.scrollWidth - messages.clientWidth,
          window: Math.max(width, window.innerWidth),
        };
      }, MOBILE_WIDTH);
      expect(fit).not.toBeNull();
      expect(fit!.preScroll).toBeLessThanOrEqual(fit!.preClient);
      expect(fit!.blockRight).toBeLessThanOrEqual(fit!.messageRight + 1);
      expect(fit!.blockRight).toBeLessThanOrEqual(fit!.chatRight + 1);
      expect(fit!.preRight).toBeLessThanOrEqual(fit!.messageRight + 1);
      expect(fit!.preRight).toBeLessThanOrEqual(fit!.window);
      expect(fit!.messagesOverflow).toBeLessThanOrEqual(0);
    } finally {
      await browser.execute(() => document.querySelector('[data-ac="subagent-event"]')?.remove());
    }
  });

  it("keeps the composer above the floating navbar when the chat is in the main area", async function () {
    await browser.executeObsidian(async ({ app }, viewType) => {
      const leaf = app.workspace.getLeaf(true);
      await leaf.setViewState({ type: viewType, active: true });
    }, VIEW_TYPE_AGENT_CHAT);
    await browser.waitUntil(
      async () => await browser.execute(() => !!document.querySelector('.mod-root [data-ac="view"] [data-ac="composer-card"]')),
      { timeout: 10_000, timeoutMsg: "no chat view in the main area" },
    );
    await waitForStableBox('.mod-root [data-ac="view"] [data-ac="composer-card"]');
    const layout = await browser.execute(() => {
      const card = document.querySelector<HTMLElement>('.mod-root [data-ac="view"] [data-ac="composer-card"]')?.getBoundingClientRect();
      const navbar = document.querySelector<HTMLElement>(".mobile-navbar")?.getBoundingClientRect();
      return { cardBottom: card?.bottom ?? 0, navbarTop: navbar && navbar.height > 0 ? navbar.top : null };
    });
    // Close above the navbar, as in the design: no dead band between them.
    if (layout.navbarTop !== null) expect(layout.navbarTop - layout.cardBottom).toBeLessThanOrEqual(16);
    // Obsidian hides the navbar while scrolling ("auto full screen"): the
    // composer takes the freed space back (CSS only, no redraw).
    const hidden = await browser.execute(async () => {
      document.body.classList.add("is-hidden-nav");
      await new Promise((resolve) => setTimeout(resolve, 400));
      const view = document.querySelector<HTMLElement>('.mod-root [data-ac="view"]');
      const card = view?.querySelector<HTMLElement>('[data-ac="composer-card"]')?.getBoundingClientRect();
      const safe = Number.parseFloat(getComputedStyle(document.body).getPropertyValue("--safe-area-inset-bottom")) || 0;
      const room = (view?.getBoundingClientRect().bottom ?? 0) - (card?.bottom ?? 0) - safe;
      document.body.classList.remove("is-hidden-nav");
      return room;
    });
    expect(hidden).toBeLessThanOrEqual(16);
    if (layout.navbarTop !== null) expect(layout.cardBottom).toBeLessThanOrEqual(layout.navbarTop);
    await browser.executeObsidian(({ app }, viewType) => {
      const leaves = app.workspace.getLeavesOfType(viewType);
      for (const leaf of leaves) if (leaf.getRoot() === app.workspace.rootSplit) leaf.detach();
    }, VIEW_TYPE_AGENT_CHAT);
    // Detaching the main-area leaf leaves no visible chat; later tests type
    // into the sidebar chat, so reveal it again.
    await openChat();
  });

  it("wraps long assistant output without horizontal overflow", async function () {
    await sendPrompt("mobile long response");
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-ac="assistant-text"]'));
          return texts.some((text) => text.innerText.includes("MobileWrap"));
        }),
      { timeout: 10_000, timeoutMsg: "mobile long response did not render" },
    );
    await assertFits('[data-ac="messages"]', "message list");
    // After a transcript, the composer must still be inside the window.
    await expectWithinWindow(COMPOSER_PARTS);
    await browser.executeObsidian(async ({ app }, viewType) => {
      const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as {
        service?: { abort?: () => void };
      };
      view?.service?.abort?.();
    }, VIEW_TYPE_AGENT_CHAT);
  });

  it("adds a newline on phone Return; only Send sends", async function () {
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("phone line");
    const before = await browser.execute(() => document.querySelectorAll('[data-ac="user-message"]').length);
    await browser.keys("Enter");
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]')?.value ?? "")).includes("\n"),
      { timeout: 3_000, timeoutMsg: "phone Return did not insert a newline" },
    );
    const value = await browser.execute(() => document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]')?.value ?? "");
    expect(value.trim()).toBe("phone line");
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelectorAll('[data-ac="user-message"]').length)) === before,
      { timeout: 2_000, timeoutMsg: "phone Return sent the prompt" },
    );

    await $('[data-ac="send"]').click();
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelector('[data-ac="messages"]')?.textContent ?? "")).includes("Sent from the phone button."),
      { timeout: 10_000, timeoutMsg: "Send on a phone did not send the prompt" },
    );
  });

  it("fits the Auto mode menu and its dialog on a phone (#598)", async function () {
    const setup = async (on: boolean): Promise<void> => {
      await browser.executeObsidian(async ({ app }, enabled) => {
        const plugin = (app as unknown as {
          plugins: { plugins: Record<string, { settings: Record<string, unknown>; saveSettings: () => Promise<void>; setMode: (mode: string) => boolean }> };
        }).plugins.plugins["agentic-chat"];
        plugin.setMode("safe");
        // The rest of this spec talks to a fake OpenAI-compatible gateway; Auto needs a chat on OpenRouter.
        plugin.settings.provider = enabled ? "openrouter" : "openai-compatible";
        plugin.settings.experiments = enabled ? { "auto-mode": true } : {};
        await plugin.saveSettings();
        const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { startNewConversation?: () => Promise<void> };
        await view?.startNewConversation?.();
      }, on);
    };
    await setup(true);
    try {
      await $('[data-ac="mode-toggle"]').click();
      await expectUserSees(".menu .menu-item:nth-of-type(2)");
      await expectWithinWindow([".menu"]);
      mkdirSync("logs/e2e-auto-mode", { recursive: true });
      await browser.saveScreenshot("logs/e2e-auto-mode/phone-menu.png");
      await browser.execute(() => {
        const items = Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item"));
        items.find((item) => item.textContent?.trim() === "Auto")?.click();
      });
      await expectUserSees(".modal .mod-cta");
      await expectWithinWindow([".modal", ".modal ul"]);
      await browser.saveScreenshot("logs/e2e-auto-mode/phone-dialog.png");
      await $(".modal .mod-cta").click();
      await browser.waitUntil(async () => (await $('[data-ac="mode-toggle"]').getAttribute("aria-label")) === "Permission mode: Auto", {
        timeout: 5_000,
        timeoutMsg: "the phone did not switch to Auto",
      });
    } finally {
      await setup(false);
    }
  });

  it("keeps the tab rename input at 16px on a phone so iOS does not zoom", async function () {
    await browser.execute(() => {
      document.querySelector('[data-ac="tab"]')?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const input = await $('[data-ac="tab-input"]');
    await input.waitForExist({ timeout: 5_000 });
    const fontSize = await browser.execute(() =>
      Number.parseFloat(getComputedStyle(document.querySelector('[data-ac="tab-input"]') as Element).fontSize),
    );
    expect(fontSize).toBeGreaterThanOrEqual(16);
    await browser.keys("Escape");
    await input.waitForExist({ reverse: true, timeout: 3_000 });
  });
});
