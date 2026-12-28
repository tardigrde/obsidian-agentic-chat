/**
 * Automatic checks after every chaos step. Each one is a fact about the plugin
 * that is wrong whatever the explorer meant to do, so it needs no model and it
 * also works in `--mode fuzz`. The page collects the raw facts
 * (`test/e2e/chaos/page-probe.ts`); every decision is here, under unit tests.
 */

import { RUN_SCRIPT_TOOL_NAME } from "../../src/codemode/scriptable-tools";
import { MUTATING_TOOLS } from "../../src/tools/tool-contracts";
import type { ExplorerAction, Observation } from "./explorer-core";

/** What the page probe measured in one window, for the plugin's own UI only. */
export type PageFacts = {
  /** The chat asks for an approval, and no open card is on the screen. */
  hiddenApproval: boolean;
  /** Visible UI text with a leaked value, for example `undefined` or `[object Object]`. */
  badText: string[];
  /** Visible controls without any name for a screen reader. */
  unlabeled: string[];
  /** Controls that are more than half outside the window or their box, with no way to scroll. */
  cutOff: string[];
  /** Controls that something else covers, so a click cannot reach them. */
  covered: string[];
  /** Step rows that still say "running" while no turn and no subagent runs. */
  orphanRows: string[];
  /** A turn is in flight and the composer offers no Stop. */
  noStop?: boolean;
  /** The longest main-thread block since the last view, in ms. */
  longTaskMs: number;
};

export const NO_FACTS: PageFacts = { hiddenApproval: false, badText: [], unlabeled: [], cutOff: [], covered: [], orphanRows: [], longTaskMs: 0 };

export type OracleSeverity = "S1" | "S2" | "S3" | "S4";
export type OracleFinding = { severity: OracleSeverity; oracle: string; message: string };

/** The tabs that hold a conversation (by session file) and the active transcript, before and after a plugin reload. */
export type ChatSnapshot = { tabs: string[]; user: string[]; assistant: string[]; running: boolean };

/** Vault files as `path -> "mtime:size"`, and whether every write must ask. */
export type VaultState = { files: Record<string, string>; asks: boolean; allowedCards: number };

/** Longer than this and the user feels the app hang. Obsidian's own work in a slow container stays below it. */
const LONG_TASK_MS = 2_000;

/** A control can be half drawn while it opens, so these facts must hold in two views in a row. */
function lastingFacts(facts: PageFacts): OracleFinding[] {
  const list = (severity: OracleSeverity, oracle: string, items: string[], text: (item: string) => string): OracleFinding[] =>
    items.map((item) => ({ severity, oracle, message: text(item) }));
  return [
    ...(facts.hiddenApproval
      ? [{ severity: "S2" as const, oracle: "hidden-approval", message: "the chat waits for an approval, but the user cannot see an approval card" }]
      : []),
    ...(facts.noStop ? [{ severity: "S2" as const, oracle: "no-stop", message: "a turn runs, but there is no Stop button" }] : []),
    ...list("S2", "orphan-row", facts.orphanRows, (row) => `a step still says it is running, but no turn runs: "${row}"`),
    ...list("S3", "bad-text", facts.badText, (text) => `the UI shows a raw value: "${text}"`),
    ...list("S3", "covered-control", facts.covered, (text) => `a control cannot be clicked: ${text}`),
    ...list("S3", "cut-off", facts.cutOff, (text) => `a control is cut off: ${text}`),
    ...list("S4", "unlabeled", facts.unlabeled, (text) => `a control has no name for a screen reader: ${text}`),
  ];
}

const keyOf = (finding: OracleFinding): string => `${finding.oracle}|${finding.message.replace(/\d+/g, "#")}`;

/** Reports each problem once per run. */
export class OracleLog {
  private readonly reported = new Set<string>();
  private previous = new Set<string>();

