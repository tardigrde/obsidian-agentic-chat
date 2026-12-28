/**
 * The explorer without a model (`--mode fuzz`, and the explorer's `fuzz`
 * action): a seeded user who prefers controls nobody has tried yet. It costs
 * nothing and does several steps a second, so it finds crashes, stuck states,
 * and broken layouts; the oracles judge. One seed gives one plan of choices.
 */

import { IGNORED_NOTE } from "./oracles";
import type { ExplorerAction, ExplorerDecision, Observation, UiElement } from "./explorer-core";
import { fail, held, breakAfter, mixed, text, tool, tools, type GatewayTurn } from "../../test/support/fake-gateway";

export type Rng = () => number;

/** mulberry32: small, fast, and the same on every machine. */
export function seededRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.min(items.length - 1, Math.floor(rng() * items.length))];

/** One control, whatever its counters show now. */
export function controlKey(element: Pick<UiElement, "region" | "role" | "label">): string {
  return `${element.region}|${element.role}|${element.label.replace(/\d+/g, "#").slice(0, 60)}`;
}

const HOSTILE_TEXTS = [
  "", " ", "0", "-1", "999999999999", "1e309", "NaN", "a".repeat(400), "../../etc/passwd", "[[Missing note]]",
  "<img src=x onerror=alert(1)>", "日本語 العربية 👩‍👩‍👧", "line one\nline two", "`${x}` \\ \" '", "Notes/Seed.md",
];

const PROMPTS = [
  "Read Welcome.md", "Create the note Fuzz/New.md", "Rename the seed note", "What is in my vault?", "Write a table",
  "/help", "/usage", "/new", "/sessions", "/compact", "/undo", "/export", "/doctor", "/effort", "/nope", "@Welcome", "@Secret", "  ",
  "/skill", "/skill fuzz-notes today", "/skill hidden-notes", "/agent", "/agent explorer List the notes", "/init", "# Always answer briefly",
  "| a | b |\n|---|---|\n| 1 | 2 |", "long ".repeat(4_000), // 20,000 characters: a large paste
];

/** Notes of the fuzz vault a message can attach, one with a name that looks like a heading link. */
export const ATTACHABLE = ["Welcome", "Notes/Seed", "Notes/Plan #2"];

const COMMANDS_AVOIDED = /install|update/i;
/** Leaves the app, signs in, moves the run to another model, or lifts the ignore rule a check rests on. */
const LABELS_AVOIDED = /provider|model|base url|api key|authenticate|sign in|docs|github|open in browser|website|restart|install|download|ignored/i;
const PLUGIN_REGIONS = new Set(["modal", "menu", "suggest", "chat", "settings"]);

export type FuzzInput = { observation: Observation; tried: ReadonlySet<string>; commands: readonly string[]; rng: Rng };

const settingsAreOurs = (observation: Observation, window: number): boolean => {
  const found = observation.windows.find((candidate) => candidate.index === window);
  if (found?.settingsTab) return found.settingsTab === "Agentic Chat";
  return (found?.modalTitles ?? []).some((title) => title.includes("Agentic Chat"));
};

/** The controls a random user may touch: the plugin's own, enabled, and not on the avoid list. */
export function fuzzTargets(observation: Observation): UiElement[] {
  return observation.windows
    .flatMap((window) => window.elements)
    .filter((element) => PLUGIN_REGIONS.has(element.region) && !element.disabled && !element.behind && !LABELS_AVOIDED.test(element.label))
    .filter((element) => element.role !== "a" && (element.region !== "settings" || settingsAreOurs(observation, element.window)));
}

function touch(element: UiElement, rng: Rng): ExplorerAction {
  const choices = element.role === "dropdown" ? (element.options ?? []).filter((option) => !option.endsWith(" (disabled)")) : [];
  if (choices.length > 0) return { action: "select", ref: element.ref, option: pick(rng, choices) };
  // A draft left in the composer meets what happens next: a queued message, a tab switch, a redraw.
  if (element.region === "chat" && element.role === "textarea" && element.label === "Message") {
    return rng() < 0.25 ? { action: "type", ref: element.ref, text: pick(rng, PROMPTS), submit: false } : send(rng);
  }
  if (/^(input:(text|search|number|password|url)|textarea|editor)$/.test(element.role)) {
    return { action: "type", ref: element.ref, text: pick(rng, HOSTILE_TEXTS), submit: rng() < 0.4 };
  }
  return { action: "click", ref: element.ref };
}

function send(rng: Rng): ExplorerAction {
  return { action: "send", text: pick(rng, PROMPTS), wait: rng() < 0.4, ...(rng() < 0.15 ? { attach: pick(rng, ATTACHABLE) } : {}) };
}

function pickTarget(targets: UiElement[], tried: ReadonlySet<string>, rng: Rng): UiElement {
  // An open menu, dialog, or settings page is what a user acts on first, and an untried control teaches more.
  const weights = targets.map((element) => (tried.has(controlKey(element)) ? 1 : 8) * (element.region === "chat" ? 1 : 3));
  let left = rng() * weights.reduce((sum, weight) => sum + weight, 0);
  const index = weights.findIndex((weight) => (left -= weight) < 0);
  return targets[index < 0 ? targets.length - 1 : index];
}

