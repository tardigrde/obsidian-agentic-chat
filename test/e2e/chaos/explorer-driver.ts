import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { $, browser } from "@wdio/globals";
import { assertChaosModel, decideStop, readsUsage, redactSecrets, type ChaosPlan } from "../../../scripts/chaos/monkey-core";
import { firstNewFinding } from "../../../scripts/chaos/score-core";
import {
  textKeys,
  BUILTIN_CHARTERS,
  actionRef,
  explorerSystemPrompt,
  explorerUserPrompt,
  formatObservation,
  loopVerdict,
  matchSelectOption,
  parseExplorerDecision,
  parseKeyChord,
  refWindow,
  resolveReplayRef,
  shouldBlockFallbackClick,
  summarizeDecision,
  sumSessionUsage,
  targetOf,
  vaultSummary,
  followUpStillFits,
  freeWindowIndex,
  needsThought,
  type ChatState,
  type ElementTarget,
  type ExplorerAction,
  type ExplorerDecision,
  type Observation,
  type StepRecord,
  type UiElement,
  type WindowObservation,
} from "../../../scripts/chaos/explorer-core";
import { chatComplete } from "../../../scripts/chaos/explorer-llm";
import {
  factsOf,
  lostMessage,
  OracleLog,
  pluginError,
  reloadLoss,
  unapprovedWrite,
  unaskedToolWrites,
  asksForEveryWrite,
  allowedTools,
  type ApprovalState,
  type ChatSnapshot,
  type OracleFinding,
  type PageFacts,
  type VaultState,
  IGNORED_NOTE,
  redrawLoss,
  clockRestarted,
  sentIgnored,
  sentTwice,
} from "../../../scripts/chaos/oracles";
import { controlKey, fuzzDecision, seededRng, type Rng } from "../../../scripts/chaos/fuzz";
import { leastCovered, ranOffsets, readSourceCoverage, type SourceCoverage, type V8Coverage } from "../../../scripts/chaos/coverage";
import { coverageStalled, percent, type RunMetrics } from "../../../scripts/chaos/metrics";
import { SLASH_COMMANDS } from "../../../src/ui/commands";
import { DriverHang, withHangTimeout } from "../../../scripts/chaos/hang-timeout";
import { llmHeaders } from "../../../scripts/chaos/llm-provider";
import { mark } from "../support/record";
import { openAgenticChatSettings } from "../support/settings-ui";
import { configurePlugin, openChat } from "../probe/support/probe-helpers";
import { VIEW_TYPE_AGENT_CHAT } from "../support/chat";
import { chatParts, chatSnapshot, chatText, collectFacts, collectWindow, untilQuiet, type RawWindow } from "./page-probe";

/**
 * The step loop of `verify -- explore`, for `--mode explore`, `--mode fuzz`, and
 * `--replay`.
 *
 * Each step: observe every window, run the automatic checks, choose an action,
 * perform it. The action comes from the explorer model, from the rest of its
 * last plan, from the seeded random user, or from a recorded run. The explorer
 * never sees the API key, and the driver restores protected settings.
 */

export type ExplorerFinding = { severity: "S1" | "S2" | "S3" | "S4"; step: string; message: string; source: string };

export type ExplorerStep = { id: string; surface: string; status: "passed" | "failed"; detail?: string };

export type ExplorerOutcome = {
  stopReason: string;
  steps: ExplorerStep[];
  findings: ExplorerFinding[];
  calls: number;
  tokens: number;
  explorer: {
    charter: string;
    model: string;
    replay: boolean;
    calls: number;
    tokens: number;
    cost: number;
    invalidReplies: number;
    summary?: string;
  };
  plugin: { tokens: number; cost: number; assistantMessages: number; models: string[] };
  metrics: RunMetrics;
};

export type ExplorerContext = {
  plan: ChaosPlan;
  apiKey?: string;
  outDir?: string;
  startedAt: number;
  scenarioNames: string[];
  /** Runs one scripted scenario; returns the failure message, or undefined on pass. */
  runScenario: (name: string) => Promise<string | undefined>;
  sessionDir: () => Promise<string>;
  assertSessionsValid: () => Promise<{ files: number; lines: number }>;
  /** `--mode fuzz`: runs before every step, for the offline provider. */
  tick?: (rng: Rng) => void;
  /** Longest wait for a turn. The offline provider holds some answers back until later steps. */
  maxTurnWaitMs?: number;
  /** The model requests of the offline provider from number `from` on, in order. */
  requests?: (from: number) => string[];
  /** Data of the seeded conversations that is gone although their files are there. */
  lostKept?: () => Promise<string[]>;
};

type RecordedDecision = { step: number; decision: ExplorerDecision; target?: ElementTarget };

const PLUGIN_ID = "agentic-chat";
const OUR_REGIONS = new Set(["chat", "modal", "menu", "suggest", "settings"]);
const HISTORY_LIMIT = 24;
const STUCK_TURN_MS = 240_000;
/** An observation reads the DOM only; past this Obsidian is not answering. */
const OBSERVE_TIMEOUT_MS = 90_000;
/** Longest action: a 180 s turn wait, plus slack. "wait" adds its own seconds. */
const PERFORM_TIMEOUT_MS = 240_000;

const MAX_CONSECUTIVE_FAILURES = 6;
const MAX_INVALID_REPLIES = 4;
const PROTECTED_KEY = /provider|model|baseurl|apikey/i;
/** After an action, before the wait for a quiet page. */
const AFTER_ACTION_MS = 60;
/** The page counts as settled after this long without a change. */
const QUIET_MS = 120;
/** Steps between two coverage samples; each one costs about as much as one step. */
/** A redraw undoes what only the first drawing got wrong, so it must not run on every step. */
const REDRAW_EVERY = 3;
const COVERAGE_EVERY = 20;
/** A user edit can reach the vault this long after the step (the editor saves late). */
const USER_EDIT_MS = 5_000;

// Windows

let mainHandle = "";
const windowIndex = new Map<string, number>();

async function handles(): Promise<Array<{ handle: string; index: number }>> {
  const all = await browser.getWindowHandles();
  for (const handle of [...windowIndex.keys()]) if (!all.includes(handle)) windowIndex.delete(handle);
  for (const handle of all) {
    if (windowIndex.has(handle)) continue;
    windowIndex.set(handle, handle === mainHandle ? 0 : freeWindowIndex(windowIndex.values()));
  }
  return all.map((handle) => ({ handle, index: windowIndex.get(handle) ?? 99 })).sort((a, b) => a.index - b.index);
}

async function handleFor(index: number): Promise<string> {
  const entry = (await handles()).find((candidate) => candidate.index === index);
  if (!entry) throw new Error(`window ${index} is not open`);
  return entry.handle;
}

/**
 * Switch only when the target differs. In Electron a switch can fire blur and
 * focus events, and inputs that commit on blur (for example the session rename
 * field) close before the next action can type into them.
 */
async function switchTo(handle: string): Promise<void> {
  if ((await browser.getWindowHandle().catch(() => "")) !== handle) await browser.switchToWindow(handle);
}

async function focusMain(): Promise<void> {
  await switchTo(mainHandle);
}

// Observation