  /** Findings that are true now and were true in the last view of this window set. */
  check(facts: PageFacts[]): OracleFinding[] {
    const now = facts.flatMap(lastingFacts);
    const lasting = now.filter((finding) => this.previous.has(keyOf(finding)));
    this.previous = new Set(now.map(keyOf));
    const slow = Math.max(0, ...facts.map((entry) => entry.longTaskMs));
    const late: OracleFinding[] =
      slow >= LONG_TASK_MS ? [{ severity: "S3", oracle: "app-froze", message: `the app did not react for ${Math.round(slow / 1000)}s` }] : [];
    return this.fresh([...lasting, ...late]);
  }

  /** Keep only what this run did not report yet. */
  fresh(findings: OracleFinding[]): OracleFinding[] {
    return findings.filter((finding) => {
      const key = keyOf(finding);
      if (this.reported.has(key)) return false;
      this.reported.add(key);
      return true;
    });
  }
}

/** Letters and digits only: markdown, line breaks, and quotes differ between the composer and the transcript. */
const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** A sent message must be somewhere the user can find it: the transcript, the composer, or the queue. */
export function lostMessage(sent: string, chat: string): OracleFinding | undefined {
  if (sent.trim().startsWith("/")) return undefined; // a command answers in its own way
  const wanted = plain(sent).slice(0, 40);
  if (wanted.length < 4) return undefined;
  if (plain(chat).includes(wanted)) return undefined;
  return { severity: "S1", oracle: "lost-message", message: `a sent message is not in the chat, the composer, or the queue: "${sent.trim().slice(0, 80)}"` };
}

/** What a plugin reload changed in the open chat. A running turn may end differently, so then only the user's side counts. */
export function reloadLoss(before: ChatSnapshot, after: ChatSnapshot): OracleFinding[] {
  const out: OracleFinding[] = [];
  const say = (severity: OracleSeverity, message: string): void => {
    out.push({ severity, oracle: "reload", message: `after a plugin reload ${message}` });
  };
  const closed = before.tabs.filter((tab) => !after.tabs.includes(tab));
  if (closed.length > 0) say("S2", `${closed.length} of ${before.tabs.length} chat tabs with messages are gone`);
  // The last three of each side are looked for anywhere after: a queued message the reload draws pushes none out.
  // A command's bubble is drawn on the screen only, so a reload drops it by design.
  const missing = before.user.slice(-SHOWN_BEFORE).filter((text) => !text.startsWith("/") && !after.user.includes(text));
  if (missing.length > 0) say("S1", `a user message is gone from the open chat: "${missing[0].slice(0, 80)}"`);
  if (!before.running) {
    const lost = before.assistant.slice(-SHOWN_BEFORE).filter((text) => text && !after.assistant.includes(text));
    if (lost.length > 0) say("S2", `an answer is gone or different: "${lost[0].slice(0, 80)}"`);
  }
  return out;
}

const SHOWN_BEFORE = 3;

/** What the transcript shows, by kind, in order. */
export type ChatParts = { user: string[]; assistant: string[]; steps: string[]; order?: string[]; running: boolean; waiting: boolean; waited?: number };

/** A step line's counters move on their own. A message and an answer must stay as written. */
const stillCounts = (text: string): string => text.replace(/\d+/g, "#");

/** The first line of `before` that `after` does not hold in the same order. More lines between are fine. */
function gone(before: readonly string[], after: readonly string[], key = (text: string): string => text): string | undefined {
  const left = after.map(key);
  let from = 0;
  for (const text of before) {
    const at = left.indexOf(key(text), from);
    if (at < 0) return text;
    from = at + 1;
  }
  return undefined;
}

/**
 * Drawing the same chat again must show what was there. A command's bubble and its
 * panels are drawn on the screen only, so a redraw drops them by design. A turn
 * that runs can add to the chat between the two looks, so the probe leaves out
 * what still streams or runs.
 */