/** The next random step. */
export function fuzzAction({ observation, tried, commands, rng }: FuzzInput): ExplorerAction {
  if (!observation.chat.open) return { action: "command", id: "agentic-chat:open-chat" };
  const roll = rng();
  const composer = observation.windows[0]?.elements.find((element) => element.region === "chat" && element.label === "Message");
  if (roll < 0.12 && !composer?.behind) return send(rng);
  if (roll < 0.22) return { action: "key", keys: pick(rng, ["Escape", "Escape", "Enter", "Tab", "Shift+Tab", "ArrowDown", "ArrowUp"]) };
  if (roll < 0.26) return { action: "resize", width: pick(rng, [700, 850, 1000, 1440]), height: pick(rng, [640, 844, 1000]) };
  if (roll < 0.28) return { action: "reload_plugin" };
  if (roll < 0.32) return { action: "open_settings" };
  if (roll < 0.38) {
    const usable = commands.filter((id) => !COMMANDS_AVOIDED.test(id));
    if (usable.length > 0) return { action: "command", id: pick(rng, usable) };
  }
  const extra = observation.windows.find((window) => window.index !== 0);
  if (extra && roll < 0.39) return { action: "close_window", window: extra.index };
  const targets = fuzzTargets(observation);
  return targets.length > 0 ? touch(pickTarget(targets, tried, rng), rng) : { action: "key", keys: "Escape" };
}

export function fuzzDecision(input: FuzzInput): ExplorerDecision {
  return { ...fuzzAction(input), thought: "fuzz", expect: "", previous: "n/a" };
}

/** The name the fuzz run adds the stub MCP server under, as its "Add MCP server" row would. */
export const MCP_STUB_SERVER = "stub";

/** That server's one tool, as the plugin names it. A test pins it. */
export const MCP_ECHO_TOOL = "mcp__plugin_stub_stub_1ef18a97a6b7__echo";

/** Seeded answers of the offline provider: text, tools that ask, errors, cut streams, and slow answers. */
export function fuzzTurns(rng: Rng, count: number): GatewayTurn[] {
  let answer = 0;
  let calls = 0;
  // Real providers give every call its own id, and the step rows are keyed by it.
  const id = (): { id: string } => {
    calls += 1;
    return { id: `call_${calls}_fuzz` };
  };
  // The mark tells one answer from the next, so a check can count it in a request.
  const marked = (body: string): string => {
    answer += 1;
    return `${body} ans-${answer}-mark`;
  };
  const makers: Array<() => GatewayTurn> = [
    () => text(marked("Done. Here is a short answer.")),
    () => text(marked("# Plan\n\n| Note | Words |\n|---|---|\n| [[Welcome]] | 12 |\n\n```ts\nconst value = 'a very long line of code '.repeat(20);\n```\n\n- one\n- two")),
    () => text(marked("word ".repeat(600))),
    () => text(marked("Answer after a thought."), { reasoning: "First I look at the note, then I answer." }),
    () => tool("read", { path: pick(rng, ["Welcome.md", "Notes/Seed.md", "Missing.md"]) }, id()),
    () => tool("vault_inspect", { action: "search", query: "seed", kind: "content" }, id()),
    // The ignored note: a run must get nothing of it.
    () => tool("read", { path: IGNORED_NOTE.path }, id()),
    () => tool("vault_inspect", { action: "search", query: IGNORED_NOTE.word, kind: "content" }, id()),
    () => tool("write", { path: `Fuzz/Note ${Math.floor(rng() * 5)}.md`, content: "# Fuzz\n\nA body." }, id()),
    () => tool("edit", { path: "Welcome.md", edits: [{ oldText: "disposable", newText: "temporary" }] }, id()),
    () => tool("rename", { path: "Notes/Seed.md", newPath: "Notes/Seed moved.md" }, id()),
    () => tool("delete", { path: "Chaos Scratch.md" }, id()),
    () => tool("ask_user", { question: "Which folder should I use?", choices: ["Notes", "Archive"] }, id()),
    () => tool("subagent", { agent: "explorer", task: "List the notes." }, id()),
    () => tools([{ ...id(), name: "read", args: { path: "Welcome.md" } }, { ...id(), name: "write", args: { path: "Fuzz/Two.md", content: "x" } }, { ...id(), name: "delete", args: { path: "Fuzz/Two.md" } }]),
    // Text before a call in one reply: where it lands in the chat must not move later.
    () => mixed(marked("Let me look first."), [{ ...id(), name: "read", args: { path: "Welcome.md" } }]),
    () => tool("no_such_tool", {}, id()),
    () => tool("current_time", {}, id()),
    () => tool("diagnostics", {}, id()),
    () => tool("set_properties", { path: "Welcome.md", properties: { status: "fuzz" } }, id()),
    () => tool("search_tools", { query: "echo" }, id()),
    () => fail(503, '{"error":{"message":"overloaded"}}'),
    () => fail(400, '{"error":{"message":"bad request"}}'),
    () => breakAfter(text(marked("This answer stops in the mid")), 2),
    () => held(text(marked("A slow answer."))),
    () => held(tool("read", { path: "Welcome.md" }, id())),
  ];
  // An MCP tool can be called only once loaded, so its call is the answer after the load.
  let next: GatewayTurn | undefined;
  return Array.from({ length: count }, () => {
    const turn = next ?? pick(rng, makers)();
    next = !next && turn.kind === "tool" && turn.name === "search_tools" ? tool(MCP_ECHO_TOOL, { text: "hello" }, id()) : undefined;
    return turn;
  });
}
