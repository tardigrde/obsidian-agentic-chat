import { choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { AgentService } from "../../src/agent/agent-service";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { FakeAdapter } from "../support/fake-adapter";

/**
 * Tear trial, phase 2 (2026-12-11): steering conservation.
 *
 * Every text the user sends or steers must end in exactly one place: the
 * transcript once, the undelivered-drain once, or discarded by an explicit
 * session swap while undelivered. Actions mirror the gaps the stress-test
 * round found around agent-service-steering.test.ts (steer + swap while
 * streaming, held steer + abort, drain-after-swap). Host is a minimal
 * inline copy of the controlledStreamFn/makeService harness pieces so no
 * Vitest code loads under Bun. Run: npm run test:tear:steering.
 */

type Act =
  | { op: "send"; text: string }
  | { op: "steer"; text: string }
  | { op: "finish" }
  | { op: "abort" }
  | { op: "swap" };

interface Snap {
  transcript: string[];
  drainedAll: string[];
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
  drainedAll: string[];
}

function controlledFrom(runs: Run[]): StreamFn {
  return ((model: Model<"openai-completions">, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "answer" }],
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
    const abortRun = () => {
      if (run.settled) return;
      run.settled = true;
      const aborted = { ...message, content: [], stopReason: "aborted" as const, errorMessage: "Request was aborted" };
      stream.push({ type: "error", reason: "aborted", error: aborted });
      stream.end(aborted);
    };
    runs.push(run);
    if (options?.signal?.aborted) abortRun();
    else options?.signal?.addEventListener("abort", abortRun, { once: true });
    return stream;
  }) as unknown as StreamFn;
}

async function flush(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** Send/steer preparation is async (resource reload, session load): wait until the turn registers in flight. */
async function untilInFlight(app: App): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (app.service.isTurnInFlight()) return;
    await flush(1);
  }
}

const steeringHostSpec = {
  async open(): Promise<App> {
    const adapter = new FakeAdapter();
    const runs: Run[] = [];
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const service = new AgentService({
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
    const app: App = { service, adapter, runs, pending: [], drainedAll: [] };
    await service.initialize();
    return app;
  },

  act(app: App, a: Act) {
    const track = (pending: Promise<void>) => {
      pending.catch(() => undefined);
      app.pending.push(pending);
    };
    switch (a.op) {
      case "send":
        track(app.service.sendPrompt(a.text));
        return untilInFlight(app);
      case "steer":
        track(app.service.steerPrompt(a.text));
        return untilInFlight(app).then(() => flush(6));
      case "finish": {
        const next = app.runs.find((run) => !run.settled);
        next?.finish();
        return flush();
      }
      case "abort":
        app.service.abort();
        return flush();
      case "swap":
        track(app.service.newSession());
        return flush();
    }
  },

  async observe(app: App): Promise<Snap> {
    // Let run-to-run preparation finish so a between-runs gap is not read
    // as quiescence.
    await flush(30);
    // Taking undelivered steers is itself an act-side drain; accumulate so
    // the check can partition every accepted text exactly once.
    app.drainedAll.push(...app.service.takeUndeliveredSteers());
    const texts = app.service
      .getMessages()
      .filter((m) => m.role === "user")
      .map((m) => {
        const content = (m as { content: unknown }).content;
        if (typeof content === "string") return content;
        return (content as Array<{ type: string; text?: string }>)
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n");
      });
    return {
      transcript: texts,
      drainedAll: [...app.drainedAll],
      streaming: app.service.isStreaming(),
      inFlight: app.service.isTurnInFlight(),
    };
  },
};

const steeringHost = host(steeringHostSpec);

interface State {
  accepted: string[];
  postSwapAccepted: string[];
  discardedBySwap: string[];
}

const sorted = (values: string[]) => [...values].sort();

export default test<Act, State, { steering: typeof steeringHost }>({
  id: "steering-conservation",
  description: "every sent or steered text lands exactly once: transcript, drained undelivered, or discarded by a session swap",
  maxSteps: 10,
  hosts: { steering: steeringHost },

  state: () => ({ accepted: [], postSwapAccepted: [], discardedBySwap: [] }),

  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [
      generated("steer", g.object({ op: "steer", text: g.alphanumeric({ minLen: 1, maxLen: 6 }) }), 3),
      choice<Act>({ op: "finish" }, 3),
      choice<Act>({ op: "abort" }),
      choice<Act>({ op: "swap" }),
    ];
    // sendPrompt is only called while idle in production (prompt-turn-runtime
    // refuses a second send while a turn is in flight); steerPrompt is the
    // in-flight path. Mirror that contract here.
    if (!w.snapshots.steering.inFlight) {
      out.push(generated("send", g.object({ op: "send", text: g.alphanumeric({ minLen: 1, maxLen: 6 }) }), 2));
    }
    return out;
  },

  act(w, a) {
    if (a.op === "send" || a.op === "steer") {
      w.state.accepted.push(a.text);
      w.state.postSwapAccepted.push(a.text);
    }
    if (a.op === "swap") {
      // Texts already delivered into the OLD transcript die with the old
      // session: count them as left behind by the swap. Texts not yet
      // delivered must surface in drainedAll after the swap (the session
      // clear keeps held steers as undelivered) — the partition check
      // catches them if they never do. Multiset accounting throughout.
      const snap = w.snapshots.steering;
      const accounted = new Map<string, number>();
      for (const text of [...snap.drainedAll, ...w.state.discardedBySwap]) {
        accounted.set(text, (accounted.get(text) ?? 0) + 1);
      }
      const inOldTranscript = new Map<string, number>();
      for (const text of snap.transcript) inOldTranscript.set(text, (inOldTranscript.get(text) ?? 0) + 1);
      for (const text of w.state.accepted) {
        const left = accounted.get(text) ?? 0;
        if (left > 0) {
          accounted.set(text, left - 1);
          continue;
        }
        const delivered = inOldTranscript.get(text) ?? 0;
        if (delivered > 0) {
          inOldTranscript.set(text, delivered - 1);
          w.state.discardedBySwap.push(text);
        }
      }
      w.state.postSwapAccepted = [];
    }
    w.hosts.steering.send(a);
  },

  check(w) {
    const snap = w.snapshots.steering;
    // No pre-swap text may appear in the new session's transcript.
    for (const text of snap.transcript) {
      expect(w.state.postSwapAccepted.includes(text), "no-pre-swap-text").toEqual(true);
    }
    if (snap.streaming || snap.inFlight) return;
    const landed = [...snap.transcript, ...snap.drainedAll, ...w.state.discardedBySwap];
    expect(sorted(landed), "steering-partition").toEqual(sorted([...w.state.accepted]));
  },
});
