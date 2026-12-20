import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { TFile } from "obsidian";
import { AgentToolCallController } from "../../src/agent/tool-call-controller";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { SubagentRegistry } from "../../src/tools/subagent-tool";
import { FakeApp } from "../helpers/fake-vault";

/**
 * Approval ladder and /undo.
 *
 * Invariants over any order of calls, answers, policy changes, turns and undos:
 * a denied tool never runs; an "ask" tool runs only after an answer or a grant
 * for this chat, and the user is asked exactly when there is no grant; a Stop
 * blocks every later call of the turn; a failing audit write does not change
 * the user's answer; /undo reverts the latest change only, and a change it
 * cannot revert (a download) is never skipped over.
 *
 * Run: npm run test:tear -- approval. `--plant-bug` drops the barrier a download
 * leaves and must fail.
 */

type Tool = "write" | "download_file";
type Answer = "allow" | "always" | "deny" | "stop";
type Act =
  | { op: "call"; tool: Tool; answer: Answer }
  | { op: "policy"; tool: Tool; value: "allow" | "ask" | "deny" }
  | { op: "turn" }
  | { op: "audit-fails" }
  | { op: "undo" };

interface Reply {
  ran: boolean;
  asked: boolean;
  undo?: string;
}
interface Snap {
  content: string | null;
  last: Reply | null;
}

interface App {
  app: FakeApp;
  controller: AgentToolCallController;
  settings: AgenticChatSettings;
  answer: Answer;
  asked: boolean;
  auditFails: boolean;
  calls: number;
  last: Reply | null;
}

const PATH = "Note.md";
const BUG_NO_BARRIER = "download-leaves-no-barrier";

async function content(app: App): Promise<string | null> {
  const file = app.app.vault.getAbstractFileByPath(PATH);
  return file instanceof TFile ? await app.app.vault.read(file) : null;
}

async function call(a: App, tool: Tool): Promise<boolean> {
  const id = `call-${++a.calls}`;
  const args = tool === "write" ? { path: PATH, content: `v${a.calls}` } : { url: "https://example.com/x.bin", path: `dl-${a.calls}.bin` };
  const context = { toolCall: { id, name: tool }, args } as never;
  const decision = await a.controller.beforeToolCall(context);
  if (decision?.block) return false;
  if (tool === "write") {
    const file = a.app.vault.getAbstractFileByPath(PATH);
    if (file instanceof TFile) await a.app.vault.modify(file, `v${a.calls}`);
    else await a.app.vault.create(PATH, `v${a.calls}`);
  }
  await a.controller.afterToolCall({ toolCall: { id, name: tool }, args, result: { content: [], details: {} }, isError: false } as never);
  return true;
}

const approvalHost = host<App, Act, Reply, Snap>({
  open() {
    const fake = new FakeApp();
    Object.assign(fake, { fileManager: { trashFile: (file: TFile) => fake.vault.trash(file) } });
    const settings = structuredClone(DEFAULT_SETTINGS) as AgenticChatSettings;
    const a: App = { app: fake, controller: undefined as never, settings, answer: "allow", asked: false, auditFails: false, calls: 0, last: null };
    a.controller = new AgentToolCallController({
      app: fake as never,
      getSettings: () => a.settings,
      getTools: () => [],
      onUndoApplied: () => undefined,
      subagentRegistry: new SubagentRegistry(),
      confirmToolCall: async () => {
        a.asked = true;
        const answer = a.answer;
        if (answer === "allow") return { approved: true, remember: false };
        if (answer === "always") return { approved: true, remember: true };
        return { approved: false, remember: false, stopped: answer === "stop" };
      },
      recordApproval: (input) => {
        // Only the write after the user's answer fails: the answer must stand (A05-M20).
        // A failing write for a call with no card (a grant) still fails the call today; that is undecided.
        if (a.auditFails && a.asked && input.decision !== "requested") throw new Error("journal is full");
      },
    });
    return a;
  },
  async act(a, act, ctx) {
    a.asked = false;
    a.last = null;
    switch (act.op) {
      case "call":
        a.answer = act.answer;
        a.last = { ran: await call(a, act.tool), asked: a.asked };
        // Planted bug (A03-M24): a download leaves nothing on the undo stack.
        if (ctx.bug === BUG_NO_BARRIER && a.last.ran && act.tool === "download_file") {
          (a.controller as unknown as { undoStack: unknown[] }).undoStack.pop();
        }
        break;
      case "policy":
        a.settings.approval.perTool = { ...a.settings.approval.perTool, [act.tool]: act.value };
        break;
      case "turn":
        a.controller.beginTurn();
        break;
      case "audit-fails":
        a.auditFails = !a.auditFails;
        break;
      case "undo":
        a.last = { ran: false, asked: false, undo: await a.controller.undoLastChange() };
        break;
    }
    return a.last ?? { ran: false, asked: false };
  },
  async observe(a) {
    return { content: await content(a), last: a.last };
  },
});

