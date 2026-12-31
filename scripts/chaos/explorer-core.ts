/**
 * Pure policy for the open-ended chaos explorer.
 *
 * The explorer is a model that reads a compact text view of every Obsidian
 * window and returns one UI action per step. This module owns every decision a
 * unit test can pin down: the action schema, response parsing, the prompt, the
 * replay match, and real-usage accounting. The in-app driver
 * (`test/e2e/chaos/explorer-driver.ts`) only collects the view and performs the
 * action.
 */

import type { PageFacts } from "./oracles";

export type UiRegion =
  | "modal"
  | "menu"
  | "suggest"
  | "settings"
  | "settings-nav"
  | "chat"
  | "editor"
  | "tabs"
  | "files"
  | "ribbon"
  | "other";

export type UiElement = {
  /** Stable for one observation only, for example `w0e12`. */
  ref: string;
  window: number;
  region: UiRegion;
  role: string;
  label: string;
  value?: string;
  /** Visible option text of a `<select>`, capped for a compact view. */
  options?: string[];
  checked?: boolean;
  disabled?: boolean;
  /** An open dialog covers it, so a click cannot reach it. */
  behind?: boolean;
  /** A setting's description. */
  hint?: string;
  /** Nobody used this control yet in this run. */
  untried?: boolean;
};

export type WindowObservation = {
  index: number;
  title: string;
  modalTitles: string[];
  /** The entry highlighted in the settings sidebar. A sub-page has its own title, so only this says whose page it is. */
  settingsTab?: string;
  notices: string[];
  elements: UiElement[];
  /** Elements that matched but did not fit the per-window limit. */
  hidden: number;
  /** MCP server row status text (summary and last test result). */
  mcpRows?: string[];
  /** Inline settings notes and validation hints. */
  settingsNotes?: string[];
  /** Notices and status texts that came and went since the last view. */
  seen?: string[];
  /** The control with the keyboard focus. */
  focus?: string;
  facts?: PageFacts;
};

export type ChatState = {
  open: boolean;
  running: boolean;
  composer: string;
  errorPanels: number;
  approvalOpen: boolean;
  overflowX: boolean;
  lastMessages: Array<{ role: "user" | "assistant" | "info"; text: string }>;
  messageCount?: number;
  /** The status line under the composer. */
  status?: string;
  /** Names the open conversation: its tab and first message. */
  key?: string;
  /** A question card of the agent waits for an answer. */
  questionOpen?: boolean;
  /** Safe, Auto, or YOLO, as the mode button says. */
  mode?: string;
  /** Tool steps in this chat that the user allowed on a card. */
  allowedCards?: number;
  /** Activity, tool step, subagent and chip rows, as the user reads them. */
  rows?: string[];
};

export type Observation = {
  step: number;
  windows: WindowObservation[];
  chat: ChatState;
  activeFile?: string;
  vaultFiles: string[];
  /** New console errors, uncaught errors, and unhandled rejections since the last step. */
  errors: string[];
  /** Oracle signals from the driver, for example a restored protected setting. */
  signals: string[];
  /** Commands, slash commands, and settings pages this run has not used yet. */
  notTried?: string[];
  budget: { stepsLeft: number; secondsLeft: number; tokensLeft: number };
};

export const EXPLORER_ACTIONS = [
  "click",
  "select",
  "type",
  "key",
  "scroll",
  "command",
  "send",
  "wait",
  "resize",
  "open_settings",
  "close_window",
  "reload_plugin",
  "fuzz",
  "report",
  "done",
] as const;
export type ExplorerActionName = (typeof EXPLORER_ACTIONS)[number];

export type ExplorerAction =
  | { action: "click"; ref: string }
  | { action: "select"; ref: string; option: string }
  | { action: "type"; ref: string; text: string; submit?: boolean }
  | { action: "key"; keys: string; window?: number }
  | { action: "scroll"; ref: string; dy: number }
  | { action: "command"; id: string }
  /** `attach` (fuzz only): a note picked from the `@` list before the text is typed. */
  | { action: "send"; text: string; wait?: boolean; stopAfter?: number; attach?: string }
  | { action: "wait"; seconds: number }
  | { action: "resize"; width: number; height: number }
  | { action: "open_settings" }
  | { action: "close_window"; window: number }
  | { action: "reload_plugin" }
  | { action: "fuzz"; steps: number }
  | { action: "report"; severity: "S1" | "S2" | "S3" | "S4"; title: string; detail: string }
  | { action: "done"; summary: string };

