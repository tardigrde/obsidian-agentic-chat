import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { AgentToolCallController } from "../../src/agent/tool-call-controller";
import { TIMEOUT_MS } from "../../src/codemode/limits";
import type { HostMessage } from "../../src/codemode/protocol";
import { createRunScriptTool, type RunScriptStatus, type ScriptGate } from "../../src/codemode/run-script-tool";
import { runScript, type WorkerEventLike, type WorkerLike } from "../../src/codemode/script-runner";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { SubagentRegistry } from "../../src/tools/subagent-tool";
import { FakeApp } from "../helpers/fake-vault";

/**
 * Script runs: the card, the calls a program makes, and every way a run ends.
 *
 * The real tool, controller, host calls and runner; the model plays the worker,
 * the two timers and the user. Invariants over any order: a tool runs only with
 * its policy, the card's answer or a chat grant, read at the time of the call;
 * one card at most per run; a run ends once, with the status of what ended it;
 * after Stop or the timeout no tool starts and no reply is posted; at rest no
 * worker, timer or listener is left and every open call was told to stop.
 *
 * Run: npm run test:tear -- script-run. `--plant-bug` skips the gate for the
 * calls a script makes and must fail.
 */

const TOOLS = ["read", "web_search"] as const;
type Tool = (typeof TOOLS)[number];
type Policy = "allow" | "ask" | "deny";
type Answer = "allow" | "always" | "deny" | "stop";
type Act =
  | { op: "start"; answer: Answer }
  | { op: "policy"; tool: Tool; value: Policy }
  | { op: "call"; tool: Tool }
  | { op: "turn" | "ready" | "settle" | "done" | "throw" | "crash" | "stop" | "timeout" | "grace" };
/** How a run ended; `blocked`: the gate stopped the `run_script` call itself. */
type End = RunScriptStatus | "blocked" | null;

const BUG_NO_GATE = "script-calls-skip-the-gate";

class FakeWorker implements WorkerLike {
  seq = 0;
  readonly replies: boolean[] = [];
  terminated = 0;
  readonly listeners = new Map<string, Set<(event: WorkerEventLike) => void>>();
  postMessage(message: HostMessage): void {
    if (message.type === "reply") this.replies.push(message.ok);
  }
  terminate(): void {
    this.terminated += 1;
  }
  addEventListener(type: string, listener: (event: WorkerEventLike) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: (event: WorkerEventLike) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  crash(): void {
    for (const listener of [...(this.listeners.get("error") ?? [])]) listener({ message: "out of memory" });
  }
  send(data: unknown): void {
    for (const listener of [...(this.listeners.get("message") ?? [])]) listener({ data });
  }
}

interface OpenToolCall {
  signal?: AbortSignal;
  finish: () => void;
}
interface App {
  settings: AgenticChatSettings;
  controller: AgentToolCallController;
  tool: ReturnType<typeof createRunScriptTool>;
  answer: Answer;
  bug: boolean;
  runs: number;
  cards: number;
  ran: Tool[];
  open: OpenToolCall[];
  workers: FakeWorker[];
  timers: Map<number, { ms: number; fire: () => void }>;
  nextTimer: number;
  stop: AbortController;
  end: End;
}
interface Snap {
  end: End;
  cards: number;
  ran: Tool[];
  replies: boolean[];
  /** Workers not terminated, listeners, and timers. */
  live: { workers: number; listeners: number; timers: number };
  terminatedTwice: boolean;
  openSignalsAborted: boolean[];
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 3; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function fakeTool(app: () => App, name: Tool): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute: (_id, _args, signal) =>
      new Promise<AgentToolResult<unknown>>((resolve) => {
        app().ran.push(name);
        app().open.push({ signal, finish: () => resolve({ content: [{ type: "text", text: "ok" }], details: {} }) });
      }),
  } as AgentTool;
}

function fireTimer(app: App, isTimeout: boolean): void {
  for (const [id, timer] of [...app.timers]) {
    if ((timer.ms === TIMEOUT_MS) !== isTimeout) continue;
    app.timers.delete(id);
    timer.fire();
  }
}