type Change = { kind: "write"; before: string | null; after: string } | { kind: "download" };
interface State {
  policy: Record<Tool, "allow" | "ask" | "deny">;
  granted: Tool[];
  stopped: boolean;
  calls: number;
  content: string | null;
  changes: Change[];
  expected: { ran: boolean; asked: boolean } | null;
  undid: "nothing" | "download" | "write" | null;
}

export default test<Act, State, { approval: typeof approvalHost }>({
  id: "approval-ladder",
  description: "no call runs without its policy, answer or grant; Stop ends the turn; /undo reverts only the latest change",
  maxSteps: 14,
  bug: BUG_NO_BARRIER,
  hosts: { approval: approvalHost },

  state: () => ({ policy: { write: "ask", download_file: "ask" }, granted: [], stopped: false, calls: 0, content: null, changes: [], expected: null, undid: null }),

  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [choice<Act>({ op: "undo" }, 3), choice<Act>({ op: "turn" }), choice<Act>({ op: "audit-fails" })];
    for (const tool of ["write", "download_file"] as const) {
      for (const answer of ["allow", "always", "deny", "stop"] as const) out.push(choice<Act>({ op: "call", tool, answer }, answer === "allow" ? 3 : 1));
      for (const value of ["allow", "ask", "deny"] as const) out.push(choice<Act>({ op: "policy", tool, value }));
    }
    return out;
  },

  act(w, act) {
    const s = w.state;
    s.expected = null;
    s.undid = null;
    if (act.op === "policy") s.policy[act.tool] = act.value;
    if (act.op === "turn") s.stopped = false;
    if (act.op === "call") {
      s.calls += 1;
      const policy = s.policy[act.tool];
      const asked = !s.stopped && policy === "ask" && !s.granted.includes(act.tool);
      const ran = !s.stopped && policy !== "deny" && (!asked || act.answer === "allow" || act.answer === "always");
      if (asked && act.answer === "always") s.granted.push(act.tool);
      if (asked && act.answer === "stop") s.stopped = true;
      s.expected = { ran, asked };
      if (ran && act.tool === "write") {
        s.changes.push({ kind: "write", before: s.content, after: `v${s.calls}` });
        s.content = `v${s.calls}`;
      }
      if (ran && act.tool === "download_file") s.changes.push({ kind: "download" });
    }
    if (act.op === "undo") {
      const change = s.changes.pop();
      s.undid = change?.kind ?? "nothing";
      if (change?.kind === "write") s.content = change.before;
    }
    w.hosts.approval.send(act);
  },

  check(w) {
    const s = w.state;
    const snap = w.snapshots.approval;
    expect(snap.content, "vault-content").toEqual(s.content);
    if (s.expected) expect({ ran: snap.last?.ran, asked: snap.last?.asked }, "ran-and-asked").toEqual(s.expected);
    if (s.undid === "download") expect(snap.last?.undo?.includes("cannot be undone"), "download-is-a-barrier").toEqual(true);
    if (s.undid === "nothing") expect(snap.last?.undo, "nothing-to-undo").toEqual("Nothing to undo.");
  },
});