async function observe(
  step: number,
  budget: Observation["budget"],
  signals: string[],
  tried: ReadonlySet<string>,
): Promise<{ observation: Observation; errors: string[]; stats: Record<string, Record<string, number>>; app: AppState }> {
  const windows: WindowObservation[] = [];
  const errors: string[] = [];
  const stats: Record<string, Record<string, number>> = {};
  let chat: ChatState = {
    open: false,
    running: false,
    composer: "",
    errorPanels: 0,
    approvalOpen: false,
    overflowX: false,
    lastMessages: [],
  };
  // Read non-current windows first and the current one last, so the driver
  // ends on the window that had focus and does not blur its inputs twice.
  const current = await browser.getWindowHandle().catch(() => mainHandle);
  const ordered = (await handles()).sort((a, b) => Number(a.handle === current) - Number(b.handle === current));
  for (const { handle, index } of ordered) {
    try {
      await switchTo(handle);
      await browser.execute(untilQuiet, QUIET_MS);
      const raw = (await browser.execute(collectWindow, index, index === 0 ? 140 : 90)) as RawWindow;
      const facts = (await browser.execute(collectFacts)) as PageFacts;
      windows.push({
        index,
        title: raw.title,
        modalTitles: raw.modalTitles,
        notices: raw.notices,
        // WebDriver turns undefined into null; normalize so a button is not read as "off".
        elements: raw.elements.map((element) => ({
          ...element,
          window: index,
          value: element.value ?? undefined,
          options: Array.isArray(element.options) ? element.options : undefined,
          checked: typeof element.checked === "boolean" ? element.checked : undefined,
          disabled: element.disabled === true ? true : undefined,
          hint: element.hint ?? undefined,
          behind: element.behind === true ? true : undefined,
          untried: OUR_REGIONS.has(element.region) && !tried.has(controlKey(element)) ? true : undefined,
        })),
        hidden: raw.hidden,
        mcpRows: raw.mcpRows ?? [],
        settingsNotes: raw.settingsNotes ?? [],
        seen: raw.seen ?? [],
        focus: raw.focus ?? undefined,
        facts,
      });
      errors.push(...raw.errors.map((error) => `w${index} ${error}`));
      stats[`w${index}`] = raw.stats;
      if (raw.chat) chat = raw.chat;
    } catch (error) {
      signals.push(`could not read window ${index}: ${message(error)}`);
    }
  }
  windows.sort((a, b) => a.index - b.index);
  // executeObsidian needs the main window.
  await focusMain();
  const app = await readApp();
  return {
    observation: {
      step,
      windows,
      chat,
      activeFile: app.active,
      vaultFiles: vaultSummary(Object.keys(app.files)).slice(0, 40),
      errors,
      signals: [...signals],
      budget,
    },
    errors,
    stats,
    app,
  };
}

/** The app's own state, read in one call: the vault, and the settings the explorer must not change. */
type AppState = { active?: string; files: Record<string, string>; guarded: Guarded } & ApprovalState;

async function readApp(): Promise<AppState> {
  const state = (await browser
    .executeObsidian(({ app }, id, viewType) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { mode?: string; settings?: Record<string, unknown> }> } }).plugins.plugins[id];
      type Tab = { service?: { toolCalls?: { chatGrants?: Set<string> } } };
      const tabs = app.workspace.getLeavesOfType(viewType).flatMap((leaf) => (leaf.view as unknown as { chatTabs?: { allTabs(): Tab[] } }).chatTabs?.allTabs() ?? []);
      const grants = tabs.map((tab) => tab.service?.toolCalls?.chatGrants);
      const guarded: Record<string, string> = {};
      for (const [key, value] of Object.entries(plugin?.settings ?? {})) {
        if (typeof value === "string" && /provider|model|baseurl|apikey/i.test(key)) guarded[key] = value;
      }
      const approval = plugin?.settings?.approval as { perTool?: Record<string, string> } | undefined;
      return {
        active: app.workspace.getActiveFile()?.path,
        files: Object.fromEntries(app.vault.getFiles().slice(0, 1_000).map((file) => [file.path, `${file.stat.mtime}:${file.stat.size}`])),
        guarded,
        perTool: { ...(approval?.perTool ?? {}) },
        mode: plugin?.mode,
        // A tab whose grants cannot be read leaves them unknown.
        chatGrants: grants.every((set) => set !== undefined) ? grants.flatMap((set) => [...(set ?? [])]) : undefined,
      };
    }, PLUGIN_ID, VIEW_TYPE_AGENT_CHAT)
    .catch(() => undefined)) as AppState | undefined;
  return state ? { ...state, active: state.active ?? undefined } : { files: {}, guarded: {}, perTool: {} };
}

// Actions

async function elementFor(ref: string): Promise<WebdriverIO.Element> {
  await switchTo(await handleFor(refWindow(ref)));
  const element = await $(`[data-chaos-ref="${ref}"]`);
  if (!(await element.isExisting())) throw new Error(`ref ${ref} is gone; the view changed`);
  return element;
}

async function chatRunning(): Promise<boolean> {
  await focusMain();
  return await browser.execute(() => {
    const view = document.querySelector('[data-ac="view"]');
    const button = view?.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state") ?? "";
    return view?.classList.contains("is-turn-running") === true || ["stop", "queue", "update"].includes(button);
  });
}

/** Waits for the turn, and keeps the status texts that came and went (a retry line is gone by the next view). */
async function waitForTurn(maxMs: number): Promise<string> {
  const deadline = Date.now() + maxMs;
  const seen = new Set<string>();
  const done = (result: string): string => (seen.size > 0 ? `${result} (status line showed: ${[...seen].slice(-6).join(" / ")})` : result);
  await browser.pause(250);
  while (Date.now() < deadline) {
    if (!(await chatRunning())) return done("turn finished");
    const status = await browser.execute(() => document.querySelector('[data-ac="status"]')?.textContent?.trim() ?? "");
    // Seconds counters would make every sample new.
    if (status) seen.add(status.replace(/\d+\s*s\b/g, "Ns"));
    if (await $('[data-ac="approval"]:not(.is-resolved)').isExisting()) return done("approval requested");
    // Only the user can finish this turn, so waiting on is time lost.
    if (await $('[data-ac="ask-submit"]:not([disabled])').isExisting()) return done("the agent asks a question");
    await browser.pause(200);
  }
  return done(`turn still running after ${Math.round(maxMs / 1000)}s`);
}

/** Runs in the page: a dialog lies over the middle of the control. */
function coveredByDialog(node: unknown): boolean {
  const target = node as HTMLElement;
  const box = target.getBoundingClientRect();
  const cover = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest(".modal-container");
  return cover !== null && cover !== undefined && !cover.contains(target);
}

/** Runs in the page: replace the draft like a paste does. */
function pasteIntoComposer(text: string): void {
  const input = document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]');
  if (!input) return;
  input.focus();
  input.select();
  document.execCommand("insertText", false, text);
}

/** Runs in the page: the chat is on the screen again after a plugin reload. */
function chatIsBack(): boolean {
  return document.querySelector('[data-ac="composer-input"]') !== null || document.querySelector('.workspace-leaf-content[data-type*="agentic-chat"]') === null;
}

