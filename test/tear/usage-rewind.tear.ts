import { assert, choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import { isSummaryMessage } from "../../src/agent/compaction";
import type { AgentService } from "../../src/agent/agent-service";
import { FakeAdapter } from "../support/fake-adapter";
import { flush, makeService, untilInFlight, type Run } from "./service-host";

/**
 * Compaction against rewind: the billed total.
 *
 * Money already spent never comes back. Whatever the order of sends, answers,
 * compactions, rewinds (to any point, also to zero), reloads from the file,
 * the session's token total must follow a plain rule: an answer adds what it
 * billed, a compaction adds at most its own summary call, and a rewind or a
 * reload changes nothing. The live service and a fresh service over the same
 * file must show the same total. Run: npm run test:tear -- usage-rewind.
 * --plant-bug makes the host drop the carried usage after a rewind.
 */

/** A model with a known context window, so a compaction can run. */
const COMPACTABLE = {
  provider: "openai-compatible",
  openaiCompatibleModel: "tear-model",
  openaiCompatibleBaseUrl: "http://127.0.0.1:9/v1",
  openaiCompatibleContextWindow: 128_000,
} as const;

type Act =
  | { op: "send"; text: string }
  | { op: "finish" }
  | { op: "compact" }
  | { op: "rewind"; keep: number }
  | { op: "reload" };

interface Snap {
  tokens: number;
  messages: number;
  summaries: number;
  lastCompact: string;
  streaming: boolean;
  inFlight: boolean;
}

interface App {
  service: AgentService;
  adapter: FakeAdapter;
  runs: Run[];
  pending: Array<Promise<void>>;
  lastCompact?: string;
}

const BUG_RETURN_SPEND = "rewind-returns-spend";

const usageHost = host({
  async open(): Promise<App> {
    const adapter = new FakeAdapter();
    const runs: Run[] = [];
    const service = makeService(adapter, runs, COMPACTABLE);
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
        // Long enough that a summary is smaller than the conversation it replaces.
        track(app.service.sendPrompt(`${a.text} ${"filler ".repeat(120)}`));
        await untilInFlight(app.service);
        return;
      case "finish":
        app.runs.find((run) => !run.settled)?.finish();
        await flush();
        return;
      case "compact": {
        // The summary call is a model call too: the test finishes it when it starts.
        const done = app.service.compactNow().catch(() => undefined);
        track(done);
        for (let i = 0; i < 60; i++) {
          app.runs.find((run) => !run.settled)?.finish();
          await flush(2);
        }
        const result = await done;
        app.lastCompact = result ? `${result.compacted}` + ("message" in result ? `: ${result.message}` : "") : "";
        return;
      }
      case "rewind":
        await app.service.truncateMessages(a.keep).catch(() => undefined);
        await flush(6);
        if (ctx.bug === BUG_RETURN_SPEND) {
          // Planted: the host reloads the file after dropping its carried usage, as a lossy rewrite would.
          const path = app.service.getSessionInfo()?.path;
          if (path) {
            const raw = app.adapter.files.get(path) ?? "";
            const stripped = raw
              .split("\n")
              .map((line) => {
                if (!line.trim()) return line;
                const entry = JSON.parse(line) as { rewoundUsage?: unknown; message?: { rewoundUsage?: unknown } };
                delete entry.rewoundUsage;
                if (entry.message) delete entry.message.rewoundUsage;
                return JSON.stringify(entry);
              })
              .join("\n");
            app.adapter.files.set(path, stripped);
            const fresh = makeService(app.adapter, app.runs, COMPACTABLE);
            await fresh.initialize();
            await fresh.loadSession(path);
            app.service = fresh;
          }
        }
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
    return {
      tokens: app.service.getSessionUsage().totalTokens ?? 0,
      messages: app.service.getMessages().length,
      lastCompact: app.lastCompact ?? "",
      summaries: app.service.getMessages().filter((message) => isSummaryMessage(message)).length,
      streaming: app.service.isStreaming(),
      inFlight: app.service.isTurnInFlight(),
    };
  },
});

interface State {
  /** The total after the last step: money spent is never given back. */
  total: number;
  last: Act["op"] | "";
  answers: number;
  /** The total before the last action. */
  before: number;
}

export default test<Act, State, { usage: typeof usageHost }>({
  id: "usage-compaction-rewind",
  description: "sends, answers, compactions, rewinds and reloads never lower the session's billed total, and a rewind or reload never raises it",
  maxSteps: 14,
  bug: BUG_RETURN_SPEND,
  hosts: { usage: usageHost },

  state: () => ({ total: 0, last: "", answers: 0, before: 0 }),

  choices(w): Choice<Act>[] {
    const snap = w.snapshots.usage;
    const busy = snap.inFlight || snap.streaming;
    const out: Choice<Act>[] = [choice<Act>({ op: "finish" }, busy ? 3 : 1)];
    if (busy) return out;
    out.push(
      generated("send", g.object({ op: "send", text: g.alphanumeric({ minLen: 1, maxLen: 6 }) }), 3),
      choice<Act>({ op: "compact" }, 2),
      choice<Act>({ op: "rewind", keep: 0 }),
      choice<Act>({ op: "rewind", keep: 1 }),
      choice<Act>({ op: "rewind", keep: 2 }),
      choice<Act>({ op: "reload" }),
    );
    return out;
  },

  act(w, a) {
    const snap = w.snapshots.usage;
    const busy = snap.inFlight || snap.streaming;
    w.state.before = snap.tokens;
    w.state.total = Math.max(w.state.total, snap.tokens);
    w.state.last = a.op === "send" && busy ? "" : a.op;
    if (a.op === "finish" && busy) w.state.answers += 1;
    w.hosts.usage.send(a);
  },

  check(w) {
    const snap = w.snapshots.usage;
    if (snap.streaming || snap.inFlight) return;
    assert(snap.tokens >= w.state.total, "total-never-decreases", `the billed total fell from ${w.state.total} to ${snap.tokens}`);
    if (w.state.last === "rewind" || w.state.last === "reload") {
      expect(snap.tokens, "rewind-or-reload-keeps-the-total").toEqual(w.state.before);
    }
  },
});