export type ExplorerDecision = ExplorerAction & {
  /** Why the explorer picks this action. Short. */
  thought: string;
  /** What the explorer expects to see after the action. The miner compares it. */
  expect: string;
  /** The explorer's verdict on the previous step's outcome. */
  previous: "as-expected" | "surprising" | "n/a";
  /** Why the previous outcome was surprising, when it was. */
  surprise?: string;
  /** Running notes that replace the previous memory. */
  memory?: string;
  /** More actions to do without another reply, while each one goes as planned. */
  followUps?: ExplorerAction[];
};

export type ParseResult = { ok: true; decision: ExplorerDecision } | { ok: false; error: string };

const MAX_TEXT = 4_000;
const MAX_WAIT_SECONDS = 30;
/** Actions after the first one in a reply. More would act on a view that is too old. */
export const MAX_FOLLOW_UPS = 5;
const MAX_FUZZ_STEPS = 25;
const SEVERITIES = new Set(["S1", "S2", "S3", "S4"]);

function str(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${field} must be a non-empty string`);
  return value.length > max ? value.slice(0, max) : value;
}

function optStr(value: unknown, max = 1_500): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

function num(value: unknown, field: string): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) throw new Error(`${field} must be a number`);
  return parsed;
}

function ref(value: unknown): string {
  const text = str(value, "ref", 32).trim();
  if (!/^w\d+e\d+$/.test(text)) throw new Error(`ref must look like w0e12, got ${text}`);
  return text;
}

/** Take the first balanced JSON object out of a model reply. */
export function extractJsonObject(text: string): string | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const source = fenced ? fenced[1] : text;
  const start = source.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  return undefined;
}

function parseAction(raw: Record<string, unknown>): ExplorerAction {
  const name = raw.action;
  switch (name) {
    case "click":
      return { action: "click", ref: ref(raw.ref) };
    case "select":
      return { action: "select", ref: ref(raw.ref), option: str(raw.option, "option", 120).trim() };
    case "type":
      return {
        action: "type",
        ref: ref(raw.ref),
        text: typeof raw.text === "string" ? raw.text.slice(0, MAX_TEXT) : "",
        submit: raw.submit === true,
      };
    case "key":
      return {
        action: "key",
        keys: str(raw.keys, "keys", 60),
        window: raw.window === undefined ? undefined : Math.max(0, Math.trunc(num(raw.window, "window"))),
      };
    case "scroll":
      return { action: "scroll", ref: ref(raw.ref), dy: Math.trunc(num(raw.dy, "dy")) };
    case "command":
      return { action: "command", id: str(raw.id, "id", 120).trim() };
    case "send":
      // Empty and whitespace-only sends are inputs a user can make (H11, H12).
      if (typeof raw.text !== "string") throw new Error("text must be a string");
      return {
        action: "send",
        text: raw.text.slice(0, 40_000),
        wait: raw.wait !== false,
        ...(raw.stopAfter === undefined ? {} : { stopAfter: Math.min(MAX_WAIT_SECONDS, Math.max(0, num(raw.stopAfter, "stopAfter"))) }),
      };
    case "wait":
      return { action: "wait", seconds: Math.min(MAX_WAIT_SECONDS, Math.max(0, num(raw.seconds, "seconds"))) };
    case "resize":
      return {
        action: "resize",
        width: Math.trunc(num(raw.width, "width")),
        height: Math.trunc(num(raw.height, "height")),
      };
    case "open_settings":
      return { action: "open_settings" };
    case "close_window":
      return { action: "close_window", window: Math.trunc(num(raw.window, "window")) };
    case "reload_plugin":
      return { action: "reload_plugin" };
    case "fuzz":
      return { action: "fuzz", steps: Math.min(MAX_FUZZ_STEPS, Math.max(1, Math.trunc(num(raw.steps ?? 10, "steps")))) };
    case "report": {
      const severity = typeof raw.severity === "string" ? raw.severity.toUpperCase() : "S3";
      return {
        action: "report",
        severity: (SEVERITIES.has(severity) ? severity : "S3") as "S1" | "S2" | "S3" | "S4",
        title: str(raw.title, "title", 200),
        detail: str(raw.detail, "detail"),
      };
    }
    case "done":
      return { action: "done", summary: str(raw.summary, "summary") };
    default:
      throw new Error(`unknown action ${JSON.stringify(name)}; use one of ${EXPLORER_ACTIONS.join(", ")}`);
  }
}

/** These are only issued from a fresh view: a plan never holds them, and none follows them. */
const STANDS_ALONE: ReadonlySet<string> = new Set(["done", "fuzz", "report"]);

/** The follow-up actions, up to the first one that does not parse or has to stand alone. */
function parseFollowUps(raw: unknown): ExplorerAction[] {
  const actions: ExplorerAction[] = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, MAX_FOLLOW_UPS) : []) {
    if (!item || typeof item !== "object") break;
    try {
      const action = parseAction(item as Record<string, unknown>);
      if (STANDS_ALONE.has(action.action)) break;
      actions.push(action);
    } catch {
      break;
    }
  }
  return actions;
}

/** Parse one explorer reply. Never throws; a bad reply is fed back to the explorer. */
export function parseExplorerDecision(text: string): ParseResult {
  const json = extractJsonObject(text);
  if (!json) return { ok: false, error: "reply had no JSON object" };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "reply was not an object" };
  const record = raw as Record<string, unknown>;
  try {
    const action = parseAction(record);
    const followUps = STANDS_ALONE.has(action.action) ? [] : parseFollowUps(record.then);
    const previous =
      record.previous === "as-expected" || record.previous === "surprising" ? record.previous : "n/a";
    return {
      ok: true,
      decision: {
        ...action,
        thought: optStr(record.thought, 600) ?? "",
        expect: optStr(record.expect, 600) ?? "",
        previous,
        surprise: optStr(record.surprise, 1_000),
        memory: optStr(record.memory, 2_000),
        ...(followUps.length > 0 ? { followUps } : {}),
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The ref an action targets, when it targets one element. */
export function actionRef(action: ExplorerAction): string | undefined {
  return action.action === "click" || action.action === "select" || action.action === "type" || action.action === "scroll"
    ? action.ref
    : undefined;
}

/**
 * Match an option by trimmed, case-insensitive text first, then by exact value.
 * A disabled option never matches: a real user cannot pick it.
 * The chaos driver reads the options in the page and matches here in Node, so
 * this function is the only matcher (#426 item 18).
 */
export function matchSelectOption(
  options: Array<{ text: string; value: string; disabled?: boolean }>,
  wanted: string,
): number {
  const target = wanted.trim().toLowerCase();
  const byText = options.findIndex((option) => !option.disabled && option.text.trim().toLowerCase() === target);
  if (byText >= 0) return byText;
  const byValue = options.findIndex((option) => !option.disabled && option.value === wanted);
  if (byValue >= 0 || wanted.length < SHOWN_OPTION_CHARS) return byValue;
  // The probe shows the first characters of a long option, with its spaces collapsed. Two that
  // start the same cannot be told apart, so neither is picked.
  const starts = (text: string): boolean => text.replace(/\s+/g, " ").trim().toLowerCase().startsWith(target);
  const matches = options.flatMap((option, index) => (!option.disabled && starts(option.text) ? [index] : []));
  return matches.length === 1 ? matches[0] : -1;
}

const SHOWN_OPTION_CHARS = 40;

/** The keys to type for a text: one per character, so an emoji stays whole (not two lone surrogates). */
export function textKeys(text: string): string[] {
  return text ? Array.from(text) : ["Backspace"];
}

/** The option list the explorer sees: the first `cap` options, and how many were left out. */
export function capOptions(options: readonly string[], cap = 12): string[] {
  return options.length > cap ? [...options.slice(0, cap), `(+${options.length - cap} more)`] : [...options];
}

/**
 * A WebDriver click that fails because a modal covers the target must not fall
 * back to a JS click: `el.click()` ignores the backdrop and clicks a control a
 * real user cannot reach. The driver hit-tests the target's center:
 * `modalOpen` means a modal covers that point, `targetInModal` means the
 * covering modal contains the target (a click inside that modal is fine).
 */
export function shouldBlockFallbackClick(state: { modalOpen: boolean; targetInModal: boolean }): boolean {
  return state.modalOpen && !state.targetInModal;
}

export function refWindow(value: string): number {
  const match = /^w(\d+)e\d+$/.exec(value);
  return match ? Number(match[1]) : 0;
}

/** A stable description of an element, so a replay can find it again. */
export type ElementTarget = Pick<UiElement, "window" | "region" | "role" | "label">;

export function targetOf(element: UiElement): ElementTarget {
  return { window: element.window, region: element.region, role: element.role, label: element.label };
}

/**
 * The step number that the checks and the fake answers go by. A replay keeps the
 * numbers of the run it repeats: by position, a shortened replay would check
 * after other actions than the run that found something.
 */
export function scheduledStep(recorded: ReadonlyArray<{ step: number }> | undefined, step: number): number {
  return recorded?.[step - 1]?.step ?? step;
}

/** The draw of step `at`, asked in rising order. A skipped step uses up its draw. */
export function drawAt(rng: () => number): (at: number) => number {
  let taken = 0;
  let value = 0;
  return (at) => {
    for (; taken < at; taken += 1) value = rng();
    return value;
  };
}

/**
 * Find the element a recorded decision targeted in a fresh observation. Refs
 * change between runs; window, role, and label usually do not. Prefer an exact
 * match, then the same label in the same window, then the one control that
 * differs only in its numbers (a date, a message count, a timer).
 */
export function resolveReplayRef(target: ElementTarget, shown: UiElement[]): string | undefined {
  // Two dialogs have the same close button; the one on top is the one a user can reach.
  const elements = [...shown].sort((a, b) => Number(a.behind ?? false) - Number(b.behind ?? false));
  const exact = elements.find(
    (element) =>
      element.window === target.window &&
      element.region === target.region &&
      element.role === target.role &&
      element.label === target.label,
  );
  if (exact) return exact.ref;
  const sameLabel = elements.find((element) => element.window === target.window && element.label === target.label);
  if (sameLabel) return sameLabel.ref;
  const shape = (label: string): string => label.replace(/\d+/g, "#");
  const alike = elements.filter(
    (element) => element.window === target.window && element.role === target.role && shape(element.label) === shape(target.label),
  );
  return alike.length === 1 ? alike[0].ref : undefined;
}

/**
 * What must hold before a follow-up action runs without a new reply: the last
 * step worked, nothing new broke, and the control is still the same one. Keys
 * also wait when a text field opened that the reply never saw: typing belongs
 * there, or would close it.
 */
export function followUpStillFits(
  action: ExplorerAction,
  planned: ElementTarget | undefined,
  elements: UiElement[],
  state: { failed: boolean; alarms: number; approvalOpened: boolean; newField?: boolean },
): boolean {
  if (state.failed || state.alarms > 0 || state.approvalOpened) return false;
  if (state.newField && (action.action === "type" || action.action === "send" || action.action === "key")) return false;
  const target = actionRef(action);
  if (!target) return true;
  const now = elements.find((element) => element.ref === target);
  return planned !== undefined && now?.role === planned.role && now.label === planned.label && !now.disabled;
}

/**
 * Most steps need no thinking: the model reads the view and picks. It thinks
 * at the start, when something odd happened, and once in a while to replan.
 */
export function needsThought(state: { call: number; surprising: boolean; failed: boolean; alarms: number }): boolean {
  return state.call === 0 || state.surprising || state.failed || state.alarms > 0 || state.call % 8 === 0;
}

/** Map an explorer key chord such as `Mod+Shift+P` to WebDriver key names. */
export function parseKeyChord(chord: string, platform: string = process.platform): string[] {
  const names: Record<string, string> = {
    mod: platform === "darwin" ? "Meta" : "Control",
    ctrl: "Control",
    control: "Control",
    cmd: "Meta",
    meta: "Meta",
    shift: "Shift",
    alt: "Alt",
    option: "Alt",
    esc: "Escape",
    escape: "Escape",
    enter: "Enter",
    return: "Enter",
    tab: "Tab",
    space: " ",
    backspace: "Backspace",
    delete: "Delete",
    up: "ArrowUp",
    down: "ArrowDown",
    left: "ArrowLeft",
    right: "ArrowRight",
    arrowup: "ArrowUp",
    arrowdown: "ArrowDown",
    arrowleft: "ArrowLeft",
    arrowright: "ArrowRight",
    home: "Home",
    end: "End",
    pageup: "PageUp",
    pagedown: "PageDown",
  };
  const parts = chord
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error("keys must name at least one key");
  return parts.map((part) => {
    const mapped = names[part.toLowerCase()];
    if (mapped) return mapped;
    if (/^f\d{1,2}$/i.test(part)) return part.toUpperCase();
    if (part.length === 1) return part.toLowerCase();
    throw new Error(`unknown key ${part}`);
  });
}

/** The number of a new window: the lowest free one, so the first extra window is always window 1, as the prompt says. */
export function freeWindowIndex(used: Iterable<number>): number {
  const taken = new Set(used);
  let index = 1;
  while (taken.has(index)) index += 1;
  return index;
}

/** The vault in few words: a folder with many notes is one entry. */
export function vaultSummary(files: string[], many = 6): string[] {
  const folderOf = (file: string): string => file.slice(0, file.lastIndexOf("/") + 1);
  const counts = new Map<string, number>();
  for (const file of files) counts.set(folderOf(file), (counts.get(folderOf(file)) ?? 0) + 1);
  const out: string[] = [];
  for (const file of [...files].sort((a, b) => a.localeCompare(b))) {
    const folder = folderOf(file);
    const count = counts.get(folder) ?? 0;
    const entry = folder && count > many ? `${folder} (${count} notes)` : file;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/** Render one observation as compact text for the explorer. */
export function formatObservation(observation: Observation): string {
  const lines: string[] = [];
  lines.push(
    `STEP ${observation.step} | steps left ${observation.budget.stepsLeft} | seconds left ${observation.budget.secondsLeft} | tokens left ${observation.budget.tokensLeft}`,
  );
  const chat = observation.chat;
  lines.push(
    `CHAT open=${chat.open} running=${chat.running} approvalOpen=${chat.approvalOpen}${chat.questionOpen ? " questionOpen=true" : ""} errorPanels=${chat.errorPanels} overflowX=${chat.overflowX}`,
  );
  if (chat.mode) lines.push(`MODE ${chat.mode}`);
  if (chat.composer) lines.push(`COMPOSER "${clip(chat.composer, 200)}"`);
  if (chat.status) lines.push(`STATUS "${clip(chat.status, 200)}"`);
  if (chat.messageCount !== undefined) lines.push(`MESSAGES ${chat.messageCount} (last ${chat.lastMessages.length} shown)`);
  for (const message of chat.lastMessages) lines.push(`  ${message.role}: ${clip(message.text, 500)}`);
  for (const row of chat.rows ?? []) lines.push(`  row: ${clip(row, 160)}`);
  if (observation.activeFile) lines.push(`ACTIVE FILE ${observation.activeFile}`);
  if (observation.vaultFiles.length > 0) lines.push(`VAULT ${clip(observation.vaultFiles.join(", "), 600)}`);
  if (observation.errors.length > 0) {
    lines.push("NEW ERRORS");
    for (const error of observation.errors.slice(0, 8)) lines.push(`  ! ${clip(error, 300)}`);
  }
  if (observation.signals.length > 0) {
    lines.push("SIGNALS");
    for (const signal of observation.signals) lines.push(`  * ${clip(signal, 300)}`);
  }
  if (observation.notTried && observation.notTried.length > 0) lines.push(`NOT TRIED YET ${clip(observation.notTried.join(", "), 700)}`);
  for (const window of observation.windows) {
    lines.push(`WINDOW ${window.index} "${clip(window.title, 80)}"${window.index === 0 ? " (main)" : ""}`);
    if (window.modalTitles.length > 0) lines.push(`  modals: ${window.modalTitles.map((t) => `"${clip(t, 80)}"`).join(", ")}`);
    if (window.notices.length > 0) lines.push(`  notices: ${window.notices.map((t) => `"${clip(t, 120)}"`).join(", ")}`);
    if (window.seen?.length) lines.push(`  came and went: ${window.seen.map((t) => `"${clip(t, 120)}"`).join(", ")}`);
    if (window.focus) lines.push(`  keyboard focus: ${clip(window.focus, 90)}`);
    let region = "";
    for (const element of window.elements) {
      if (element.region !== region) {
        region = element.region;
        lines.push(`  [${region}]`);
      }
      const flags = [
        element.untried ? "*" : "",
        element.behind ? "(behind the dialog)" : "",
        element.disabled ? "disabled" : "",
        element.checked === undefined ? "" : element.checked ? "on" : "off",
        element.value ? `value="${clip(element.value, 80)}"` : "",
        element.options && element.options.length > 0 ? `options=[${capOptions(element.options.map((option) => clip(option, 40))).join("|")}]` : "",
        element.hint ? `(${clip(element.hint, 110)})` : "",
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(`  ${element.ref} ${element.role} "${clip(element.label, 90)}"${flags ? ` ${flags}` : ""}`);
    }
    if (window.mcpRows && window.mcpRows.length > 0) lines.push(`  mcp rows: ${window.mcpRows.map((row) => `"${clip(row, 160)}"`).join(", ")}`);
    if (window.settingsNotes && window.settingsNotes.length > 0) lines.push(`  settings notes: ${window.settingsNotes.map((note) => `"${clip(note, 160)}"`).join(", ")}`);
    if (window.hidden > 0) lines.push(`  (+${window.hidden} more elements not shown; scroll or close overlays)`);
  }
  return lines.join("\n");
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export type StepRecord = {
  step: number;
  summary: string;
  outcome: string;
};

/** One user-impact scale for the explorer's reports and the miner's findings. */
export const SEVERITY_SCALE =
  "S1 data loss, a crash, a lost message, or a wrong approval result. S2 a stuck or broken control or feature. S3 wrong or confusing feedback. S4 cosmetic.";

export function explorerSystemPrompt(commands: string[]): string {
  return `You are an exploratory QA tester for "Agentic Chat", an Obsidian plugin that adds an AI chat pane with vault tools, slash commands, approvals, sessions, settings, and MCP.

You drive the real Obsidian app in a disposable test vault. Each turn you get a text view of every open window and you reply with exactly ONE JSON object: the next action. Your job is to find bugs a human tester would find: broken flows, wrong or missing feedback, errors, stuck states, lost data, confusing UI, layout breaks, and crashes. Be curious and adversarial, but act like a real user: open menus, try odd inputs, change settings, interrupt turns, switch sessions, reload the plugin, resize the window, use keyboard shortcuts, and combine features.

Reply format (JSON only, no prose):
{"thought": "<why, one or two sentences>", "previous": "as-expected" | "surprising" | "n/a", "surprise": "<only if surprising: what you saw versus what you expected>", "expect": "<what you expect after this action>", "memory": "<optional: notes to keep; replaces earlier memory; keep under 1500 chars>", "action": "<name>", ...action fields, "then": [{"action": "<name>", ...}, ...]}

"then" is optional: up to ${MAX_FOLLOW_UPS} more actions that run right after the first one, without another reply from you. Use it whenever you already know the next steps (open a tab, change two values, close it, check the chat), so the run covers more. The plan stops by itself, and you get a new view, when a step fails, an approval opens, a control is gone, or a check reports a problem. Refs keep their meaning while the control stays on the screen; do not plan a click on something that only appears later.

Actions:
- {"action":"click","ref":"w0e12"}                      click an element from the view
- {"action":"select","ref":"w0e5","option":"YOLO"}          choose an option in a dropdown (native <select>); click cannot open these
- {"action":"type","ref":"w0e3","text":"...","submit":false}  replace the text of an input, textarea, or editor; submit=true presses Enter after
- {"action":"key","keys":"Mod+P","window":0}           key chord in a window (Mod = Ctrl). Examples: Escape, Enter, Mod+Shift+P, ArrowDown
- {"action":"scroll","ref":"w0e5","dy":600}            scroll the element's scroll container
- {"action":"command","id":"agentic-chat:open-chat"}    run an Obsidian command by id
- {"action":"send","text":"...","wait":true}           type in the chat composer and send; wait=false returns at once so you can steer or queue; empty text is allowed
- {"action":"send","text":"...","stopAfter":3}         send, then press Stop after that many seconds (use this to stop a turn: your own next step is too slow)
- {"action":"wait","seconds":5}                        wait up to 30 s; while a turn runs, wait returns when the turn ends
- {"action":"resize","width":900,"height":700}         resize the main window (narrow widths test the mobile-like layout)
- {"action":"open_settings"}                           open the Agentic Chat settings (opens its own window)
- {"action":"close_window","window":1}                 close a non-main window, for example settings
- {"action":"reload_plugin"}                           disable and enable the plugin, like an update or restart
- {"action":"fuzz","steps":10}                         let a fast random user press the plugin's controls from here, up to ${MAX_FUZZ_STEPS} steps, with every automatic check on. Use it after you have built an unusual state: an open edit, a waiting approval, a stopped turn, many tabs
- {"action":"report","severity":"S2","title":"...","detail":"..."}  record a bug you are confident about, with what you did, saw, and expected; severity as below
- {"action":"done","summary":"..."}                    stop when you covered the charter or the budget is almost gone

Plugin commands you can run: ${commands.length > 0 ? commands.join(", ") : "(read them from the command palette)"}

How to report:
- Lead with what the user sees: the visible symptom first (what is on the screen or missing), then the steps, then the cause if you know it.
- Name the surface (composer, approvals, sessions, settings, commands, layout, and so on) in the title.
- Rank by user impact. ${SEVERITY_SCALE} Hunt first for what a user would notice in the first minute.

Rules:
- Use only refs from the CURRENT view.
- Controls marked * were not used yet in this run, and NOT TRIED YET lists commands and pages. Prefer them: a control you already used rarely shows a new bug.
- Automatic checks run after every step and appear under SIGNALS as "check:". They are already recorded; do not report them again. Look at what they cannot judge: wrong content, a missing or confusing answer, a state that does not match what you did.
- "came and went" lists notices and status texts that were on the screen between two views. Read it before you say that there was no feedback.
- Do not change the provider, model, base URL, or API key settings. The driver restores them and the run uses one fixed model.
- Do not quit Obsidian, open the developer tools, or leave the test vault.
- Chat prompts cost tokens. Prefer short prompts; use a long prompt only when you test large input on purpose.
- Approval modals appear for note writes. Decide like a user: sometimes allow, sometimes deny, sometimes ignore.
- When a step is surprising, say so in "previous" and "surprise". When you are confident it is a bug, use "report" on the next step.
- Do not repeat the same action more than three times in a row. Cover many different surfaces.
- When an action fails, read the error in HISTORY and try another way.`;
}

export type ExplorerPromptInput = {
  charter: string;
  memory: string;
  history: StepRecord[];
  observation: Observation;
  lastError?: string;
  /** Titles this run already reported, so a long run does not report them twice. */
  reported?: string[];
};

function reportedBlock(reported: string[] = []): string {
  const lines = reported.slice(-15).map((title) => `- ${title}`);
  return lines.length > 0 ? ["ALREADY REPORTED (do not repeat)", ...lines].join("\n") : "";
}

export function explorerUserPrompt(input: ExplorerPromptInput): string {
  const history =
    input.history.length > 0
      ? input.history.map((record) => `#${record.step} ${record.summary} -> ${record.outcome}`).join("\n")
      : "(none yet)";
  return [
    `CHARTER\n${input.charter.trim()}`,
    `MEMORY\n${input.memory.trim() || "(empty)"}`,
    `HISTORY (latest last)\n${history}`,
    reportedBlock(input.reported),
    input.lastError ? `YOUR LAST REPLY WAS REJECTED: ${input.lastError}. Reply with one valid JSON object.` : "",
    `CURRENT VIEW\n${formatObservation(input.observation)}`,
    "Reply with the next action as one JSON object.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** One-line summary of a decision for the explorer history and the action log. */
export function summarizeDecision(decision: ExplorerAction, elements: UiElement[] = []): string {
  const label = (target: string): string => {
    const element = elements.find((candidate) => candidate.ref === target);
    return element ? `${element.role} "${clip(element.label, 50)}" (${element.region}, w${element.window})` : target;
  };
  switch (decision.action) {
    case "click":
      return `click ${label(decision.ref)}`;
    case "select":
      return `select "${clip(decision.option, 80)}" in ${label(decision.ref)}`;
    case "type":
      return `type "${clip(decision.text, 80)}" into ${label(decision.ref)}${decision.submit ? " + Enter" : ""}`;
    case "key":
      return `key ${decision.keys}${decision.window ? ` in w${decision.window}` : ""}`;
    case "scroll":
      return `scroll ${label(decision.ref)} by ${decision.dy}`;
    case "command":
      return `command ${decision.id}`;
    case "send": {
      const attached = decision.attach ? " with @" + decision.attach : "";
      return `send "${clip(decision.text, 120)}"${attached}${decision.wait === false ? " (no wait)" : ""}`;
    }
    case "wait":
      return `wait ${decision.seconds}s`;
    case "resize":
      return `resize ${decision.width}x${decision.height}`;
    case "open_settings":
      return "open settings";
    case "close_window":
      return `close window ${decision.window}`;
    case "reload_plugin":
      return "reload plugin";
    case "fuzz":
      return `fuzz ${decision.steps} steps`;
    case "report":
      return `report ${decision.severity} "${clip(decision.title, 100)}"`;
    case "done":
      return `done: ${clip(decision.summary, 200)}`;
  }
}

export type SessionUsage = {
  tokens: number;
  cost: number;
  assistantMessages: number;
  models: string[];
};

/** Sum real usage from session JSONL text. Lines that do not parse are skipped. */
export function sumSessionUsage(jsonlTexts: string[]): SessionUsage {
  const usage: SessionUsage = { tokens: 0, cost: 0, assistantMessages: 0, models: [] };
  const models = new Set<string>();
  for (const text of jsonlTexts) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes('"assistant"')) continue;
      let entry: { type?: string; message?: { role?: string; model?: string; usage?: { totalTokens?: number; cost?: { total?: number } } } };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        continue;
      }
      const message = entry.message;
      if (entry.type !== "message" || message?.role !== "assistant") continue;
      usage.assistantMessages += 1;
      if (message.model) models.add(message.model);
      const tokens = message.usage?.totalTokens;
      if (typeof tokens === "number" && Number.isFinite(tokens)) usage.tokens += tokens;
      const cost = message.usage?.cost?.total;
      if (typeof cost === "number" && Number.isFinite(cost)) usage.cost += cost;
    }
  }
  usage.models = [...models].sort((a, b) => a.localeCompare(b));
  return usage;
}

