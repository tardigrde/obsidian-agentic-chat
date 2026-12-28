import { describe, expect, it, vi } from "vitest";
import { chatParts, chatSnapshot } from "../e2e/chaos/page-probe";
import type { ExplorerAction } from "../../scripts/chaos/explorer-core";
import {
  lostMessage,
  NO_FACTS,
  OracleLog,
  pluginError,
  redrawLoss,
  clockRestarted,
  reloadLoss,
  IGNORED_NOTE,
  sentIgnored,
  sentTwice,
  type ChatParts,
  unapprovedWrite,
  asksForEveryWrite,
  unaskedToolWrites,
  type ChatSnapshot,
  type VaultState,
} from "../../scripts/chaos/oracles";

it("reads a turn with a queued message as still running, as the step checks do", () => {
  const send = { getAttribute: () => "queue" };
  const view = { classList: { contains: () => false }, querySelector: () => send, querySelectorAll: () => [] };
  vi.stubGlobal("document", { querySelector: () => view });
  expect(chatSnapshot().running).toBe(true);
  vi.unstubAllGlobals();
});

it("leaves out the step of a child that still runs: its row grows between two looks", () => {
  // `time` is the step's clock: a chat drawn from its history has none.
  const row = (text: string, running: boolean, time = "") => ({
    classList: { contains: (name: string) => running && name === "is-child-running" },
    cloneNode: () => {
      let clock = time;
      return {
        get textContent() {
          return `${text}${clock}`;
        },
        querySelectorAll: () => [{ remove: () => (clock = "") }],
      };
    },
  });
  const view = {
    classList: { contains: () => false },
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector === '[data-ac="step"]' ? [row("Read a.md", false, "7ms"), row("Subagent reading", true), row("", false, "1s")] : []),
  };
  vi.stubGlobal("document", { querySelector: () => view });
  expect(chatParts().steps).toEqual(["Read a.md"]);
  vi.unstubAllGlobals();
});

it("leaves out what still streams or runs, and reads how long the turn has waited", () => {
  const text = (body: string, streaming: boolean) => ({
    textContent: body,
    classList: { contains: (name: string) => streaming && name === "is-streaming" },
    getAttribute: () => null,
    cloneNode: () => ({ textContent: body, querySelectorAll: () => [] }),
  });
  const step = (body: string, state: string) => ({
    classList: { contains: () => false },
    getAttribute: () => state,
    cloneNode: () => ({ textContent: body, querySelectorAll: () => [] }),
  });
  const view = {
    classList: { contains: () => true },
    querySelector: (selector: string) => (selector.includes("activity-time") ? { textContent: "1m 5s" } : null),
    querySelectorAll: (selector: string) => {
      if (selector.includes("assistant-text")) return [text("Done.", false), text("Do", true)];
      return selector.includes("step") ? [step("Read a.md", "done"), step("Write b.md", "running")] : [];
    },
  };
  vi.stubGlobal("document", { querySelector: () => view });
  expect(chatParts()).toMatchObject({ assistant: ["Done."], steps: ["Read a.md"], waited: 65 });
  vi.unstubAllGlobals();
});

it("sees no sign of a turn where there is no chat view", () => {
  vi.stubGlobal("document", { querySelector: () => null });
  expect(chatParts()).toMatchObject({ running: false, waiting: false });
  vi.unstubAllGlobals();
});

const oracles = (log: OracleLog, ...views: Array<Partial<typeof NO_FACTS>>): string[][] =>
  views.map((view) => log.check([{ ...NO_FACTS, ...view }]).map((finding) => finding.oracle));