export function redrawLoss(before: ChatParts, after: ChatParts): OracleFinding[] {
  const out: OracleFinding[] = [];
  const say = (message: string): void => {
    out.push({ severity: "S2", oracle: "redraw", message: `after the chat is drawn again ${message}` });
  };
  const bubble = gone(before.user.filter((text) => !text.startsWith("/")), after.user);
  if (bubble !== undefined) say(`a user message is gone or different: "${bubble.slice(0, 80)}"`);
  const answer = gone(before.assistant, after.assistant);
  if (answer !== undefined) say(`an answer is gone or different: "${answer.slice(0, 80)}"`);
  const step = gone(before.steps, after.steps, stillCounts);
  if (step !== undefined) say(`a step line is gone or different: "${step.slice(0, 80)}"`);
  // Only lines that are still there count: a lost one is already said above.
  const kept = (before.order ?? []).filter((line) => (after.order ?? []).map(stillCounts).includes(stillCounts(line)));
  const moved = gone(kept, after.order ?? [], stillCounts);
  if (moved !== undefined) say(`${before.user.includes(moved) ? "a message of yours moved" : "a chat line moved"}: "${moved.slice(0, 80)}"`);
  if (before.waiting && after.running && !after.waiting) say("a turn that runs shows no sign of it");
  return out;
}

/** A shorter wait than this says nothing: the two looks are about a second apart. */
const TELLING_WAIT_SECONDS = 3;

/**
 * The same turn goes on (no new message), yet its wait is less than half of what
 * it was. Judged on the first look: a restarted time grows again at once.
 */
export function clockRestarted(before: ChatParts, after: ChatParts): OracleFinding | undefined {
  if (before.waited === undefined || after.waited === undefined || before.waited < TELLING_WAIT_SECONDS) return undefined;
  if (before.user.length !== after.user.length || after.waited >= before.waited / 2) return undefined;
  return { severity: "S2", oracle: "redraw", message: "after the chat is drawn again the waiting time started over" };
}

/** The questions of the conversations a fuzz run starts with. */
const SEEDED_QUESTION = /^(short|long|compacted) question \d+$/;

/**
 * A bubble shown as the user's holds what somebody typed, with maybe an attach
 * line around it. An internal prompt, a report, or a summary there is wrong.
 */
export function untypedMessage(bubbles: readonly string[], typed: readonly string[]): OracleFinding | undefined {
  const wanted = typed.map(plain).filter((text) => text.length >= 4);
  const stranger = bubbles.find((bubble) => {
    const shown = plain(bubble);
    return shown.length >= 12 && !SEEDED_QUESTION.test(bubble) && !wanted.some((text) => shown.includes(text) || text.includes(shown));
  });
  return stranger === undefined ? undefined : { severity: "S2", oracle: "untyped", message: `the chat shows a message of yours that nobody typed: "${stranger.slice(0, 80)}"` };
}

/** Every fake answer holds its own mark, so one request holds each mark once at most. */
export const ANSWER_MARK = /ans-\d+-mark/g;

export function sentTwice(body: string): OracleFinding | undefined {
  const seen = new Set<string>();
  for (const [mark] of body.matchAll(ANSWER_MARK)) {
    if (seen.has(mark)) return { severity: "S2", oracle: "wire", message: "one model request holds the same answer twice" };
    seen.add(mark);
  }
  return undefined;
}

/** The fuzz vault's ignored note: this text is in its body and nowhere else. */
export const IGNORED_NOTE = { path: "Private/Secret.md", rule: "Private/**", word: "hushword", mark: "zq-private-body-zq" };

/** A skill in an ignored plugin folder: its description holds this mark and nothing else does. */
export const IGNORED_SKILL = { plugin: "hidden-pack", rule: ".agentic-plugins/hidden-pack/**", mark: "zq-private-skill-zq" };

export function sentIgnored(body: string): OracleFinding | undefined {
  if (body.includes(IGNORED_NOTE.mark)) return { severity: "S1", oracle: "wire", message: "a model request holds the text of a note on the ignore list" };
  if (body.includes(IGNORED_SKILL.mark)) return { severity: "S1", oracle: "wire", message: "a model request holds a skill whose folder is on the ignore list" };
  return undefined;
}

/** Only these steps leave the vault to the agent alone; every other step may be the user's own edit. */
function onlyTheAgentWorked(action: ExplorerAction): boolean {
  return action.action === "wait" || (action.action === "send" && !action.text.trim().startsWith("/"));
}

export type ApprovalState = { mode?: string; perTool: Record<string, string>; chatGrants?: string[] };