async function perform(
  decision: ExplorerAction,
  context: ExplorerContext,
  secondsLeft: () => number,
): Promise<string> {
  switch (decision.action) {
    case "click": {
      const element = await elementFor(decision.ref);
      try {
        // WebDriver retries a covered click for seconds; the view already says that a dialog covers it.
        if (await browser.execute(coveredByDialog, element)) throw new Error("covered");
        await element.click();
      } catch {
        // A modal backdrop makes the WebDriver click fail with "element click
        // intercepted". The JS fallback would reach under the modal, which a
        // real user cannot do (replay-targeted-2 stacked four Conversations
        // modals this way), so refuse instead.
        // Hit test at the target's center, not an ancestor check: the settings
        // window itself lives in a .modal-container, and a dialog over it must
        // still block a click on the settings below.
        const state = (await browser.execute((el) => {
          const target = el as unknown as HTMLElement;
          const box = target.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          if (!hit || hit === target || target.contains(hit)) return { modalOpen: false, targetInModal: false };
          const cover = hit.closest(".modal-container");
          return { modalOpen: cover !== null, targetInModal: cover !== null && cover.contains(target) };
        }, element)) as { modalOpen: boolean; targetInModal: boolean };
        if (shouldBlockFallbackClick(state)) {
          throw new Error("covered by an open modal; close it first (Escape) or act inside the modal");
        }
        await browser.execute((el) => (el as unknown as HTMLElement).click(), element);
      }
      await browser.pause(AFTER_ACTION_MS);
      return "clicked";
    }
    case "select": {
      await elementFor(decision.ref);
      // The page script only reads the options. Matching runs here in Node
      // through matchSelectOption (explorer-core), the one matcher the
      // tooling tests pin (#426 item 18); a browser.execute callback cannot
      // close over it, so the match must not live in the page script.
      const read = (await browser.execute((ref) => {
        const node = document.querySelector<HTMLSelectElement>(`[data-chaos-ref="${ref}"]`);
        if (!node) return { ok: false, error: `ref ${ref} is gone; the view changed` };
        if (node.tagName.toLowerCase() !== "select") return { ok: false, error: "not a <select>; use click" };
        if (node.disabled) return { ok: false, error: "the dropdown is disabled" };
        return {
          ok: true,
          options: Array.from(node.options).map((option) => ({
            text: (option.textContent ?? "").replace(/\s+/g, " ").trim(),
            value: option.value,
            disabled: option.disabled,
          })),
        };
      }, decision.ref)) as
        | { ok: true; options: Array<{ text: string; value: string; disabled: boolean }> }
        | { ok: false; error: string };
      if (!read.ok) throw new Error(read.error);
      const index = matchSelectOption(read.options, decision.option);
      if (index < 0) {
        const target = decision.option.trim().toLowerCase();
        const blocked = read.options.find(
          (option) => option.disabled && (option.text.toLowerCase() === target || option.value === decision.option),
        );
        throw new Error(
          blocked
            ? `option "${blocked.text}" is disabled`
            : `no option "${decision.option}"; options: ${read.options.map((option) => option.text).join("|")}`,
        );
      }
      const chosen = read.options[index];
      const applied = (await browser.execute(
        (ref, value) => {
          const node = document.querySelector<HTMLSelectElement>(`[data-chaos-ref="${ref}"]`);
          if (!node) return { ok: false, error: `ref ${ref} is gone; the view changed` };
          if (node.tagName.toLowerCase() !== "select") return { ok: false, error: "not a <select>; use click" };
          if (node.disabled) return { ok: false, error: "the dropdown is disabled" };
          node.value = value;
          node.dispatchEvent(new Event("input", { bubbles: true }));
          node.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true };
        },
        decision.ref,
        chosen.value,
      )) as { ok: boolean; error?: string };
      await browser.pause(AFTER_ACTION_MS);
      if (!applied.ok) throw new Error(applied.error ?? "select failed");
      return `selected "${chosen.text}"`;
    }
    case "type": {
      const element = await elementFor(decision.ref);
      const editable = await element.getAttribute("contenteditable");
      if (editable === "true") {
        await element.click().catch(() => undefined);
        await browser.keys(["Control", "a"]);
        await browser.keys(textKeys(decision.text));
      } else {
        // Focus and select by script, then type real keys. Not setValue: its
        // WebDriver "Element Clear" blurs the field, and a field that commits on
        // blur (the session rename input) closes before the text arrives. Not
        // a click: it can hit a parent row that re-renders.
        const ready = await browser.execute((ref) => {
          const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-chaos-ref="${ref}"]`);
          if (!field) return false;
          field.focus();
          field.select();
          return document.activeElement === field;
        }, decision.ref);
        if (!ready) throw new Error(`ref ${decision.ref} could not take focus`);
        await browser.keys(textKeys(decision.text));
      }
      if (decision.submit) await browser.keys("Enter");
      await browser.pause(AFTER_ACTION_MS);
      return decision.submit ? "typed and pressed Enter" : "typed";
    }
    case "key": {
      const keys = parseKeyChord(decision.keys);
      await switchTo(await handleFor(decision.window ?? 0));
      await browser.keys(keys);
      await browser.pause(AFTER_ACTION_MS);
      return `pressed ${keys.join("+")}`;
    }
    case "scroll": {
      const element = await elementFor(decision.ref);
      await browser.execute(
        (el, dy) => {
          let node: HTMLElement | null = el as unknown as HTMLElement;
          while (node && node.scrollHeight <= node.clientHeight + 1) node = node.parentElement;
          (node ?? document.scrollingElement)?.scrollBy({ top: dy });
        },
        element,
        decision.dy,
      );
      return "scrolled";
    }
    case "command": {
      await focusMain();
      const known = await browser.executeObsidian(({ app }, id) => {
        const commands = (app as unknown as { commands: { commands: Record<string, unknown> } }).commands.commands;
        return Boolean(commands[id]);
      }, decision.id);
      if (!known) throw new Error(`unknown command id ${decision.id}`);
      await browser.executeObsidianCommand(decision.id);
      await browser.pause(AFTER_ACTION_MS * 2);
      return "command ran";
    }
    case "send": {
      await focusMain();
      if (!(await $('[data-ac="composer-input"]').isExisting())) await openChat();
      const input = $('[data-ac="composer-input"]');
      if (await browser.execute(coveredByDialog, await input)) throw new Error("an open dialog covers the composer; close it first (Escape)");
      await input.click();
      // Typed key by key, a line break would be Enter and send half of the text. A paste puts it in whole.
      // A long text goes in the same way: hundreds of key events block the page for seconds.
      if (decision.text.includes("\n") || decision.text.length > 200) await browser.execute(pasteIntoComposer, decision.text);
      else await input.setValue(decision.text);
      await browser.keys("Enter");
      if (decision.stopAfter !== undefined) {
        await browser.pause(decision.stopAfter * 1000);
        const stop = $('[data-ac="stop"]');
        if (!(await stop.isDisplayed())) return `sent; the turn ended before ${decision.stopAfter}s`;
        await stop.click();
        await browser.pause(AFTER_ACTION_MS * 2);
        return `sent, then stopped after ${decision.stopAfter}s`;
      }
      if (decision.wait === false) {
        await browser.pause(AFTER_ACTION_MS * 2);
        return "sent without waiting";
      }
      return `sent; ${await waitForTurn(context.maxTurnWaitMs ?? Math.max(10_000, Math.min(180_000, (secondsLeft() + 30) * 1000)))}`;
    }
    case "wait":
      // A running turn needs no more wait steps: stay until it ends (H4).
      if (await chatRunning()) return await waitForTurn(Math.max(decision.seconds, 90) * 1000);
      await browser.pause(decision.seconds * 1000);
      return `waited ${decision.seconds}s`;
    case "resize": {
      await focusMain();
      const size = context.plan.size ?? { width: 1440, height: 1000 };
      const width = Math.max(320, Math.min(size.width, decision.width));
      const height = Math.max(400, Math.min(size.height, decision.height));
      // Try the Electron window first: chromedriver's resize needs
      // Browser.getWindowForTarget, which this Electron build does not have.
      const via = await browser.execute(
        (w, h) => {
          type Win = { setSize?: (w: number, h: number) => void };
          const req = (window as unknown as { require?: (id: string) => unknown }).require;
          const candidates: Array<[string, () => Win | undefined]> = [
            ["electronWindow", () => (window as unknown as { electronWindow?: Win }).electronWindow],
            ["@electron/remote", () => (req?.("@electron/remote") as { getCurrentWindow?: () => Win })?.getCurrentWindow?.()],
            ["electron.remote", () => (req?.("electron") as { remote?: { getCurrentWindow?: () => Win } })?.remote?.getCurrentWindow?.()],
          ];
          for (const [name, get] of candidates) {
            try {
              const win = get();
              if (typeof win?.setSize === "function") {
                win.setSize(w, h);
                return name;
              }
            } catch {
              // Try the next window API.
            }
          }
          return "";
        },
        width,
        height,
      );
      let method = via;
      if (!method) {
        try {
          await browser.setWindowRect(null, null, width, height);
          method = "setWindowRect";
        } catch {
          await browser.setWindowSize(width, height);
          method = "setWindowSize";
        }
      }
      await browser.pause(150);
      const actual = await browser.execute(() => ({ w: window.innerWidth, h: window.innerHeight }));
      if (Math.abs(actual.w - width) > 40) {
        throw new Error(`resize to ${width}x${height} via ${method} left the window at ${actual.w}x${actual.h}`);
      }
      return `resized to ${actual.w}x${actual.h} via ${method}`;
    }
    case "open_settings":
      await openAgenticChatSettings();
      await focusMain();
      return "settings opened";
    case "close_window": {
      if (decision.window === 0) throw new Error("the main window cannot be closed");
      await switchTo(await handleFor(decision.window));
      try {
        await browser.closeWindow();
      } catch {
        await browser.execute(() => window.close());
      }
      await browser.switchToWindow(mainHandle);
      await browser.pause(AFTER_ACTION_MS);
      return `closed window ${decision.window}`;
    }
    case "reload_plugin":
      await focusMain();
      await browser.executeObsidian(async ({ app }, id) => {
        const plugins = (app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins;
        await plugins.disablePlugin(id);
        await plugins.enablePlugin(id);
      }, PLUGIN_ID);
      await browser.waitUntil(async () => await browser.execute(chatIsBack), { timeout: 10_000 }).catch(() => undefined);
      return "plugin reloaded";
    case "scenario": {
      if (!context.scenarioNames.includes(decision.name)) {
        throw new Error(`unknown scenario ${decision.name}; use one of ${context.scenarioNames.join(", ")}`);
      }
      await focusMain();
      const failure = await context.runScenario(decision.name);
      await focusMain();
      if (failure) throw new Error(`scenario ${decision.name} failed its checks: ${failure}`);
      return `scenario ${decision.name} passed its checks`;
    }
    case "fuzz":
      return `a random user takes over for ${decision.steps} steps`;
    case "report":
      return "reported";
    case "done":
      return "done";
  }
}

// Oracles

type Guarded = Record<string, string>;

/** Restore provider, model, base URL, and key fields the explorer changed. Never log values. */
async function guardSettings(expected: Guarded, current: Guarded): Promise<string | undefined> {
  if (Object.keys(current).length === 0) return undefined; // the plugin is off or could not be read
  const changed = Object.keys(expected).filter((key) => PROTECTED_KEY.test(key) && current[key] !== expected[key]);
  if (changed.length === 0) return undefined;
  await configurePlugin(Object.fromEntries(changed.map((key) => [key, expected[key]])));
  return `protected settings were changed and restored: ${changed.join(", ")}`;
}

async function sessionTexts(context: ExplorerContext): Promise<string[]> {
  const dir = await context.sessionDir().catch(() => "");
  if (!dir || !existsSync(dir)) return [];
  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  return await Promise.all(files.map(async (file) => await readFile(path.join(dir, file), "utf8").catch(() => "")));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message.split("\n")[0] : String(error);
}

// Loop

async function loadReplay(file: string): Promise<RecordedDecision[]> {
  const text = await readFile(file, "utf8");
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedDecision);
}

async function append(outDir: string | undefined, file: string, value: unknown): Promise<void> {
  if (!outDir) return;
  await mkdir(outDir, { recursive: true });
  await appendFile(path.join(outDir, file), `${JSON.stringify(value)}\n`);
}

async function pluginCommands(): Promise<string[]> {
  await focusMain();
  return (await browser.executeObsidian(({ app }, prefix) => {
    const commands = (app as unknown as { commands: { commands: Record<string, { name?: string }> } }).commands.commands;
    return Object.keys(commands)
      .filter((id) => id.startsWith(prefix))
      .sort();
  }, `${PLUGIN_ID}:`)) as string[];
}

export function resolveCharter(plan: ChaosPlan): string {
  return plan.charter?.trim() || BUILTIN_CHARTERS.broad;
}

// Coverage

/** Which plugin functions ran, summed over the run. V8 gives only what is new since the last sample. */
class CoverageProbe {
  private readonly ran = new Set<number>();
  private on = false;
  readonly curve: Array<{ step: number; run: number }> = [];

  async start(): Promise<void> {
    try {
      await browser.sendCommandAndGetResult("Profiler.enable", {});
      await browser.sendCommandAndGetResult("Profiler.startPreciseCoverage", { callCount: false, detailed: false });
      this.on = true;
    } catch {
      // Coverage is extra evidence; the run goes on without it.
    }
  }

  async sample(step: number): Promise<void> {
    if (!this.on) return;
    try {
      const taken = (await browser.sendCommandAndGetResult("Profiler.takePreciseCoverage", {})) as unknown as V8Coverage;
      for (const offset of ranOffsets(taken)) this.ran.add(offset);
      this.curve.push({ step, run: this.ran.size });
    } catch {
      this.on = false;
    }
  }

  bySource(): SourceCoverage | undefined {
    try {
      return readSourceCoverage([...this.ran], "main.js", "main.js.map");
    } catch {
      return undefined;
    }
  }
}

// Loop

/** Where the next action comes from. */
const textFields = (elements: UiElement[]): string[] =>
  elements.filter((element) => element.role.startsWith("input:") || element.role === "textarea").map((element) => element.ref);

type Choice = { decision: ExplorerDecision; by: "model" | "plan" | "fuzz" | "replay" };

class ExplorerRun {
  private readonly outcome: ExplorerOutcome;
  private readonly oracles = new OracleLog();
  private readonly coverage = new CoverageProbe();
  private readonly rng: Rng;
  private readonly tickRng: Rng;
  private readonly history: StepRecord[] = [];
  private readonly allSteps: StepRecord[] = [];
  private readonly tried = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly commandsUsed = new Set<string>();
  private readonly slashUsed = new Set<string>();
  private commands: string[] = [];
  private system = "";
  private expected: Guarded = {};
  private memory = "";
  private signals: string[] = [];
  private lastReplyError: string | undefined;
  private failures = 0;
  private invalid = 0;
  private runningSince: number | undefined;
  private replayIndex = 0;
  /** Follow-up actions of the last reply, each with the control it was planned for. */
  private plan: Array<{ action: ExplorerAction; target?: ElementTarget }> = [];
  private fuzzLeft = 0;
  private askModel = { surprising: false, failed: false, alarms: 0 };
  /** Problems reported while a step ran, not yet counted by `choose`. */
  private reported = 0;
  private approvalWasOpen = false;
  private previous: { action: ExplorerAction; vault: VaultState } | undefined;
  private lastUserEdit = 0;
  /** Safe mode under these tool rules since then; unset in another mode. */
  private safe: { rules: string; since: number } | undefined;
  /** Messages sent into a running turn: the agent may take them later, or the app gives them back when the turn ends. */
  private inFlight: Array<{ text: string; key: string }> = [];
  private chatKey = "";
  private hint = "";
  private modelMs = 0;

  constructor(
    private readonly context: ExplorerContext,
    private readonly replay: RecordedDecision[] | undefined,
  ) {
    const { plan } = context;
    this.rng = seededRng(plan.seed);
    this.tickRng = seededRng(plan.seed ^ 0x5eed);
    this.outcome = {
      stopReason: "completed",
      steps: [],
      findings: [],
      calls: 0,
      tokens: 0,
      explorer: { charter: resolveCharter(plan), model: plan.model, replay: Boolean(replay), calls: 0, tokens: 0, cost: 0, invalidReplies: 0 },
      plugin: { tokens: 0, cost: 0, assistantMessages: 0, models: [] },
      metrics: {} as RunMetrics,
    };
  }

  async run(): Promise<ExplorerOutcome> {
    this.commands = await pluginCommands().catch(() => []);
    this.system = explorerSystemPrompt(this.context.scenarioNames, this.commands);
    this.expected = (await readApp()).guarded;
    await this.coverage.start();
    for (let step = 1; !this.shouldStop(); step += 1) if (!(await this.step(step))) break;
    await this.finish();
    return this.outcome;
  }

  private shouldStop(): boolean {
    const { plan, startedAt } = this.context;
    if (this.outcome.stopReason !== "completed") return true;
    if (plan.untilFinding && firstNewFinding(this.outcome.findings, new Set(plan.untilFinding))) {
      this.outcome.stopReason = "finding";
      return true;
    }
    const stop = decideStop(plan.caps, {
      startedAt,
      steps: this.outcome.steps.length,
      calls: this.outcome.calls,
      tokens: this.outcome.tokens,
      canceled: plan.cancelFile !== "" && existsSync(plan.cancelFile),
    });
    if (stop.stop) this.outcome.stopReason = stop.reason;
    else if (this.replay && this.replayIndex >= this.replay.length) this.outcome.stopReason = "replay-complete";
    return this.outcome.stopReason !== "completed";
  }

  /** One step. False ends the run. */
  private async step(step: number): Promise<boolean> {
    const { context } = this;
    const id = `x${String(step).padStart(3, "0")}`;
    context.tick?.(this.tickRng);
    const seen = await this.look(step, id);
    if (!seen) return false;
    const { observation, errors, stats, app } = seen;
    const elements = observation.windows.flatMap((window) => window.elements);
    const alarms = await this.judge(id, observation, errors, app);

    const choice = await this.choose(id, observation, elements, alarms);
    if (!choice) return false;
    const { decision, by } = choice;
    if (decision.memory) this.memory = decision.memory;
    const element = elements.find((candidate) => candidate.ref === actionRef(decision));
    const summary = summarizeDecision(decision, elements);
    await mark(`${id} ${decision.action}`);
    await append(context.outDir, "observations.jsonl", { step, id, stats, text: this.redact(formatObservation(observation)) });
    // One line per step that ran, so a replay needs no model and no plan.
    const single = { ...decision, followUps: undefined };
    await append(context.outDir, "explorer-decisions.jsonl", { step, decision: single, target: element ? targetOf(element) : undefined } satisfies RecordedDecision);

    this.noteUse(decision, element);
    const done = await this.act(id, decision, summary, by);
    if (!done) return false;
    const record = { step, summary, outcome: done.text };
    this.outcome.steps.push({ id, surface: element?.region ?? decision.action, status: done.status, detail: `${summary} -> ${done.text}` });
    this.allSteps.push(record);
    this.history.push(record);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();

    if (decision.action === "report") {
      this.find(id, { severity: decision.severity, oracle: "explorer", message: `${decision.title}: ${decision.detail}` }, "explorer");
    }
    if (step % 10 === 0) await this.checkSessions(id);
    if (step % REDRAW_EVERY === 0) await this.checkRedraw(id);
    await this.checkRequests(id);
    if (step % COVERAGE_EVERY === 0) await this.steer(step);
    if (readsUsage({ live: context.plan.live, byModel: by === "model", step })) await this.refreshUsage();
    await append(context.outDir, "action-log.jsonl", {
      t: elapsed(context),
      step: id,
      surface: element?.region ?? decision.action,
      by,
      description: summary,
      status: done.status,
      detail: this.redact(done.text),
      thought: decision.thought,
      expect: decision.expect,
      previous: decision.previous,
      surprise: decision.surprise,
      errors: errors.map((error) => this.redact(error)),
      signals: observation.signals,
      tokens: this.outcome.tokens,
    });

    if (decision.action === "done") {
      this.outcome.explorer.summary = decision.summary;
      this.outcome.stopReason = "explorer-done";
    } else if (by !== "fuzz" && this.failures >= MAX_CONSECUTIVE_FAILURES) {
      this.outcome.stopReason = "explorer-stuck";
    }
    return true;
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.context.apiKey]);
  }

  private find(step: string, finding: OracleFinding, source = `oracle:${finding.oracle}`): void {
    this.outcome.findings.push({ severity: finding.severity, step, message: this.redact(finding.message), source });
  }

  /** What the user saw when a check found a problem. */
  private async screenshot(id: string): Promise<void> {
    const { outDir } = this.context;
    if (!outDir) return;
    await mkdir(path.join(outDir, "shots"), { recursive: true });
    await browser.saveScreenshot(path.join(outDir, "shots", `check-${id}.png`)).catch(() => undefined);
  }

  private hung(id: string, error: DriverHang): void {
    this.find(id, { severity: "S2", oracle: "hang", message: `Obsidian stopped responding: ${error.message}` });
    this.outcome.stopReason = "obsidian-unresponsive";
  }

  private async look(step: number, id: string): Promise<Awaited<ReturnType<typeof observe>> | undefined> {
    const { caps } = this.context.plan;
    const budget = {
      stepsLeft: caps.maxSteps - this.outcome.steps.length,
      secondsLeft: this.secondsLeft(),
      tokensLeft: Math.max(0, caps.maxTokens - this.outcome.tokens),
    };
    try {
      const seen = await withHangTimeout(observe(step, budget, this.signals, this.tried), OBSERVE_TIMEOUT_MS, `observe ${id}`);
      this.signals = [];
      return seen;
    } catch (error) {
      if (!(error instanceof DriverHang)) throw error;
      this.hung(id, error);
      return undefined;
    }
  }

  private secondsLeft(): number {
    return Math.max(0, Math.round(this.context.plan.caps.maxSeconds - (Date.now() - this.context.startedAt) / 1000));
  }

  /** The automatic checks on what the previous step left behind. Returns how many new problems they found. */
  private async judge(id: string, observation: Observation, errors: string[], app: AppState): Promise<number> {
    const found: OracleFinding[] = this.oracles.check(factsOf(observation));
    found.push(...this.oracles.fresh(errors.flatMap((error) => pluginError(error) ?? [])));

    await this.checkInFlight(id, observation.chat);
    const rules = app.mode === "safe" ? JSON.stringify(app.perTool) : undefined;
    if (rules !== this.safe?.rules) this.safe = rules === undefined ? undefined : { rules, since: Date.now() };
    const vault: VaultState = { files: app.files, asks: asksForEveryWrite(app) && observation.chat.open, allowedCards: observation.chat.allowedCards ?? 0 };
    // Only a changed file makes the log worth reading.
    if (this.safe && this.previous && JSON.stringify(this.previous.vault.files) !== JSON.stringify(vault.files)) {
      found.push(...this.oracles.fresh(unaskedToolWrites(await sessionTexts(this.context), this.safe.since, allowedTools(app.perTool))));
    }
    if (this.previous && Date.now() - this.lastUserEdit > USER_EDIT_MS) {
      const write = unapprovedWrite(this.previous.action, this.previous.vault, vault);
      if (write) found.push(...this.oracles.fresh([write]));
    }
    this.previous = { action: { action: "wait", seconds: 0 }, vault };

    if (observation.chat.running && !observation.chat.approvalOpen && !observation.chat.questionOpen) this.runningSince ??= Date.now();
    else this.runningSince = undefined;
    if (this.runningSince && Date.now() - this.runningSince > STUCK_TURN_MS) {
      found.push({ severity: "S2", oracle: "stuck", message: `a turn ran for more than ${STUCK_TURN_MS / 1000}s` });
      this.runningSince = Date.now();
    }

    if (found.length > 0) await this.screenshot(id);
    for (const finding of found) {
      this.find(id, finding);
      observation.signals.push(`check: ${finding.severity} ${finding.message}`);
    }
    const guard = await guardSettings(this.expected, app.guarded).catch(() => undefined);
    if (guard) observation.signals.push(guard);
    observation.notTried = this.notTried();
    for (const window of observation.windows) {
      for (const element of window.elements) if (OUR_REGIONS.has(element.region)) this.seen.add(controlKey(element));
    }
    return found.length;
  }

  private notTried(): string[] {
    const commands = this.commands.filter((id) => !this.commandsUsed.has(id)).map((id) => id.replace(`${PLUGIN_ID}:`, ""));
    const slash = SLASH_COMMANDS.map((command) => command.name).filter((name) => !this.slashUsed.has(name));
    return [
      ...(commands.length > 0 ? [`commands ${commands.join(" ")}`] : []),
      ...(slash.length > 0 ? [`slash ${slash.map((name) => `/${name}`).join(" ")}`] : []),
      ...(this.hint ? [this.hint] : []),
    ];
  }

  private async choose(id: string, observation: Observation, elements: UiElement[], alarms: number): Promise<Choice | undefined> {
    if (this.replay) return { decision: this.recorded(elements), by: "replay" };
    if (this.context.plan.mode === "fuzz") return { decision: this.random(observation), by: "fuzz" };
    const fresh = alarms + this.reported;
    this.reported = 0;
    this.askModel.alarms += fresh;
    if (this.fuzzLeft > 0 && fresh === 0) {
      this.fuzzLeft -= 1;
      return { decision: this.random(observation), by: "fuzz" };
    }
    this.fuzzLeft = 0;
    const waiting = observation.chat.approvalOpen || observation.chat.questionOpen === true;
    const approvalOpened = waiting && !this.approvalWasOpen;
    this.approvalWasOpen = waiting;
    const next = this.plan.shift();
    const newField = textFields(elements).some((ref) => !this.plannedFields.has(ref));
    if (next && followUpStillFits(next.action, next.target, elements, { failed: this.askModel.failed, alarms: fresh, approvalOpened, newField })) {
      return { decision: { ...next.action, thought: "planned", expect: "", previous: "n/a" }, by: "plan" };
    }
    if (next) observation.signals.push(`the rest of your plan was dropped (${this.plan.length + 1} actions)`);
    this.plan = [];
    const decision = await this.ask(id, observation);
    if (!decision) return undefined;
    this.plannedFields = new Set(textFields(elements));
    this.plan = (decision.followUps ?? []).map((action) => {
      const element = elements.find((candidate) => candidate.ref === actionRef(action));
      return { action, target: element ? targetOf(element) : undefined };
    });
    if (decision.action === "fuzz") this.fuzzLeft = decision.steps;
    return { decision, by: "model" };
  }

  private plannedFields = new Set<string>();

  private random(observation: Observation): ExplorerDecision {
    return fuzzDecision({ observation, tried: this.tried, commands: this.commands, rng: this.rng });
  }

  private recorded(elements: UiElement[]): ExplorerDecision {
    const { decision, target } = (this.replay as RecordedDecision[])[this.replayIndex];
    this.replayIndex += 1;
    if (!actionRef(decision) || !target) return decision;
    return { ...decision, ref: resolveReplayRef(target, elements) ?? "w99e0" } as ExplorerDecision;
  }

  /** Ask the explorer model, up to MAX_INVALID_REPLIES times. */
  private async ask(id: string, observation: Observation): Promise<ExplorerDecision | undefined> {
    const { plan, apiKey } = this.context;
    const { explorer } = this.outcome;
    for (this.invalid = 0; this.invalid < MAX_INVALID_REPLIES; this.invalid += 1) {
      const thinking = this.invalid > 0 || needsThought({ call: explorer.calls, ...this.askModel });
      const startedAt = Date.now();
      try {
        const reply = await chatComplete({
          baseUrl: plan.baseUrl,
          apiKey: plan.backend === "opencode" ? "" : (apiKey as string),
          model: plan.model,
          json: true,
          backend: plan.backend ?? "http",
          thinking: thinking ? "low" : false,
          // Reasoning counts against the cap: with too little room the JSON is cut off. The opencode backend rejects maxTokens (#426 item 22).
          ...(plan.backend === "opencode" ? {} : { maxTokens: thinking ? 8_000 : 2_000 }),
          headers: llmHeaders(plan.llm, `chaos-explore-${plan.seed}`),
          messages: [
            { role: "system", content: this.system },
            {
              role: "user",
              content: explorerUserPrompt({
                charter: explorer.charter,
                memory: this.memory,
                history: this.history,
                observation,
                lastError: this.lastReplyError,
                reported: this.outcome.findings.filter((finding) => finding.source === "explorer").map((finding) => finding.message.split(":")[0]),
              }),
            },
          ],
        });
        explorer.calls += 1;
        explorer.tokens += reply.usage.totalTokens;
        explorer.cost += reply.usage.cost;
        const parsed = parseExplorerDecision(reply.text);
        if (parsed.ok) {
          this.lastReplyError = undefined;
          this.askModel = { surprising: parsed.decision.previous === "surprising", failed: false, alarms: 0 };
          return parsed.decision;
        }
        explorer.invalidReplies += 1;
        this.lastReplyError = parsed.error;
        await append(this.context.outDir, "action-log.jsonl", { t: elapsed(this.context), step: id, surface: "explorer", status: "invalid", detail: parsed.error, raw: this.redact(reply.text.slice(0, 300)), completionTokens: reply.usage.completionTokens });
      } catch (error) {
        this.outcome.stopReason = `explorer-error: ${this.redact(message(error))}`;
        return undefined;
      } finally {
        this.modelMs += Date.now() - startedAt;
      }
    }
    this.outcome.stopReason = "explorer-invalid-replies";
    return undefined;
  }

  /** Remember what this run has used, for the prompt, the random user, and the scoreboard. */
  private noteUse(decision: ExplorerDecision, element: UiElement | undefined): void {
    if (element && OUR_REGIONS.has(element.region)) this.tried.add(controlKey(element));
    if (decision.action === "command") this.commandsUsed.add(decision.id);
    if (decision.action === "send") {
      const name = /^\/([a-z]+)/.exec(decision.text.trim())?.[1];
      if (name && SLASH_COMMANDS.some((command) => command.name === name)) this.slashUsed.add(name);
    }
    const byUser =
      ["key", "command", "scenario", "reload_plugin"].includes(decision.action) ||
      (element !== undefined && (!OUR_REGIONS.has(element.region) || /allow|undo|restore|rewind|delete|export|save|keep/i.test(element.label)));
    if (byUser) this.lastUserEdit = Date.now();
    // A scenario runs several things and may change the mode and back.
    if (decision.action === "scenario") this.safe = undefined;
  }

  /** Do the action and the checks that belong to it. */
  private async act(id: string, decision: ExplorerDecision, summary: string, by: Choice["by"]): Promise<{ status: "passed" | "failed"; text: string } | undefined> {
    // The new text replaces a draft, and a message that came back is a draft; a reload ends the turn.
    if (decision.action === "send" || decision.action === "type" || decision.action === "reload_plugin") this.inFlight = [];
    const loop = by === "fuzz" ? ({ action: "run" } as const) : loopVerdict(summary, this.allSteps);
    if (loop.action === "warn") this.signals.push(loop.message);
    if (this.previous) this.previous.action = decision;
    try {
      if (loop.action === "skip") throw new Error(loop.message);
      const limit = PERFORM_TIMEOUT_MS + (decision.action === "wait" ? decision.seconds * 1000 : 0);
      const before = decision.action === "reload_plugin" ? await this.snapshot() : undefined;
      if (decision.action === "send" && decision.attach) await withHangTimeout(this.attachNote(id, decision.attach), limit, `attach ${id}`);
      const text = await withHangTimeout(perform(decision, this.context, () => this.secondsLeft()), limit, `${decision.action} ${id}`);
      if (before) for (const finding of await this.afterReload(before)) this.report(id, finding);
      if (before) await this.checkLeftOpen(id);
      if (decision.action === "send") await this.checkSent(id, decision.text);
      this.failures = 0;
      return { status: "passed", text };
    } catch (error) {
      if (error instanceof DriverHang) {
        this.hung(id, error);
        await append(this.context.outDir, "action-log.jsonl", { t: elapsed(this.context), step: id, surface: decision.action, status: "failed", detail: error.message });
        return undefined;
      }
      this.failures += 1;
      this.askModel.failed = true;
      await focusMain().catch(() => undefined);
      return { status: "failed", text: `failed: ${message(error)}` };
    }
  }

  /** A finding of a check that runs with the action; the next view shows it to the explorer. */
  private report(id: string, finding: OracleFinding): void {
    for (const fresh of this.oracles.fresh([finding])) {
      this.find(id, fresh);
      this.reported += 1;
      this.signals.push(`check: ${fresh.severity} ${fresh.message}`);
    }
  }

  private async snapshot(): Promise<ChatSnapshot> {
    await focusMain();
    const snapshot = await browser.execute(chatSnapshot);
    // By design a reload keeps only tabs with a message, so an empty tab is no loss.
    const tabs = await browser.executeObsidian(async ({ app }) => {
      type Tab = { service: { getSessionInfo(): { path?: string } | undefined } };
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { chatTabs?: { allTabs(): Tab[] } } | undefined;
      const paths = (view?.chatTabs?.allTabs() ?? []).flatMap((tab) => tab.service.getSessionInfo()?.path ?? []);
      // By the file, not by the plugin's own message count: a wrong count is one way a tab gets lost.
      const spoken = await Promise.all(paths.map(async (path) => (await app.vault.adapter.exists(path)) && (await app.vault.adapter.read(path)).includes('"role":"user"')));
      return paths.filter((_, index) => spoken[index]);
    });
    return { ...snapshot, tabs };
  }

  /** The restore draws the chat in steps; a loss counts only when it stays for some seconds. */
  private async afterReload(before: ChatSnapshot): Promise<OracleFinding[]> {
    // A long conversation on a busy machine takes its time; only a real loss waits this long.
    const deadline = Date.now() + 15_000;
    for (;;) {
      const lost = reloadLoss(before, await this.snapshot());
      if (lost.length === 0) return lost;
      if (Date.now() > deadline) {
        const there = await browser.execute(() => document.querySelector('[data-ac="composer-input"]') !== null);
        return there ? lost : [{ severity: "S2", oracle: "reload", message: "after a plugin reload the chat did not come back" }];
      }
      await browser.pause(300);
    }
  }

  /** Pick a note from the `@` list, as a user does. A note that is there must be offered, and picking it attaches it. */
  private async attachNote(id: string, note: string): Promise<void> {
    await focusMain();
    const path = `${note}.md`;
    const input = $('[data-ac="composer-input"]');
    if (!(await input.isExisting()) || (await browser.execute(coveredByDialog, await input))) return;
    if (!(await browser.executeObsidian(({ app }, file) => app.vault.getAbstractFileByPath(file) !== null, path))) return;
    await input.click();
    await input.setValue(`@${note}`);
    const name = note.slice(note.lastIndexOf("/") + 1);
    const pick = (): Promise<boolean> =>
      browser.execute((wanted) => {
        const rows = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-autocomplete-item"));
        const row = rows.find((candidate) => candidate.textContent?.includes(wanted));
        row?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
        return row !== undefined;
      }, name);
    // The list opens a moment after the last key.
    const chosen = await browser.waitUntil(pick, { timeout: 2_000, interval: 100 }).then(Boolean, () => false);
    const attached = chosen && (await browser.execute((file) => Array.from(document.querySelectorAll('[data-ac="chips"] .agentic-chat-chip-label')).some((chip) => chip.textContent === file), path));
    if (!attached) this.report(id, { severity: "S2", oracle: "attach", message: `the @ list ${chosen ? "did not attach" : "does not offer"} the note "${path}"` });
    // A list that stayed open would take the next Enter.
    if (!chosen) await browser.keys("Escape");
  }

  /** A reload ends the old plugin, so none of its dialogs may stay. */
  private async checkLeftOpen(id: string): Promise<void> {
    if (await browser.execute(() => document.querySelector('.modal-container [class*="agentic-chat"]') !== null)) {
      this.report(id, { severity: "S2", oracle: "reload", message: "after a plugin reload a dialog of the old plugin is still open" });
    }
  }

  private async checkSent(id: string, text: string): Promise<void> {
    await focusMain();
    if (!lostMessage(text, await browser.execute(chatText))) return;
    if (await chatRunning()) this.inFlight.push({ text, key: this.chatKey });
    else this.reportLost(id, text, await this.textLater());
  }

  private async textLater(): Promise<string> {
    await browser.pause(1_500);
    return await browser.execute(chatText);
  }

  private reportLost(id: string, text: string, chat: string): void {
    const lost = lostMessage(text, chat);
    if (lost) this.report(id, lost);
  }

  /** The turn ended in the chat that took the message, so it must be there now, or back in the composer. */
  private async checkInFlight(id: string, chat: ChatState): Promise<void> {
    this.chatKey = chat.key ?? "";
    if (!chat.open || chat.running || this.inFlight.length === 0) return;
    const due = this.inFlight.filter((entry) => entry.key === this.chatKey);
    this.inFlight = this.inFlight.filter((entry) => entry.key !== this.chatKey);
    if (due.length === 0) return;
    await focusMain();
    const text = await browser.execute(chatText);
    if (due.every((entry) => !lostMessage(entry.text, text))) return;
    const later = await this.textLater();
    for (const entry of due) this.reportLost(id, entry.text, later);
  }

  /** Draw the open chat again, as a tab switch does. It must show what it showed. */
  private async checkRedraw(id: string): Promise<void> {
    await focusMain().catch(() => undefined);
    // A dialog can hold the keyboard, and a redraw would end an open edit's look.
    if (await browser.execute(() => document.querySelector(".modal-container, .agentic-chat-user.is-editing") !== null)) return;
    const before = await browser.execute(chatParts);
    const failure = await browser.executeObsidian(({ app }) => {
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { renderActiveTab?: () => void } | undefined;
      if (typeof view?.renderActiveTab !== "function") return "no view";
      try {
        view.renderActiveTab();
        return "";
      } catch (error) {
        return String(error);
      }
    });
    if (failure === "no view") return;
    if (failure) {
      this.report(id, { severity: "S2", oracle: "redraw", message: `drawing the chat again throws: ${failure.slice(0, 120)}` });
      return;
    }
    await browser.execute(untilQuiet, 250);
    // A turn that starts, ends or was just stopped moves for a moment: only what stays lost counts.
    const deadline = Date.now() + 3_000;
    const first = await browser.execute(chatParts);
    const restarted = clockRestarted(before, first);
    if (restarted) this.report(id, restarted);
    let lost = redrawLoss(before, first);
    while (lost.length > 0 && Date.now() < deadline) {
      await browser.pause(300);
      lost = redrawLoss(before, await browser.execute(chatParts));
    }
    for (const finding of lost) this.report(id, finding);
  }

  private requestsSeen = 0;

  /** Once a step lifted the ignore rule, the note's text may be in any later request. */
  private ignoreLifted = false;

  /** The offline provider keeps each request: none holds an answer twice, or the ignored note. */
  private async checkRequests(id: string): Promise<void> {
    if (!this.context.requests) return;
    this.ignoreLifted ||= !(await browser.executeObsidian(({ app }, rule) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { ignoredGlobs: string } } | undefined> } }).plugins.plugins["agentic-chat"];
      return plugin?.settings.ignoredGlobs.includes(rule) ?? true;
    }, IGNORED_NOTE.rule));
    const fresh = this.context.requests(this.requestsSeen);
    this.requestsSeen += fresh.length;
    for (const body of fresh) {
      for (const finding of [sentTwice(body), this.ignoreLifted ? undefined : sentIgnored(body)]) if (finding) this.report(id, finding);
    }
  }

  private async checkSessions(id: string): Promise<void> {
    try {
      await this.context.assertSessionsValid();
    } catch (error) {
      this.find(id, { severity: "S1", oracle: "jsonl", message: message(error) });
    }
    for (const lost of (await this.context.lostKept?.()) ?? []) this.report(id, { severity: "S1", oracle: "session-data", message: lost });
  }

  /** Sample the coverage, and point the explorer at code that has not run. */
  private async steer(step: number): Promise<void> {
    await focusMain();
    await this.coverage.sample(step);
    if (this.replay || this.context.plan.mode === "fuzz") return;
    const source = this.coverage.bySource();
    if (!source) return;
    const cold = leastCovered({ ...source, files: source.files.filter((row) => row.file.startsWith("src/ui/") || row.file.startsWith("src/settings")) }, 8);
    this.hint = `code not reached yet: ${cold.map((row) => `${row.file.replace(/^src\//, "")} (${percent(row.run, row.total)})`).join(", ")}`;
    if (coverageStalled(this.coverage.curve)) {
      this.signals.push("the last steps ran almost no new plugin code: leave this surface, and go to a control, command, or page you have not used");
    }
  }

  private async refreshUsage(): Promise<void> {
    const { outcome, context } = this;
    const usage = sumSessionUsage(await sessionTexts(context));
    outcome.plugin = usage;
    outcome.tokens = outcome.explorer.tokens + usage.tokens;
    outcome.calls = outcome.explorer.calls + usage.assistantMessages;
    if (!context.plan.live) return;
    const escaped = usage.models.filter((model) => {
      try {
        assertChaosModel(model, context.plan.allowAnyModel === true);
        return false;
      } catch {
        return true;
      }
    });
    if (escaped.length > 0) outcome.stopReason = `model-escape: ${escaped.join(", ")}`;
  }

  private async finish(): Promise<void> {
    const { outcome, context } = this;
    await this.checkSessions("end");
    // A hung Obsidian would hang these WebDriver calls too.
    if (outcome.stopReason !== "obsidian-unresponsive") {
      await this.refreshUsage().catch(() => undefined);
      await focusMain().catch(() => undefined);
      await this.coverage.sample(outcome.steps.length);
    }
    const seconds = (Date.now() - context.startedAt) / 1000;
    const source = this.coverage.bySource();
    const findings: Record<string, number> = {};
    for (const finding of outcome.findings) findings[finding.source] = (findings[finding.source] ?? 0) + 1;
    const steps = outcome.steps.length;
    outcome.metrics = {
      steps,
      failedSteps: outcome.steps.filter((step) => step.status === "failed").length,
      seconds: Math.round(seconds * 10) / 10,
      stepsPerMinute: Math.round((steps / Math.max(1, seconds)) * 600) / 10,
      modelSeconds: Math.round(this.modelMs / 100) / 10,
      appSeconds: Math.round(seconds * 10 - this.modelMs / 100) / 10,
      modelCalls: outcome.explorer.calls,
      stepsPerModelCall: outcome.explorer.calls > 0 ? Math.round((steps / outcome.explorer.calls) * 10) / 10 : 0,
      controlsSeen: new Set([...this.seen, ...this.tried]).size,
      controlsUsed: this.tried.size,
      commandsUsed: [...this.commandsUsed].sort((a, b) => a.localeCompare(b)),
      slashUsed: [...this.slashUsed].sort((a, b) => a.localeCompare(b)),
      ...(source ? { code: { run: source.run, total: source.total, least: leastCovered(source), curve: this.coverage.curve } } : {}),
      findings,
    };
    if (context.outDir && source) await writeFile(path.join(context.outDir, "coverage.json"), `${JSON.stringify(source, null, 2)}\n`);
  }
}

export async function runExplorer(context: ExplorerContext): Promise<ExplorerOutcome> {
  const { plan, apiKey } = context;
  const replay = plan.replayFile ? await loadReplay(plan.replayFile) : undefined;
  if (!replay && plan.mode !== "fuzz" && (!plan.live || !apiKey)) throw new Error("explore mode needs --live and a key, or --replay");
  if (plan.live) assertChaosModel(plan.model, plan.allowAnyModel === true);

  mainHandle = await browser.getWindowHandle();
  windowIndex.clear();
  windowIndex.set(mainHandle, 0);
  if (plan.size) await browser.setWindowRect(0, 0, plan.size.width, plan.size.height).catch(() => undefined);
  return await new ExplorerRun(context, replay).run();
}

function elapsed(context: ExplorerContext): number {
  return Number(((Date.now() - context.startedAt) / 1000).toFixed(3));
}