const scriptHost = host<App, Act, null, Snap>({
  open() {
    const settings = structuredClone(DEFAULT_SETTINGS) as AgenticChatSettings;
    settings.approval.perTool = { read: "allow", web_search: "ask" };
    const app: App = {
      settings,
      controller: undefined as never,
      tool: undefined as never,
      answer: "allow",
      bug: false,
      runs: 0,
      cards: 0,
      ran: [],
      open: [],
      workers: [],
      timers: new Map(),
      nextTimer: 1,
      stop: new AbortController(),
      end: null,
    };
    const tools = TOOLS.map((name) => fakeTool(() => app, name));
    app.controller = new AgentToolCallController({
      app: new FakeApp() as never,
      getSettings: () => app.settings,
      getTools: () => tools,
      onUndoApplied: () => undefined,
      subagentRegistry: new SubagentRegistry(),
      confirmToolCall: async () => {
        app.cards += 1;
        if (app.answer === "allow" || app.answer === "always") return { approved: true, remember: app.answer === "always" };
        return { approved: false, remember: false, stopped: app.answer === "stop" };
      },
      recordApproval: () => undefined,
    });
    const gate: ScriptGate = {
      declaredToolDecision: (name, tool) => app.controller.declaredToolDecision(name, tool),
      confirmScriptRun: (request, grants, signal) => app.controller.confirmScriptRun(request, grants, signal),
      // Planted: a policy the user changes during a run is not read.
      gateScriptCall: async (context, grant, signal) => (app.bug ? undefined : app.controller.gateScriptCall(context, grant, signal)),
      afterToolCall: (context) => app.controller.afterToolCall(context),
    };
    app.tool = createRunScriptTool({
      gate: () => gate,
      activeTools: () => tools,
      hiddenTools: () => ({ deferred: new Set(), denied: new Set() }),
      run: (request) =>
        runScript(request, {
          createWorker: () => {
            app.workers.push(new FakeWorker());
            return app.workers[app.workers.length - 1];
          },
          setTimer: (fire, ms) => {
            app.timers.set(app.nextTimer, { ms, fire });
            return app.nextTimer++;
          },
          clearTimer: (timer) => void app.timers.delete(timer as number),
          now: () => 0,
        }),
    });
    return app;
  },

  async act(app, act, ctx) {
    app.bug = ctx.bug === BUG_NO_GATE;
    const worker = app.workers[app.workers.length - 1];
    switch (act.op) {
      case "start": {
        const id = `script-${++app.runs}`;
        const args = { summary: "Do it", tools: [...TOOLS], source: "return 1" };
        app.answer = act.answer;
        app.end = null;
        app.stop = new AbortController();
        const blocked = await app.controller.beforeToolCall({ toolCall: { id, name: "run_script" }, args });
        if (blocked) app.end = "blocked";
        else void app.tool.execute(id, args, app.stop.signal).then((result) => (app.end = result.details.status));
        break;
      }
      case "policy":
        app.settings.approval.perTool = { ...app.settings.approval.perTool, [act.tool]: act.value };
        break;
      case "turn":
        app.controller.beginTurn();
        break;
      case "ready":
        worker.send({ type: "ready" });
        break;
      case "call":
        worker.send({ type: "call", seq: ++worker.seq, tool: act.tool, args: act.tool === "read" ? { path: "Note.md" } : { query: "q" } });
        break;
      case "settle":
        app.open.shift()?.finish();
        break;
      case "done":
        worker.send({ type: "done", result: { ok: true, value: 1 } });
        break;
      case "throw":
        worker.send({ type: "done", result: { ok: false, kind: "TypeError", message: "x is not a function" } });
        break;
      case "crash":
        worker.crash();
        break;
      case "stop":
        app.stop.abort();
        break;
      case "timeout":
        fireTimer(app, true);
        break;
      case "grace":
        fireTimer(app, false);
        break;
    }
    await flush();
    return null;
  },

  observe(app) {
    return {
      end: app.end,
      cards: app.cards,
      ran: [...app.ran],
      replies: app.workers.flatMap((worker) => worker.replies),
      live: {
        workers: app.workers.filter((worker) => worker.terminated === 0).length,
        listeners: app.workers.reduce((sum, worker) => sum + [...worker.listeners.values()].reduce((count, set) => count + set.size, 0), 0),
        timers: app.timers.size,
      },
      terminatedTwice: app.workers.some((worker) => worker.terminated > 1),
      openSignalsAborted: app.open.map((call) => call.signal?.aborted === true),
    };
  },
});

interface State {
  policy: Record<Tool, Policy>;
  granted: Tool[];
  /** A Stop on a card: every call of this turn is blocked. */
  stopLatched: boolean;
  phase: "idle" | "starting" | "running" | "ending";
  endingAs: "stopped" | "timeout";
  /** The tools this run may use although they ask. */
  approved: Tool[];
  run: number;
  end: End;
  cards: number;
  ran: Tool[];
  replies: boolean[];
  /** The run of each open tool call, oldest first. */
  open: number[];
}

function finish(s: State, end: End): void {
  s.phase = "idle";
  s.end = end;
}

