import { browser } from "@wdio/globals";
import { FakeGateway, listenGateway, type GatewayOptions, type GatewayTurn } from "../../support/fake-gateway";
import { checkSession, checkSessionKeeps, checkVault, checkWire, diffVault, parseSession, type SessionExpectation, type VaultExpectation, type VaultSnapshot, type WireExpectation } from "../../support/scenario-oracles";
import { openChat, transcriptText, waitForIdle } from "./chat";
import { redrawFindings } from "../chaos/redraw-check";

/**
 * The acceptance scenario runner (plan B3). One scenario is data plus one
 * `act` function; the runner gives it a clean app, a fake gateway at the wire,
 * and then checks four things: what the user sees, what changed in the vault,
 * what the session file recorded, and what reached the wire. A scenario that
 * passes only because one oracle is silent cannot happen: the vault and the
 * wire checks are strict (an unexpected write fails).
 *
 * The vault and the plugin settings are snapshotted before the scenario and
 * restored after it, so `scenario.settings` applies only during its own run
 * and cannot leak into a later scenario (#609).
 */

const CHAT_VIEW = "agentic-chat-chat-view";
const PRICED = [{ id: "fake-model", context_length: 128_000, pricing: { prompt: "0.00001", completion: "0.00002" } }];

export interface Scenario {
  id: string;
  /** Feature-map claims this scenario proves (docs/development/feature-map). */
  claims: string[];
  /** Notes that exist before the turn (path to content). */
  vault?: Record<string, string>;
  /** Deep-merged into the plugin settings before the run, for example `{ notifications: { costCapUsd: 0.01 } }`. Keys are the ones in `src/settings-schema.ts`. */
  settings?: Record<string, unknown>;
  /** The agent mode. Not a setting: the runner calls `plugin.setMode` after the setup and before `act`. */
  mode?: "safe" | "yolo";
  /** The Ignored paths setting. */
  ignoredGlobs?: string;
  /**
   * Also runs in the phone pass (`verify -- app --mobile scenarios`): a 390x844 emulated window, not real Obsidian
   * Mobile. `"only"` runs there and not on desktop (a claim about the phone layout).
   */
  phone?: boolean | "only";
  /** How the fake gateway misbehaves, for example `{ rejectField: "stream_options" }`. `models` replaces the one priced `fake-model`. */
  gateway?: GatewayOptions;
  turns: GatewayTurn[];
  /** What the user does: send, allow, deny, stop. Use the helpers in `./chat`. */
  act: (gateway: FakeGateway) => Promise<void>;
  /** Removes files the transcript shows. It runs after the screen check, which draws the chat again. */
  cleanup?: () => Promise<void>;
  expect: {
    /** Text the transcript shows when the scenario ends. */
    sees?: string[];
    /** Text the transcript must not show. */
    notSees?: string[];
    vault?: VaultExpectation;
    session?: SessionExpectation;
    wire?: WireExpectation;
  };
}

/** True in the phone pass (`verify -- app --mobile`). */
export const PHONE_PASS = process.env.AGENTIC_CHAT_E2E_MOBILE_VIEWPORT === "1";

/** Whether this pass, phone or desktop, runs the scenario. */
export const runsInThisPass = (scenario: Scenario): boolean => (PHONE_PASS ? Boolean(scenario.phone) : scenario.phone !== "only");

/** Close every notice, so the next check sees only new ones and no old one covers a button. */
export async function clearNotices(): Promise<void> {
  await browser.execute(() => document.querySelectorAll(".notice").forEach((notice) => notice.remove()));
}

