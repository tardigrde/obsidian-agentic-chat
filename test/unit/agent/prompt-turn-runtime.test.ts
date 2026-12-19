import { describe, expect, it } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { AgentPromptTurnRuntime } from "../../../src/agent/prompt-turn-runtime";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";

interface Harness {
  runtime: AgentPromptTurnRuntime;
  agent: Agent;
  events: string[];
}

function harness(overrides: {
  settings?: Partial<AgenticChatSettings>;
  hasApiKey?: boolean;
  isStreaming?: boolean;
  sessionCostUsd?: number;
  refreshConfiguration?: (signal?: AbortSignal) => Promise<void>;
  maybeCompact?: (signal?: AbortSignal) => Promise<string | undefined | void>;
  onTurnStart?: () => void;
  overrideToken?: () => number;
  consumeOverrides?: (token?: number) => void;
} = {}): Harness {
  const settings: AgenticChatSettings = {
    ...DEFAULT_SETTINGS,
    ...overrides.settings,
    notifications: {
      ...DEFAULT_SETTINGS.notifications,
      ...(overrides.settings?.notifications ?? {}),
    },
  };
  const events: string[] = [];
  const agent = { state: { isStreaming: overrides.isStreaming ?? false } } as Agent;
  const runtime = new AgentPromptTurnRuntime({
    conversation: {
      requireAgent: () => agent,
      refreshConfiguration: async (signal?: AbortSignal) => {
        if (overrides.refreshConfiguration) {
          await overrides.refreshConfiguration(signal);
          return;
        }
        events.push("refresh");
      },
    },
    errors: {
      clearError: () => {
        events.push("clear-error");
      },
      setError: (error) => {
        events.push(`set-error:${error instanceof Error ? error.message : String(error)}`);
      },
      setErrorMessage: (message) => {
        events.push(`set-error-message:${message}`);
      },
    },
    getSettings: () => settings,
    hasApiKey: () => overrides.hasApiKey ?? true,
    getSessionCostUsd: () => overrides.sessionCostUsd ?? 0,
    maybeCompact: overrides.maybeCompact ?? (async () => {
      events.push("compact");
    }),
    onTurnStart: overrides.onTurnStart,
    overrideToken: overrides.overrideToken,
    consumeOverrides: (token) => {
      if (overrides.consumeOverrides) overrides.consumeOverrides(token);
      else events.push("consume-overrides");
    },
    notifyChange: () => {
      events.push("notify");
    },
  });
  return { runtime, agent, events };
}

describe("AgentPromptTurnRuntime", () => {
  it("refreshes, compacts, runs, consumes overrides, and notifies around a successful turn", async () => {
    const { runtime, agent, events } = harness();

    await runtime.run(async (received) => {
      expect(received).toBe(agent);
      events.push("run");
    });

    expect(events).toEqual([
      "refresh",
      "compact",
      "clear-error",
      "notify",
      "run",
      "consume-overrides",
      "notify",
      "notify",
    ]);
  });

  it("A04-M6: consumes only the override token captured when the turn started", async () => {
    let token = 1;
    const seen: Array<number | undefined> = [];
    const { runtime } = harness({ overrideToken: () => token, consumeOverrides: (value) => { seen.push(value); } });
    await runtime.run(async () => {
      token = 2;
    });
    expect(seen).toEqual([1]);
  });

  it("blocks before refresh without consuming one-shot overrides", async () => {
    const { runtime, events } = harness({ hasApiKey: false });

    await runtime.run(async () => {
      events.push("run");
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatch(/^set-error-message:Add a openrouter API key/);
    expect(events[1]).toBe("notify");
  });

  it("captures run errors and still consumes one-shot overrides", async () => {
    const { runtime, events } = harness();

    await runtime.run(async () => {
      events.push("run");
      throw new Error("boom");
    });

    expect(events).toEqual([
      "refresh",
      "compact",
      "clear-error",
      "notify",
      "run",
      "set-error:boom",
      "consume-overrides",
      "notify",
      "notify",
    ]);
  });

  it("rejects a second run while the first is still before its first await", async () => {
    let release!: () => void;
    let starts = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { runtime, events } = harness({
      refreshConfiguration: async () => {
        events.push("refresh");
        await gate;
      },
      onTurnStart: () => {
        starts += 1;
      },
    });

    let runs = 0;
    const first = runtime.run(async () => {
      runs += 1;
    });
    const second = runtime.run(async () => {
      runs += 1;
    });
    release();

    const secondOutcome = await second.then(
      () => "resolved",
      () => "rejected",
    );
    await first;
    expect(secondOutcome).toBe("resolved");
    expect(runs).toBe(1);
    expect(starts).toBe(1);
    expect(events.some((event) => event.startsWith("set-error-message:A turn is already starting."))).toBe(true);
  });

  it("A09-M11: Stop after refresh resolves skips compaction and the run", async () => {
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const refresh = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { runtime, events } = harness({
      refreshConfiguration: async () => {
        started();
        await refresh;
      },
    });

    const pending = runtime.run(async () => {
      events.push("run");
    });
    await startedPromise;
    runtime.cancelPreparation();
    release();
    await pending;

    expect(events).not.toContain("compact");
    expect(events).not.toContain("run");
    expect(events.some((event) => event.startsWith("set-error"))).toBe(false);
    expect(runtime.isInFlight()).toBe(false);
  });

  it("A09-M11: Stop during compaction aborts its signal and skips the run", async () => {
    let seenSignal: AbortSignal | undefined;
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { runtime, events } = harness({
      maybeCompact: async (signal) => {
        seenSignal = signal;
        started();
        await gate;
      },
    });

    const pending = runtime.run(async () => {
      events.push("run");
    });
    await startedPromise;
    runtime.cancelPreparation();
    expect(seenSignal?.aborted).toBe(true);
    release();
    await pending;

    expect(events).not.toContain("run");
    expect(runtime.isInFlight()).toBe(false);
  });

  it("A09-M11: Stop during preparation aborts discovery and skips compaction and the run", async () => {
    let seenSignal: AbortSignal | undefined;
    const { runtime, events } = harness({
      refreshConfiguration: (signal) =>
        new Promise<void>((_resolve, reject) => {
          seenSignal = signal;
          signal?.addEventListener("abort", () => reject(new Error("Aborted.")), { once: true });
        }),
    });

    const pending = runtime.run(async () => {
      events.push("run");
    });
    await Promise.resolve();
    expect(seenSignal).toBeDefined();
    runtime.cancelPreparation();
    await pending;

    expect(seenSignal?.aborted).toBe(true);
    expect(events).not.toContain("compact");
    expect(events).not.toContain("run");
    expect(events.some((event) => event.startsWith("set-error"))).toBe(false);
    expect(runtime.isInFlight()).toBe(false);
  });
});