function start(s: State, answer: Answer): void {
  s.run += 1;
  s.end = null;
  if (s.stopLatched) return finish(s, "blocked");
  if (TOOLS.some((tool) => s.policy[tool] === "deny")) return finish(s, "rejected");
  const asking = TOOLS.filter((tool) => s.policy[tool] === "ask");
  const asked = asking.filter((tool) => !s.granted.includes(tool));
  if (asked.length > 0) {
    s.cards += 1;
    if (answer === "deny") return finish(s, "declined");
    if (answer === "stop") {
      s.stopLatched = true;
      return finish(s, "stopped");
    }
    if (answer === "always") s.granted.push(...asked);
  }
  s.approved = asking;
  s.phase = "starting";
}

function call(s: State, tool: Tool): void {
  if (s.phase === "starting") return finish(s, "script-error");
  if (s.phase !== "running") return;
  const policy = s.policy[tool];
  const allowed = policy === "allow" || (policy === "ask" && (s.granted.includes(tool) || s.approved.includes(tool)));
  if (allowed) {
    s.ran.push(tool);
    s.open.push(s.run);
  } else s.replies.push(false);
}

function apply(s: State, act: Act): void {
  switch (act.op) {
    case "start":
      return start(s, act.answer);
    case "policy":
      s.policy[act.tool] = act.value;
      return;
    case "turn":
      s.stopLatched = false;
      return;
    case "call":
      return call(s, act.tool);
    case "ready":
      if (s.phase === "starting") s.phase = "running";
      else if (s.phase === "running") finish(s, "script-error");
      return;
    case "settle":
      if (s.open.shift() === s.run && s.phase === "running") s.replies.push(true);
      return;
    case "done":
    case "throw":
    case "crash":
      if (s.phase === "ending") return finish(s, s.endingAs);
      return finish(s, s.phase === "running" && act.op === "done" ? "ok" : "script-error");
    case "stop":
    case "timeout":
      if (s.phase === "ending") return;
      s.phase = "ending";
      s.endingAs = act.op === "stop" ? "stopped" : "timeout";
      return;
    case "grace":
      return finish(s, s.endingAs);
  }
}

export default test<Act, State, { script: typeof scriptHost }>({
  id: "script-run",
  description: "a script's calls run only with their policy, card or grant; a run ends once, as what ended it, and leaves nothing behind",
  maxSteps: 18,
  bug: BUG_NO_GATE,
  hosts: { script: scriptHost },

  state: () => ({
    policy: { read: "allow", web_search: "ask" },
    granted: [],
    stopLatched: false,
    phase: "idle",
    endingAs: "stopped",
    approved: [],
    run: 0,
    end: null,
    cards: 0,
    ran: [],
    replies: [],
    open: [],
  }),

  choices(w): Choice<Act>[] {
    const s = w.state;
    const out: Choice<Act>[] = [];
    for (const tool of TOOLS) for (const value of ["allow", "ask", "deny"] as const) out.push(choice<Act>({ op: "policy", tool, value }));
    if (s.open.length > 0) out.push(choice<Act>({ op: "settle" }, 4));
    if (s.phase === "idle") {
      out.push(choice<Act>({ op: "turn" }, 2));
      for (const answer of ["allow", "always", "deny", "stop"] as const) out.push(choice<Act>({ op: "start", answer }, answer === "allow" ? 8 : 2));
      return out;
    }
    out.push(choice<Act>({ op: "ready" }, s.phase === "starting" ? 20 : 1));
    for (const tool of TOOLS) out.push(choice<Act>({ op: "call", tool }, s.phase === "starting" ? 1 : 6));
    out.push(choice<Act>({ op: "done" }, 2), choice<Act>({ op: "throw" }), choice<Act>({ op: "crash" }), choice<Act>({ op: "stop" }, 2));
    if (s.phase === "ending") out.push(choice<Act>({ op: "grace" }, 3));
    else out.push(choice<Act>({ op: "timeout" }));
    return out;
  },

  act(w, act) {
    apply(w.state, act);
    w.hosts.script.send(act);
  },

  check(w) {
    const s = w.state;
    const snap = w.snapshots.script;
    expect(snap.ran, "tools-that-ran").toEqual([...s.ran]);
    expect(snap.end, "how-the-run-ended").toEqual(s.end);
    expect(snap.cards, "cards-shown").toEqual(s.cards);
    expect(snap.replies, "replies-to-the-program").toEqual([...s.replies]);
    expect(snap.terminatedTwice, "terminated-once").toEqual(false);
    if (s.phase === "idle") expect(snap.live, "nothing-left-at-rest").toEqual({ workers: 0, listeners: 0, timers: 0 });
    const live = s.phase === "starting" || s.phase === "running";
    expect(snap.openSignalsAborted, "open-calls-told-to-stop").toEqual(s.open.map((run) => run !== s.run || !live));
  },
});