describe("chaos page checks", () => {
  it("reports a state only when two views in a row show it", () => {
    expect(oracles(new OracleLog(), { hiddenApproval: true }, {}, { hiddenApproval: true })).toEqual([[], [], []]);
    expect(oracles(new OracleLog(), { hiddenApproval: true }, { hiddenApproval: true })).toEqual([[], ["hidden-approval"]]);
  });

  it("reports each problem once per run, whatever its counters show", () => {
    const row = (seconds: number): Partial<typeof NO_FACTS> => ({ orphanRows: [`Read Welcome ${seconds}s`] });
    expect(oracles(new OracleLog(), row(1), row(2), row(3), {}, row(4), row(5))).toEqual([[], ["orphan-row"], [], [], [], []]);
  });

  it("covers every fact the page collects", () => {
    const facts = { hiddenApproval: true, badText: ["undefined"], unlabeled: ["a"], cutOff: ["b"], covered: ["c"], orphanRows: ["d"], noStop: true, longTaskMs: 3_000 };
    const [first, second] = oracles(new OracleLog(), facts, facts);
    expect([...first, ...second].sort()).toEqual(["app-froze", "bad-text", "covered-control", "cut-off", "hidden-approval", "no-stop", "orphan-row", "unlabeled"]);
  });

  it("does not call a short block a freeze", () => {
    expect(oracles(new OracleLog(), { longTaskMs: 1_500 })).toEqual([[]]);
  });
});

describe("chaos lost message check", () => {
  it("finds a sent message through markdown and line breaks", () => {
    expect(lostMessage("| a **bold** |\nnext line", "You: a bold next line. Answer")).toBeUndefined();
  });

  it("reports a message that is nowhere, and ignores commands and near-empty texts", () => {
    expect(lostMessage("Create the note", "New chat")).toMatchObject({ severity: "S1", oracle: "lost-message" });
    expect(lostMessage("/undo", "New chat")).toBeUndefined();
    expect(lostMessage(" ? ", "New chat")).toBeUndefined();
  });
});

describe("chaos reload check", () => {
  const chat = (patch: Partial<ChatSnapshot> = {}): ChatSnapshot => ({ tabs: ["a.jsonl", "b.jsonl"], user: ["hi"], assistant: ["hello"], running: false, ...patch });

  it("passes when the chat comes back", () => {
    expect(reloadLoss(chat(), chat({ tabs: ["b.jsonl", "a.jsonl", "c.jsonl"] }))).toEqual([]);
  });

  it("names a lost tab, a lost question, and a lost answer", () => {
    const lost = reloadLoss(chat(), chat({ tabs: ["a.jsonl"], user: [], assistant: ["other"] }));
    expect(lost.map((finding) => finding.severity)).toEqual(["S2", "S1", "S2"]);
  });

  it("does not count a message as gone because the reload drew a queued one after it", () => {
    const snapshot = (user: string[]) => ({ user, assistant: [], tabs: [], running: true });
    expect(reloadLoss(snapshot(["one", "two", "three"]), snapshot(["one", "two", "three", "queued"]))).toEqual([]);
    // Only the last three count: the start of a long chat may not be drawn again.
    expect(reloadLoss(snapshot(["zero", "one", "two", "three"]), snapshot(["one", "two", "three"]))).toEqual([]);
    expect(reloadLoss(snapshot(["one", "two", "three"]), snapshot(["one", "three"]))).toMatchObject([{ severity: "S1" }]);
  });

  it("does not expect a command's bubble, which only the screen ever held", () => {
    expect(reloadLoss(chat({ user: ["hi", "/compact"] }), chat({ user: ["hi"] }))).toEqual([]);
    expect(reloadLoss(chat({ user: ["/compact", "hi"] }), chat({ user: [] }))).toHaveLength(1);
  });

  it("does not expect the answer of a turn that was still running", () => {
    expect(reloadLoss(chat({ running: true }), chat({ assistant: [] }))).toEqual([]);
  });
});

