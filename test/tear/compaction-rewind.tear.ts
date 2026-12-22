import { assert, choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import type { AgentService } from "../../src/agent/agent-service";
import { isSummaryMessage } from "../../src/agent/compaction";
import { FakeAdapter } from "../support/fake-adapter";
import { ANSWER, flush, makeService, untilInFlight, type Run } from "./service-host";

/**
 * Compaction against Stop, chat switch, edit and reload.
 *
 * A /compact stays open while its summary call runs, so anything can happen
 * under it. Whatever the order:
 * - the chat history is a plain list: compaction never changes it (CMD-13), a rewind cuts it;
 * - a Stop during /compact leaves the model context as it was (C5);
 * - a chat swapped in under a running /compact gets no card and no summary;
 * - the billed total of a chat never goes down, and a reload gives the same view.
 * Run: npm run test:tear -- compaction-rewind. --plant-bug makes the host rewind
 * one message too far.
 */

/** A model with a known context window, so a compaction can run. */
const COMPACTABLE = {
  provider: "openai-compatible",
  openaiCompatibleModel: "tear-model",
  openaiCompatibleBaseUrl: "http://127.0.0.1:9/v1",
  openaiCompatibleContextWindow: 128_000,
} as const;

/** Long enough that a summary is smaller than the conversation it replaces. */
const FILLER = "filler ".repeat(120);

type Act =
  | { op: "send"; text: string }
  | { op: "finish" }
  | { op: "compact" }
  | { op: "stop" }
  | { op: "rewind"; keep: number }
  | { op: "swap" }
  | { op: "reload" };

interface Snap {
  history: string[];
  context: string[];
  cards: number;
  tokens: number;
  busy: boolean;
  compacting: boolean;
  /** The model context when the running /compact started. */
  contextAtCompact: string[];
}

interface App {
  service: AgentService;
  adapter: FakeAdapter;
  runs: Run[];
  compacting: boolean;
  contextAtCompact: string[];
}

const textOf = (message: unknown): string => {
  if (isSummaryMessage(message as never)) return "<summary>";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  return (content as Array<{ text?: string }>).map((part) => part.text ?? "").join("").split(" ")[0] ?? "";
};

const contextOf = (service: AgentService): string[] => service.getMessages().map(textOf);

const BUG_REWIND_TOO_FAR = "rewind-keeps-one-extra";

const compactionHost = host({
  async open(): Promise<App> {
    const adapter = new FakeAdapter();
    const runs: Run[] = [];
    const service = makeService(adapter, runs, COMPACTABLE);
    await service.initialize();
    return { service, adapter, runs, compacting: false, contextAtCompact: [] };
  },

  async act(app: App, a: Act, ctx) {
    const track = (pending: Promise<unknown>) => void pending.catch(() => undefined);
    switch (a.op) {
      case "send":
        track(app.service.sendPrompt(`${a.text} ${FILLER}`));
        await untilInFlight(app.service);
        return;
      case "finish":
        app.runs.find((run) => !run.settled)?.finish();
        await flush();
        return;
      case "compact": {
        app.contextAtCompact = contextOf(app.service);
        app.compacting = true;
        const service = app.service;
        track(service.compactNow().finally(() => {
          if (app.service === service) app.compacting = false;
        }));
        await flush(6);
        return;
      }
      case "stop":
        app.service.abort();
        await flush();
        return;
      case "rewind":
        await app.service.truncateMessages(ctx.bug === BUG_REWIND_TOO_FAR ? a.keep + 1 : a.keep).catch(() => undefined);
        await flush(6);
        return;
      case "swap":
        // Under a running /compact: its summary must not land in the new chat.
        await app.service.newSession();
        await flush();
        return;
      case "reload": {
        const path = app.service.getSessionInfo()?.path;
        if (!path) return;
        const fresh = makeService(app.adapter, app.runs, COMPACTABLE);
        await fresh.initialize();
        await fresh.loadSession(path);
        app.service = fresh;
        await flush(6);
        return;
      }
    }
  },

  async observe(app: App): Promise<Snap> {
    await flush(30);
    const transcript = app.service.getChatTranscript();
    return {
      history: transcript.messages.map(textOf),
      context: contextOf(app.service),
      cards: transcript.items.filter((item) => item.kind !== "message").length,
      tokens: app.service.getSessionUsage().totalTokens ?? 0,
      busy: app.service.isTurnInFlight() || app.service.isStreaming(),
      compacting: app.compacting && app.runs.some((run) => !run.settled),
      contextAtCompact: app.contextAtCompact,
    };
  },
});

interface State {
  history: string[];
  /** The billed total of the current chat so far. */
  total: number;
  swapped: boolean;
  stoppedContext: string[] | null;
}

export default test<Act, State, { compaction: typeof compactionHost }>({
  id: "compaction-stop-swap-rewind",
  description: "a /compact under Stop, chat swap, rewind and reload never changes the history or the bill",
  maxSteps: 14,
  bug: BUG_REWIND_TOO_FAR,
  hosts: { compaction: compactionHost },

  state: () => ({ history: [], total: 0, swapped: false, stoppedContext: null }),

  choices(w): Choice<Act>[] {
    const snap = w.snapshots.compaction;
    if (snap.compacting) {
      return [
        choice<Act>({ op: "finish" }, 4),
        choice<Act>({ op: "stop" }, 2),
        choice<Act>({ op: "swap" }),
      ];
    }
    if (snap.busy) return [choice<Act>({ op: "finish" })];
    return [
      generated("send", g.object({ op: "send", text: g.alphanumeric({ minLen: 1, maxLen: 6 }) }), 4),
      choice<Act>({ op: "compact" }, 3),
      choice<Act>({ op: "rewind", keep: 0 }),
      choice<Act>({ op: "rewind", keep: 1 }),
      choice<Act>({ op: "rewind", keep: 2 }),
      choice<Act>({ op: "rewind", keep: 3 }),
      choice<Act>({ op: "reload" }),
      choice<Act>({ op: "swap" }),
    ];
  },

  act(w, a) {
    const snap = w.snapshots.compaction;
    const state = w.state;
    state.total = Math.max(state.total, snap.tokens);
    state.swapped = a.op === "swap";
    state.stoppedContext = a.op === "stop" && snap.compacting ? snap.contextAtCompact : null;
    if (a.op === "send") state.history.push(a.text);
    if (a.op === "finish" && snap.busy && !snap.compacting) state.history.push(ANSWER);
    if (a.op === "rewind") state.history = state.history.slice(0, a.keep);
    if (a.op === "swap") {
      state.history = [];
      state.total = 0;
    }
    w.hosts.compaction.send(a);
  },

  check(w) {
    const snap = w.snapshots.compaction;
    if (snap.busy && !snap.compacting) return;
    expect([...snap.history], "history-is-a-plain-list").toEqual([...w.state.history]);
    if (w.state.stoppedContext) expect([...snap.context], "stop-leaves-the-context").toEqual([...w.state.stoppedContext]);
    if (w.state.swapped) assert(snap.cards === 0 && snap.context.length === 0, "swap-gets-nothing", "a swapped-in chat shows a card or a summary");
    assert(snap.tokens >= w.state.total, "total-never-decreases", `the billed total fell from ${w.state.total} to ${snap.tokens}`);
  },
});
