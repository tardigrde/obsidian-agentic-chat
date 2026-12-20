import { choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { AgentService } from "../../src/agent/agent-service";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { FakeAdapter } from "../support/fake-adapter";

/**
 * Edit and rewind.
 *
 * "Edit and resend" rewinds the conversation to just before a message, in
 * memory and on disk, then sends the new text. Whatever the order of sends,
 * answers, rewinds, reloads from the file and session swaps, the transcript
 * must equal what a plain list says: a rewind keeps the first N messages, a
 * send adds the text, an answer adds one reply, a swap starts empty. A
 * reload must give the same transcript as the live service: memory and file
 * agree. Run: npm run test:tear -- rewind. --plant-bug makes the host rewind
 * one message too far.
 */

type Act =
  | { op: "send"; text: string }
  | { op: "finish" }
  | { op: "rewind"; keep: number }
  | { op: "reload" }
  | { op: "swap" };

interface Line {
  role: string;
  text: string;
}

interface Snap {
  transcript: Line[];
  streaming: boolean;
  inFlight: boolean;
}

interface Run {
  finish: () => void;
  settled: boolean;
}

interface App {
  service: AgentService;
  adapter: FakeAdapter;
  runs: Run[];
  pending: Array<Promise<void>>;
}

const BUG_REWIND_TOO_FAR = "rewind-keeps-one-extra";
const ANSWER = "answer";

function controlledFrom(runs: Run[]): StreamFn {
  return ((model: Model<"openai-completions">, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: ANSWER }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as const,
      timestamp: 1,
    };
    const run: Run = {
      settled: false,
      finish() {
        if (run.settled) return;
        run.settled = true;
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      },
    };
    runs.push(run);
    options?.signal?.addEventListener("abort", () => run.finish(), { once: true });
    return stream;
  }) as unknown as StreamFn;
}

async function flush(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function untilInFlight(app: App): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (app.service.isTurnInFlight()) return;
    await flush(1);
  }
}

function makeService(adapter: FakeAdapter, runs: Run[]): AgentService {
  const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
  return new AgentService({
    app: {
      vault: { on: () => ({}), offref: () => {}, getAbstractFileByPath: () => null, getAllLoadedFiles: () => [] },
      workspace: {},
    } as never,
    getSettings: () => settings,
    getMode: () => "safe",
    sessionManager: new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry()),
    confirmToolCall: async () => ({ approved: true, remember: false }),
    streamFn: controlledFrom(runs),
  });
}

function lines(service: AgentService): Line[] {
  return service.getMessages().map((message) => {
    const content = (message as { content: unknown }).content;
    const text =
      typeof content === "string"
        ? content
        : (content as Array<{ type: string; text?: string }>)
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n");
    return { role: message.role, text };
  });
}

const rewindHost = host({
  async open(): Promise<App> {
    const adapter = new FakeAdapter();
    const runs: Run[] = [];
    const service = makeService(adapter, runs);
    await service.initialize();
    return { service, adapter, runs, pending: [] };
  },

  async act(app: App, a: Act, ctx) {
    const track = (pending: Promise<unknown>) => {
      pending.catch(() => undefined);
      app.pending.push(pending as Promise<void>);
    };
    switch (a.op) {
      case "send":
        track(app.service.sendPrompt(a.text));
        await untilInFlight(app);
        return;
      case "finish":
        app.runs.find((run) => !run.settled)?.finish();
        await flush();
        return;
      case "rewind": {
        const keep = ctx.bug === BUG_REWIND_TOO_FAR ? a.keep + 1 : a.keep;
        await app.service.truncateMessages(keep).catch(() => undefined);
        await flush(6);
        return;
      }
      case "reload": {
        const path = app.service.getSessionInfo()?.path;
        if (!path) return;
        // A fresh service over the same files: what a restart would read.
        const fresh = makeService(app.adapter, app.runs);
        await fresh.initialize();
        await fresh.loadSession(path);
        app.service = fresh;
        await flush(6);
        return;
      }
      case "swap":
        track(app.service.newSession());
        await flush();
        return;
    }
  },

  async observe(app: App): Promise<Snap> {
    await flush(30);
    return {
      transcript: lines(app.service),
      streaming: app.service.isStreaming(),
      inFlight: app.service.isTurnInFlight(),
    };
  },
});

interface State {
  expected: Line[];
}

export default test<Act, State, { rewind: typeof rewindHost }>({
  id: "rewind-and-reload",
  description: "sends, answers, rewinds, reloads from the file and swaps keep the transcript equal to a plain list",
  maxSteps: 12,
  bug: BUG_REWIND_TOO_FAR,
  hosts: { rewind: rewindHost },

  state: () => ({ expected: [] }),

  choices(w): Choice<Act>[] {
    const snap = w.snapshots.rewind;
    const busy = snap.inFlight || snap.streaming;
    const out: Choice<Act>[] = [choice<Act>({ op: "finish" }, busy ? 3 : 1)];
    if (busy) return out;
    out.push(
      generated("send", g.object({ op: "send", text: g.alphanumeric({ minLen: 1, maxLen: 6 }) }), 3),
      choice<Act>({ op: "rewind", keep: 0 }),
      choice<Act>({ op: "rewind", keep: 1 }),
      choice<Act>({ op: "rewind", keep: 2 }),
      choice<Act>({ op: "rewind", keep: 3 }),
      choice<Act>({ op: "reload" }),
      choice<Act>({ op: "swap" }),
    );
    return out;
  },

  act(w, a) {
    const busy = w.snapshots.rewind.inFlight || w.snapshots.rewind.streaming;
    if (a.op === "send" && !busy) w.state.expected.push({ role: "user", text: a.text });
    if (a.op === "finish" && busy) w.state.expected.push({ role: "assistant", text: ANSWER });
    if (a.op === "rewind" && !busy) w.state.expected = w.state.expected.slice(0, a.keep);
    if (a.op === "swap" && !busy) w.state.expected = [];
    w.hosts.rewind.send(a);
  },

  check(w) {
    const snap = w.snapshots.rewind;
    if (snap.streaming || snap.inFlight) return;
    expect([...snap.transcript], "transcript-equals-plain-list").toEqual([...w.state.expected]);
  },
});