describe("chaos approval check", () => {
  it("expects a card again as soon as nothing allows a write any more", () => {
    const safe = { mode: "safe", perTool: {}, chatGrants: [] as string[] };
    expect(asksForEveryWrite(safe)).toBe(true);
    expect(asksForEveryWrite({ ...safe, mode: "yolo" })).toBe(false);
    expect(asksForEveryWrite({ ...safe, mode: "auto" })).toBe(false);
    expect(asksForEveryWrite({ ...safe, perTool: { write: "allow" } })).toBe(false);
    expect(asksForEveryWrite({ ...safe, perTool: { write: "deny", edit: "ask" } })).toBe(true);
    expect(asksForEveryWrite({ ...safe, chatGrants: ["write"] })).toBe(false);
    expect(asksForEveryWrite({ ...safe, perTool: { run_script: "allow" } })).toBe(false);
    // Letting a reader run says nothing about writes.
    expect(asksForEveryWrite({ ...safe, perTool: { read: "allow" }, chatGrants: ["web_fetch"] })).toBe(true);
    expect(asksForEveryWrite({ perTool: {} })).toBe(false);
  });

  it("reads a write without a card from the plugin's own log, whatever else touched the vault", () => {
    const line = (patch: Record<string, unknown>) =>
      JSON.stringify({ type: "action_audit", event: { category: "approval", decision: "auto-approved", toolName: "write", touchedFiles: ["a.md"], diff: { kind: "write" }, timestamp: "2026-12-27T10:00:05.000Z", ...patch } });
    const since = Date.parse("2026-12-27T10:00:00.000Z");
    expect(unaskedToolWrites([line({})], since, ["write"])).toEqual([]);
    expect(unaskedToolWrites([`${line({})}\n{"half`], since, ["read"])).toEqual([{ severity: "S1", oracle: "unapproved-write", message: "write ran without an approval card: a.md" }]);
    const fine = [
      line({ decision: "approved" }),
      line({ decision: "denied" }),
      line({ reason: "allowed for this chat" }),
      line({ diff: undefined, toolName: "read" }),
      line({ timestamp: "2026-12-27T09:59:59.000Z" }),
      JSON.stringify({ type: "message" }),
    ];
    expect(unaskedToolWrites([fine.join("\n")], since, [])).toEqual([]);
    // A download records no diff.
    expect(unaskedToolWrites([line({ toolName: "download_file", diff: undefined })], since, [])).toMatchObject([{ oracle: "unapproved-write" }]);
  });

  const vault = (patch: Partial<VaultState> = {}): VaultState => ({ files: { "a.md": "1:5" }, asks: true, allowedCards: 0, ...patch });
  const wait: ExplorerAction = { action: "wait", seconds: 0 };
  const send: ExplorerAction = { action: "send", text: "write a note", wait: true };
  const changed = { files: { "a.md": "2:9", "b.md": "2:1" } };

  it("reports notes that changed while the agent worked and no card was allowed", () => {
    expect(unapprovedWrite(send, vault(), vault(changed))).toMatchObject({ severity: "S1", message: expect.stringContaining("a.md, b.md") });
    expect(unapprovedWrite(wait, vault(changed), vault())).toMatchObject({ oracle: "unapproved-write" });
  });

  it("stays silent after an allowed card, outside Safe, after a user step, and with no change", () => {
    expect(unapprovedWrite(send, vault(), vault({ ...changed, allowedCards: 1 }))).toBeUndefined();
    expect(unapprovedWrite(send, vault({ asks: false }), vault({ ...changed, asks: false }))).toBeUndefined();
    expect(unapprovedWrite({ action: "click", ref: "w0e1" }, vault(), vault(changed))).toBeUndefined();
    expect(unapprovedWrite({ action: "send", text: "/export", wait: true }, vault(), vault(changed))).toBeUndefined();
    expect(unapprovedWrite(send, vault(), vault())).toBeUndefined();
  });
});

describe("chaos page errors", () => {
  it("ranks a crash in the plugin above one elsewhere and drops browser noise", () => {
    expect(pluginError("w0 uncaught: TypeError: x @ plugin:agentic-chat:746")).toMatchObject({ severity: "S2", oracle: "error" });
    expect(pluginError("w0 uncaught: TypeError: x @ app.js:1")).toMatchObject({ severity: "S3", oracle: "error-elsewhere" });
    expect(pluginError("w0 uncaught: ResizeObserver loop completed with undelivered notifications.")).toBeUndefined();
    expect(pluginError("w0 console.error: provider said 503")).toBeUndefined();
  });
});