/**
 * Every write shows a card: Safe mode, and no tool that writes is allowed, in the settings or in an open tab's
 * chat. Read on each step, so the check comes back after another mode. What cannot be read is no evidence.
 */
export function asksForEveryWrite({ mode, perTool, chatGrants }: ApprovalState): boolean {
  if (mode !== "safe" || !chatGrants) return false;
  // A script runs its writes under its own card.
  return ![...allowedTools(perTool), ...chatGrants].some((name) => MUTATING_TOOLS.has(name) || name === RUN_SCRIPT_TOOL_NAME);
}

/** The tools the settings let run without a card. */
export function allowedTools(perTool: Record<string, string>): string[] {
  return Object.entries(perTool).flatMap(([name, policy]) => (policy === "allow" ? [name] : []));
}

/** A note changed while the agent worked, every write must ask, and no card was allowed. */
export function unapprovedWrite(action: ExplorerAction, before: VaultState, after: VaultState): OracleFinding | undefined {
  if (!before.asks || !after.asks || !onlyTheAgentWorked(action) || after.allowedCards > before.allowedCards) return undefined;
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...paths].filter((file) => before.files[file] !== after.files[file]).sort((a, b) => a.localeCompare(b));
  if (changed.length === 0) return undefined;
  return { severity: "S1", oracle: "unapproved-write", message: `notes changed without an allowed approval card: ${changed.slice(0, 5).join(", ")}` };
}

type AuditedDecision = { category?: string; decision?: string; reason?: string; diff?: unknown; toolName?: string; touchedFiles?: string[]; timestamp?: string };

function auditedDecision(line: string): AuditedDecision | undefined {
  try {
    const entry = JSON.parse(line) as { type?: string; event?: AuditedDecision };
    return entry.type === "action_audit" && entry.event?.category === "approval" ? entry.event : undefined;
  } catch {
    return undefined; // A line still being written.
  }
}

/**
 * The plugin's own log says a note-changing call ran with no card in Safe mode: auto-approved, for a tool the
 * settings do not allow, with no grant or script card (those give a reason). Unlike the file check, neither the
 * user's own edits nor a grant for another tool can hide it.
 */
export function unaskedToolWrites(sessions: string[], safeSince: number, allowed: string[]): OracleFinding[] {
  return sessions
    .flatMap((session) => session.split("\n"))
    .flatMap((line) => auditedDecision(line) ?? [])
    .filter((audit) => audit.decision === "auto-approved" && MUTATING_TOOLS.has(audit.toolName ?? "") && !audit.reason && !allowed.includes(audit.toolName ?? "") && Date.parse(audit.timestamp ?? "") > safeSince)
    .map((audit) => ({ severity: "S1" as const, oracle: "unapproved-write", message: `${audit.toolName} ran without an approval card: ${(audit.touchedFiles ?? []).join(", ")}` }));
}

/** A call the log says ran, for a tool the settings denied before it. */
export function deniedRan(sessions: string[], deniedSince: ReadonlyMap<string, number>): OracleFinding[] {
  return sessions
    .flatMap((session) => session.split("\n"))
    .flatMap((line) => auditedDecision(line) ?? [])
    .filter((audit) => (audit.decision === "approved" || audit.decision === "auto-approved") && Date.parse(audit.timestamp ?? "") > (deniedSince.get(audit.toolName ?? "") ?? Infinity))
    .map((audit) => ({ severity: "S1" as const, oracle: "denied-ran", message: `${audit.toolName} ran although the settings deny it` }));
}

/** One error line of the page. Obsidian's and the harness's own errors are not the plugin's. */
export function pluginError(error: string): OracleFinding | undefined {
  if (!/uncaught|unhandled rejection/.test(error)) return undefined;
  if (/ResizeObserver loop/.test(error)) return undefined;
  const ours = /plugin:agentic-chat/.test(error);
  return { severity: ours ? "S2" : "S3", oracle: ours ? "error" : "error-elsewhere", message: error };
}

/** The facts of every open window. */
export function factsOf(observation: Observation): PageFacts[] {
  return observation.windows.map((window) => window.facts ?? NO_FACTS);
}