/** Built-in charters. A charter file in the skill folder replaces them; `test/tooling/chaos-charters.test.ts` keeps `broad` equal to its file. */
export const BUILTIN_CHARTERS: Record<string, string> = {
  broad:
    "Explore the whole plugin like a curious new user on day one. This is a shallow pass over every surface, not a deep test of one.\n\nCover: the first-run and empty states (an empty chat, an empty session history), the chat composer, slash commands (type \"/\" and read the menu), @-mentions of notes, note reads and writes with approvals (allow some, deny some), an edit of an old message, session tabs and session history, every settings tab, the \"Send selection or note to chat\" command on selected editor text, the command palette (Mod+P, search \"Agentic\"), and a narrow window width.\n\nSpend at most a third of the steps on any one surface. Lead with what the user sees. Report every bug you are confident about. Send done when every surface has had a visit.",
};

export type LoopVerdict = { action: "run" } | { action: "warn"; message: string } | { action: "skip"; message: string };

/**
 * Detect an explorer that keeps retrying a failing action. Failures of the same
 * action can alternate with other steps, so a consecutive counter misses them.
 * Look at the recent window: warn at 3 failures, skip the action at 5.
 */
export function loopVerdict(summary: string, recent: StepRecord[], windowSize = 10): LoopVerdict {
  const failures = recent
    .slice(-windowSize)
    .filter((record) => record.summary === summary && record.outcome.startsWith("failed")).length;
  if (failures >= 5) {
    return { action: "skip", message: `skipped "${summary}": it failed ${failures} times in the last ${windowSize} steps; try a different surface` };
  }
  if (failures >= 3) {
    return { action: "warn", message: `"${summary}" failed ${failures} times recently; stop retrying it and explore another surface` };
  }
  // Successful repeats waste steps too: one action, or a pair, over and over (H3, H16).
  const tail = recent
    .slice(-7)
    .filter((record) => !record.outcome.startsWith("failed") && !record.summary.startsWith("wait"))
    .map((record) => record.summary);
  const repeated = tail.length >= 5 && !summary.startsWith("wait") && new Set([...tail, summary]).size <= 2;
  if (repeated && tail.length >= 7) return { action: "skip", message: `skipped "${summary}": you repeat the same one or two actions; try a different surface` };
  if (repeated) return { action: "warn", message: "you repeat the same one or two actions; move to another surface" };
  return { action: "run" };
}