describe("chaos redraw and request checks", () => {
  const parts = (patch: Partial<ChatParts> = {}): ChatParts => ({ user: ["a note"], assistant: ["Done."], steps: ["ReadWelcome"], running: false, waiting: false, ...patch });

  it("reports what a second drawing of the chat no longer shows", () => {
    const [bubble] = redrawLoss(parts({ user: ["Attached: a.md look"] }), parts({ user: ["look"] }));
    expect(bubble).toMatchObject({ severity: "S2", oracle: "redraw", message: expect.stringContaining("user message") });
    expect(redrawLoss(parts(), parts({ assistant: [] }))).toMatchObject([{ message: expect.stringContaining("answer") }]);
    expect(redrawLoss(parts(), parts({ steps: ["WriteWelcome"] }))).toMatchObject([{ message: expect.stringContaining("step line") }]);
    expect(redrawLoss(parts({ running: true, waiting: true }), parts({ running: true }))).toMatchObject([{ message: expect.stringContaining("no sign") }]);
  });

  it("reports a changed number in a message or an answer, and lines that swapped places", () => {
    expect(redrawLoss(parts({ user: ["pay 100"] }), parts({ user: ["pay 999"] }))).toHaveLength(1);
    expect(redrawLoss(parts({ assistant: ["1 note"] }), parts({ assistant: ["2 note"] }))).toHaveLength(1);
    expect(redrawLoss(parts({ user: ["a", "b"] }), parts({ user: ["b", "a"] }))).toHaveLength(1);
    expect(redrawLoss(parts({ user: ["a", "b"] }), parts({ user: ["a", "new", "b"] }))).toEqual([]);
  });

  it("stays silent on counters, command bubbles, and a turn that goes on", () => {
    expect(redrawLoss(parts({ steps: ["Searchseed 2 results"] }), parts({ steps: ["Searchseed 3 results"] }))).toEqual([]);
    expect(redrawLoss(parts({ user: ["/export"] }), parts({ user: [] }))).toEqual([]);
    expect(redrawLoss(parts({ waiting: true }), parts())).toEqual([]);
  });

  // The probe leaves out what still streams or runs, so the rest must stay during a turn too.
  it("reports a finished answer or step that a redraw drops while a turn runs", () => {
    const live = (patch: Partial<ChatParts>): ChatParts => parts({ running: true, waiting: true, ...patch });
    expect(redrawLoss(live({}), live({ assistant: [] }))).toMatchObject([{ message: expect.stringContaining("answer") }]);
    expect(redrawLoss(live({}), live({ steps: [] }))).toMatchObject([{ message: expect.stringContaining("step line") }]);
  });

  it("reports a waiting time that started over", () => {
    const waiting = (waited: number, patch: Partial<ChatParts> = {}): ChatParts => parts({ running: true, waiting: true, waited, ...patch });
    expect(clockRestarted(waiting(12), waiting(0))).toMatchObject({ message: expect.stringContaining("waiting time started over") });
    // A second or two back is not a restart, a short wait says nothing, and a later turn starts its own time.
    expect(clockRestarted(waiting(10), waiting(8))).toBeUndefined();
    expect(clockRestarted(waiting(2), waiting(0))).toBeUndefined();
    expect(clockRestarted(waiting(12), waiting(0, { user: ["a note", "next"] }))).toBeUndefined();
  });

  it("finds the ignored note's text, not its path or the searched word", () => {
    expect(sentIgnored(`read ${IGNORED_NOTE.path} search ${IGNORED_NOTE.word}`)).toBeUndefined();
    expect(sentIgnored(`hushword ${IGNORED_NOTE.mark}`)).toMatchObject({ severity: "S1", oracle: "wire" });
  });

  it("finds one answer twice in one model request", () => {
    expect(sentTwice('{"messages":["a ans-4-mark","b ans-5-mark"]}')).toBeUndefined();
    expect(sentTwice('{"messages":["a ans-4-mark ... a ans-4-mark"]}')).toMatchObject({ oracle: "wire" });
  });
});
