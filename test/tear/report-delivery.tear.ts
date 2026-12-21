import { assert, choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { parseSubagentReport, messageText, SubagentReportDelivery } from "../../src/agent/subagent-reports";

type SubagentReport = Parameters<SubagentReportDelivery["deliver"]>[0];

/**
 * Child reports: where a settled child's report goes.
 *
 * The rule (SubagentReportDelivery): while a parent turn streams the report is
 * steered in; otherwise it waits for the active session, and a report that is
 * not a stop starts a turn at once, unless the user pressed Stop. A user
 * message takes the waiting reports of the active session. A session swap
 * hides the other session's reports, a reset drops what waits. Whatever the
 * order, every report must be in exactly one place (steered, taken by a turn,
 * or still waiting), none twice, none lost, and a turn must start exactly when
 * the plain model says. Run: npm run test:tear -- report-delivery.
 * --plant-bug makes the host's turn lose the first report it takes.
 */

type Session = "A" | "B";

type Act =
  | { op: "stream"; on: boolean }
  | { op: "deliver"; id: number; stop: boolean }
  | { op: "send" }
  | { op: "stop" }
  | { op: "resume" }
  | { op: "swap" }
  | { op: "reset" }
  | { op: "turn-ended" };

interface Snap {
  steered: string[];
  taken: string[];
  waiting: number;
  started: number;
  paused: boolean;
  streaming: boolean;
}

interface App {
  delivery: SubagentReportDelivery;
  steered: string[];
  taken: string[];
  started: number;
  streaming: boolean;
  active: Session;
}

const BUG_LOSE_REPORT = "turn-loses-a-report";

const idOf = (message: AgentMessage): string => {
  const report = parseSubagentReport(messageText(message));
  return `${report?.toolCallId}/${report?.childId}`;
};

function reportFor(id: number, stop: boolean): SubagentReport {
  return {
    childId: `sa-${id}`,
    agent: "explorer",
    toolCallId: `call-${id}`,
    body: "done",
    task: "t",
    text: "done",
    details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: stop ? "aborted" : "done" }] },
  } as unknown as SubagentReport;
}

const reportKey = (id: number): string => `call-${id}/sa-${id}`;

const deliveryHost = host({
  async open(ctx): Promise<App> {
    const app = { steered: [], taken: [], started: 0, streaming: false, active: "A" } as unknown as App;
    app.delivery = new SubagentReportDelivery({
      getAgent: () =>
        ({
          state: { get isStreaming() { return app.streaming; } },
          steer: (message: AgentMessage) => {
            app.steered.push(idOf(message));
          },
        }) as never,
      isDisposed: () => false,
      isTurnStarting: () => false,
      activeSessionPath: () => app.active,
      startTurn: async () => {
        // A turn that runs takes the waiting reports itself.
        app.started += 1;
        const taken = app.delivery.takePending();
        const kept = ctx.bug === BUG_LOSE_REPORT ? taken.slice(1) : taken;
        app.taken.push(...kept.map(idOf));
      },
    });
    return app;
  },

  async act(app: App, a: Act) {
    switch (a.op) {
      case "stream":
        app.streaming = a.on;
        return;
      case "deliver":
        app.delivery.deliver(reportFor(a.id, a.stop));
        break;
      case "send":
        app.delivery.resume();
        app.taken.push(...app.delivery.takePending().map(idOf));
        break;
      case "stop":
        app.delivery.pauseAfterStop();
        return;
      case "resume":
        app.delivery.resume();
        return;
      case "swap":
        app.active = app.active === "A" ? "B" : "A";
        return;
      case "reset":
        app.delivery.reset();
        return;
      case "turn-ended":
        app.delivery.afterTurn(true);
        break;
    }
    // startTurn is async: let it run.
    await Promise.resolve();
    await Promise.resolve();
  },

  async observe(app: App): Promise<Snap> {
    return {
      steered: [...app.steered],
      taken: [...app.taken],
      waiting: app.delivery.pendingCount,
      started: app.started,
      paused: app.delivery.isPaused,
      streaming: app.streaming,
    };
  },
});

interface Waiting {
  key: string;
  startsTurn: boolean;
}

interface State {
  streaming: boolean;
  paused: boolean;
  active: Session;
  waiting: Record<Session, Waiting[]>;
  steered: string[];
  taken: string[];
  started: number;
}

/** A turn starts: it takes every waiting report of the active session. */
function startTurn(s: State): void {
  s.started += 1;
  s.taken.push(...s.waiting[s.active].map((entry) => entry.key));
  s.waiting[s.active] = [];
}

const maybeStart = (s: State): void => {
  if (!s.paused && s.waiting[s.active].some((entry) => entry.startsTurn)) startTurn(s);
};

export default test<Act, State, { reports: typeof deliveryHost }>({
  id: "child-report-delivery",
  description: "streaming, stops, session swaps, resets and user messages put every child report in exactly one place, and start a turn only when the rule says",
  maxSteps: 16,
  bug: BUG_LOSE_REPORT,
  hosts: { reports: deliveryHost },

  state: () => ({ streaming: false, paused: false, active: "A", waiting: { A: [], B: [] }, steered: [], taken: [], started: 0 }),

  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "stream", on: true }),
      choice<Act>({ op: "stream", on: false }),
      generated("deliver", g.object({ op: "deliver", id: g.int(1, 4), stop: g.bool() }), 4),
      choice<Act>({ op: "send" }),
      choice<Act>({ op: "stop" }),
      choice<Act>({ op: "resume" }),
      choice<Act>({ op: "swap" }),
      choice<Act>({ op: "reset" }),
      choice<Act>({ op: "turn-ended" }),
    ];
  },

  act(w, a) {
    const s = w.state;
    switch (a.op) {
      case "stream":
        s.streaming = a.on;
        break;
      case "deliver": {
        const key = reportKey(a.id);
        if (s.streaming && !s.paused) {
          s.steered.push(key);
        } else {
          if (!s.waiting[s.active].some((entry) => entry.key === key)) s.waiting[s.active].push({ key, startsTurn: !a.stop });
          if (!a.stop) maybeStart(s);
        }
        break;
      }
      case "send":
        s.paused = false;
        s.taken.push(...s.waiting[s.active].map((entry) => entry.key));
        s.waiting[s.active] = [];
        break;
      case "stop":
        s.paused = true;
        break;
      case "resume":
        s.paused = false;
        break;
      case "swap":
        s.active = s.active === "A" ? "B" : "A";
        break;
      case "reset":
        s.waiting = { A: [], B: [] };
        s.paused = false;
        break;
      case "turn-ended":
        maybeStart(s);
        break;
    }
    w.hosts.reports.send(a);
  },

  check(w) {
    const snap = w.snapshots.reports;
    const s = w.state;
    expect([...snap.steered], "steered-reports").toEqual([...s.steered]);
    expect([...snap.taken], "taken-reports").toEqual([...s.taken]);
    expect(snap.waiting, "waiting-count").toEqual(s.waiting.A.length + s.waiting.B.length);
    expect(snap.started, "turns-started").toEqual(s.started);
    assert(snap.paused === s.paused, "paused-flag", `paused is ${snap.paused}, expected ${s.paused}`);
  },
});