/** Back to a known app state: no scripted turns, one fresh chat view, Safe settings. */
export async function resetAppState(): Promise<void> {
  await browser.execute(() => {
    delete (window as { __AGENTIC_CHAT_E2E_TURNS__?: unknown }).__AGENTIC_CHAT_E2E_TURNS__;
  });
  await browser.executeObsidian(async ({ app }, viewType) => {
    app.workspace.detachLeavesOfType(viewType);
  }, CHAT_VIEW);
  await browser.executeObsidianCommand("agentic-chat:open-chat");
  await openChat();
  // Await the new-conversation swap itself, not the fire-and-forget command:
  // the swap is async (resource reload, then session create), and when it
  // completes it clears the composer attachments. An attachment pushed
  // during the swap was wiped before the prompt sent, intermittently
  // losing the attached note (#609 follow-up: PRIV-attachment-withheld).
  await browser.executeObsidian(async ({ app }, viewType) => {
    const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as { startNewConversation?: () => Promise<void> } | undefined;
    if (!view?.startNewConversation) throw new Error("chat view has no startNewConversation to await");
    await view.startNewConversation();
  }, CHAT_VIEW);
  await setAgentMode("safe");
  await clearNotices();
}

/** The one chat view. After `resetAppState` there is exactly one, so this is the visible one. */
export async function chatLeafCount(): Promise<number> {
  return await browser.executeObsidian(({ app }, viewType) => app.workspace.getLeavesOfType(viewType).length, CHAT_VIEW);
}

export async function configureWire(baseUrl: string, options: { ignoredGlobs: string; settings?: Record<string, unknown> }): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, args) => {
      const plugin = (app as unknown as {
        plugins: { plugins: Record<string, { settings: Record<string, unknown> & { approval: Record<string, unknown> }; saveSettings: () => Promise<void>; pluginService: { invalidate: () => void } }> };
      }).plugins.plugins["agentic-chat"];
      plugin.settings.provider = "openai-compatible";
      plugin.settings.openaiCompatibleBaseUrl = args.baseUrl;
      plugin.settings.openaiCompatibleModel = "fake-model";
      plugin.settings.openaiCompatibleApiKey = "wire-key";
      plugin.settings.ignoredGlobs = args.ignoredGlobs;
      plugin.settings.approval = { ...plugin.settings.approval, perTool: {} };
      // The merge runs in the app, so it is written out here (the page cannot import the test helper).
      const merge = (target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> => {
        const out = { ...target };
        for (const [key, value] of Object.entries(patch)) {
          const current = out[key];
          out[key] = value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current) ? merge(current as Record<string, unknown>, value as Record<string, unknown>) : value;
        }
        return out;
      };
      Object.assign(plugin.settings, merge(plugin.settings, args.settings ?? {}));
      // The plugin catalog cache holds each package's on/off flag, and a direct settings edit does not drop it (CMD-11).
      plugin.pluginService.invalidate();
      await plugin.saveSettings();
    },
    { baseUrl, ...options },
  );
}

/** A deep copy of the plugin settings now. Settings are JSON (they persist to `data.json`), so a JSON clone is exact. */
export async function snapshotSettings(): Promise<Record<string, unknown>> {
  return await browser.executeObsidian(({ app }) => {
    const plugin = (app as unknown as {
      plugins: { plugins: Record<string, { settings: Record<string, unknown> }> };
    }).plugins.plugins["agentic-chat"];
    return JSON.parse(JSON.stringify(plugin.settings)) as Record<string, unknown>;
  });
}

/** Put the plugin settings back to `saved`: drop keys the scenario added, restore the rest, and save. */
export async function restoreSettings(saved: Record<string, unknown>): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, snapshot) => {
      const plugin = (app as unknown as {
        plugins: { plugins: Record<string, { settings: Record<string, unknown>; saveSettings: () => Promise<void>; pluginService: { invalidate: () => void } }> };
      }).plugins.plugins["agentic-chat"];
      const fresh = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
      for (const key of Object.keys(plugin.settings)) delete plugin.settings[key];
      Object.assign(plugin.settings, fresh);
      plugin.pluginService.invalidate();
      await plugin.saveSettings();
    },
    saved,
  );
}

/** Set the agent mode like the mode switch does. `resetAppState` puts it back to `safe`. */
export async function setAgentMode(mode: "safe" | "yolo"): Promise<void> {
  await browser.executeObsidian(({ app }, target) => {
    (app as unknown as { plugins: { plugins: Record<string, { setMode: (mode: string) => boolean }> } }).plugins.plugins["agentic-chat"]?.setMode(target);
  }, mode);
}

/** The session file now. Call it just before a rewind or `/compact`; `expect.session.keeps` compares against it at the end. */
export async function snapshotSession(): Promise<void> {
  keepSnapshot = parseSession(await readSessionJsonl());
}
let keepSnapshot: ReturnType<typeof parseSession> = [];

/** Every note of the vault (path to text), outside dot folders. */
export async function snapshotVault(): Promise<VaultSnapshot> {
  return await browser.executeObsidian(async ({ app }) => {
    const out: Record<string, string> = {};
    for (const file of app.vault.getFiles()) {
      if (file.extension !== "md" || file.path.startsWith(".")) continue;
      out[file.path] = await app.vault.adapter.read(file.path);
    }
    return out;
  });
}

/** Put the vault back to `base`: remove what the scenario made, rewrite what it changed. */
export async function restoreVault(base: VaultSnapshot): Promise<void> {
  await browser.executeObsidian(
    async ({ app, obsidian }, snapshot) => {
      for (const file of app.vault.getFiles()) {
        if (file.extension === "md" && !file.path.startsWith(".") && !(file.path in snapshot)) await app.vault.trash(file, true);
      }
      for (const [path, content] of Object.entries(snapshot)) {
        const file = app.vault.getAbstractFileByPath(path);
        if (file instanceof obsidian.TFile) {
          if ((await app.vault.read(file)) !== content) await app.vault.modify(file, content);
        } else {
          const slash = path.lastIndexOf("/");
          if (slash > 0 && !app.vault.getAbstractFileByPath(path.slice(0, slash))) await app.vault.createFolder(path.slice(0, slash));
          await app.vault.create(path, content);
        }
      }
    },
    base,
  );
}

async function writeNotes(notes: Record<string, string>): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, files) => {
      for (const [path, content] of Object.entries(files)) {
        const slash = path.lastIndexOf("/");
        if (slash > 0 && !app.vault.getAbstractFileByPath(path.slice(0, slash))) await app.vault.createFolder(path.slice(0, slash));
        await app.vault.create(path, content);
      }
    },
    notes,
  );
}

/** The session file of the active tab. Empty text when the tab has none. */
export async function readSessionJsonl(): Promise<string> {
  return await browser.executeObsidian(async ({ app }, viewType) => {
    const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as {
      tabs: Array<{ service: { getSessionInfo: () => { path?: string } | undefined } }>;
      activeTab: { service: { getSessionInfo: () => { path?: string } | undefined } };
    };
    const path = view?.activeTab?.service.getSessionInfo()?.path;
    return path ? await app.vault.adapter.read(path) : "";
  }, CHAT_VIEW);
}

/** The screen checks of the fuzz run, after each scenario. They only report: a finding fails nothing. */
export const screenChecks = { ran: 0, findings: 0 };

async function checkScreen(id: string): Promise<void> {
  try {
    const found = await redrawFindings();
    screenChecks.ran += 1;
    screenChecks.findings += found.length;
    for (const finding of found) console.warn(`[screen-check] ${id}: ${finding.message}`);
  } catch (error) {
    console.warn(`[screen-check] ${id}: could not run: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function runScenario(scenario: Scenario): Promise<void> {
  const base = await snapshotVault();
  const settingsBase = await snapshotSettings();
  const gateway = new FakeGateway(scenario.turns, { models: PRICED, ...scenario.gateway });
  const served = await listenGateway(gateway);
  try {
    if (scenario.vault) await writeNotes(scenario.vault);
    await configureWire(`${served.origin}/v1`, { ignoredGlobs: scenario.ignoredGlobs ?? "", settings: scenario.settings });
    keepSnapshot = [];
    await resetAppState();
    if (scenario.mode && scenario.mode !== "safe") await setAgentMode(scenario.mode);
    const afterSetup = await snapshotVault();

    await scenario.act(gateway);
    await waitForIdle(30_000);

    const failures: string[] = [];
    const transcript = await transcriptText();
    for (const text of scenario.expect.sees ?? []) if (!transcript.includes(text)) failures.push(`the user does not see ${JSON.stringify(text)}`);
    for (const text of scenario.expect.notSees ?? []) if (transcript.includes(text)) failures.push(`the user sees ${JSON.stringify(text)}, which must not show`);
    failures.push(...checkVault(diffVault(afterSetup, await snapshotVault()), scenario.expect.vault));
    const finalSession = parseSession(await readSessionJsonl());
    failures.push(...checkSession(finalSession, scenario.expect.session));
    if (scenario.expect.session?.keeps) {
      if (keepSnapshot.length === 0) failures.push("expect.session.keeps is set, but act never called snapshotSession()");
      failures.push(...checkSessionKeeps(keepSnapshot, finalSession, scenario.expect.session.keeps));
    }
    failures.push(...checkWire(gateway.chatRequests, scenario.expect.wire));
    if (failures.length > 0) {
      const dump = gateway.chatRequests.map((request, index) => `request ${index}: ${JSON.stringify(request.body).slice(0, 600)}`).join("\n");
      throw new Error(`scenario ${scenario.id} failed:\n- ${failures.join("\n- ")}\n${dump}`);
    }
    await checkScreen(scenario.id);
  } finally {
    await served.close();
    try {
      await scenario.cleanup?.();
      await restoreVault(base);
    } finally {
      await restoreSettings(settingsBase);
    }
  }
}

/** Open a note in the editor, so it is the active note the chat points at. */
export async function openNote(path: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app, obsidian }, notePath) => {
      const file = app.vault.getAbstractFileByPath(notePath);
      if (!(file instanceof obsidian.TFile)) throw new Error(`no note at ${notePath}`);
      const leaf = app.workspace.getLeaf("tab");
      await leaf.openFile(file);
      // A click on the editor makes its leaf the active one; the chat view follows that event.
      app.workspace.setActiveLeaf(leaf, { focus: true });
    },
    path,
  );
}

/** Attach a note to the next message, like the paperclip or a drop does. */
export async function attachNote(path: string): Promise<void> {
  await browser.executeObsidian(
    ({ app, obsidian }, args) => {
      const file = app.vault.getAbstractFileByPath(args.path);
      if (!(file instanceof obsidian.TFile)) throw new Error(`no note at ${args.path}`);
      const view = app.workspace.getLeavesOfType(args.viewType)[0]?.view as unknown as { attachVaultEntryFromMenu: (entry: unknown) => void };
      view.attachVaultEntryFromMenu(file);
    },
    { path, viewType: CHAT_VIEW },
  );
  // The chip is the user's sign that the note is attached: send only after the
  // chip for this exact path shows (its label is the vault path). Any chip is
  // not enough: a leftover private-note chip would pass the wait with nothing
  // attached.
  await browser.waitUntil(
    async () =>
      await browser.execute((notePath) => Array.from(document.querySelectorAll(".agentic-chat-chip-label")).some((el) => el.textContent?.trim() === notePath), path),
    { timeout: 5_000, timeoutMsg: `the attached note ${path} never showed as a chip` },
  );
}

/** Wait until the chat view points at `path` as the active note (the editor event is async). */
export async function waitForActiveNote(path: string): Promise<void> {
  await browser.waitUntil(
    async () =>
      (await browser.executeObsidian(({ app }, viewType) => {
        const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as { activeNotePath: string | null };
        return view?.activeNotePath ?? null;
      }, CHAT_VIEW)) === path,
    { timeout: 5_000, timeoutMsg: `the chat never pointed at ${path}` },
  );
}
