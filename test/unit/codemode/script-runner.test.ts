import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_MESSAGE_BYTES, TERMINATE_GRACE_MS, TIMEOUT_MS } from "../../../src/codemode/limits";
import type { HostMessage } from "../../../src/codemode/protocol";
import { runScript, type HostCallReply, type ScriptRunRequest, type WorkerEventLike, type WorkerLike } from "../../../src/codemode/script-runner";

type Listener = (event: WorkerEventLike) => void;

/** A worker whose side is scripted by the test: it sees what the plugin posts and answers as the test says. */
class FakeWorker implements WorkerLike {
  readonly posted: HostMessage[] = [];
  terminated = 0;
  private readonly listeners = new Map<string, Set<Listener>>();
  constructor(private readonly onPost: (worker: FakeWorker, message: HostMessage) => void = () => undefined) {}
  postMessage(message: HostMessage): void {
    this.posted.push(message);
    this.onPost(this, message);
  }
  terminate(): void {
    this.terminated += 1;
  }
  addEventListener(type: string, listener: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  listenerCount(): number {
    return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);
  }
  send(data: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) listener({ data });
  }
  fail(message: string): void {
    for (const listener of this.listeners.get("error") ?? []) listener({ message });
  }
}

function start(worker: FakeWorker, request: Partial<ScriptRunRequest> = {}) {
  const hostCalls: Array<{ tool: string; args: unknown; signal: AbortSignal }> = [];
  const outcome = runScript(
    {
      source: "return 1",
      toolNames: ["read"],
      hostCall: async (tool, args, signal): Promise<HostCallReply> => {
        hostCalls.push({ tool, args, signal });
        return { ok: true, value: { text: "note" } };
      },
      ...request,
    },
    {
      createWorker: () => worker,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
    },
  );
  return { outcome, hostCalls };
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("script runner", () => {
  it("starts the run after ready, answers each call, and ends at done", async () => {
    const worker = new FakeWorker((self, message) => {
      if (message.type === "run") self.send({ type: "call", seq: 1, tool: "read", args: { path: "a.md" } });
      if (message.type === "reply") self.send({ type: "done", result: { ok: true, value: { count: 3 } } });
    });
    const { outcome, hostCalls } = start(worker);
    worker.send({ type: "ready" });
    const result = await outcome;
    expect(result).toMatchObject({ status: "ok", value: { count: 3 } });
    expect(hostCalls.map(({ tool, args }) => ({ tool, args }))).toEqual([{ tool: "read", args: { path: "a.md" } }]);
    expect(worker.posted.map((message) => message.type)).toEqual(["run", "reply"]);
    expect(worker.posted[1]).toEqual({ type: "reply", seq: 1, ok: true, value: { text: "note" } });
    expect(worker.terminated).toBe(1);
    expect(worker.listenerCount()).toBe(0);
  });

  it("a frozen worker is terminated at TIMEOUT_MS + TERMINATE_GRACE_MS, not before (I-6)", async () => {
    const worker = new FakeWorker();
    const { outcome } = start(worker);
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(worker.posted.map((message) => message.type)).toEqual(["run"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.posted.at(-1)).toEqual({ type: "abort" });
    await vi.advanceTimersByTimeAsync(TERMINATE_GRACE_MS - 1);
    expect(worker.terminated).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.terminated).toBe(1);
    expect(await outcome).toMatchObject({ status: "timeout", durationMs: TIMEOUT_MS + TERMINATE_GRACE_MS });
  });

  it("a worker that never gets ready is also terminated by the watchdog", async () => {
    const worker = new FakeWorker();
    const { outcome } = start(worker);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + TERMINATE_GRACE_MS);
    expect(await outcome).toMatchObject({ status: "timeout" });
    expect(worker.terminated).toBe(1);
  });

  it("Stop aborts the in-flight call, then terminates after the grace time", async () => {
    const controller = new AbortController();
    let callSignal: AbortSignal | undefined;
    const worker = new FakeWorker((self, message) => {
      if (message.type === "run") self.send({ type: "call", seq: 1, tool: "read", args: {} });
    });
    const { outcome } = start(worker, {
      signal: controller.signal,
      hostCall: (_tool, _args, signal) => {
        callSignal = signal;
        return new Promise(() => undefined);
      },
    });
    worker.send({ type: "ready" });
    await flush();
    controller.abort();
    expect(callSignal?.aborted).toBe(true);
    expect(worker.posted.at(-1)).toEqual({ type: "abort" });
    await vi.advanceTimersByTimeAsync(TERMINATE_GRACE_MS);
    expect(await outcome).toMatchObject({ status: "stopped" });
    expect(worker.terminated).toBe(1);
  });

  it("a worker that settles after Stop ends the run at once, as stopped", async () => {
    const controller = new AbortController();
    const worker = new FakeWorker((self, message) => {
      if (message.type === "abort") self.send({ type: "done", result: { ok: false, kind: "Aborted", message: "The run was stopped." } });
    });
    const { outcome } = start(worker, { signal: controller.signal });
    worker.send({ type: "ready" });
    controller.abort();
    expect(await outcome).toMatchObject({ status: "stopped" });
    expect(worker.terminated).toBe(1);
  });

  it("a stopped run posts no reply for a call that finishes later", async () => {
    const controller = new AbortController();
    let answer: (reply: HostCallReply) => void = () => undefined;
    const worker = new FakeWorker((self, message) => {
      if (message.type === "run") self.send({ type: "call", seq: 1, tool: "read", args: {} });
    });
    const { outcome } = start(worker, { signal: controller.signal, hostCall: () => new Promise((resolve) => (answer = resolve)) });
    worker.send({ type: "ready" });
    await flush();
    controller.abort();
    answer({ ok: true, value: "late" });
    await flush();
    expect(worker.posted.some((message) => message.type === "reply")).toBe(false);
    await vi.advanceTimersByTimeAsync(TERMINATE_GRACE_MS);
    await outcome;
  });

  it.each(["stopped", "timeout"] as const)("calls the worker sent before it saw the abort do not change a %s run", async (status) => {
    const controller = new AbortController();
    const worker = new FakeWorker();
    const { outcome, hostCalls } = start(worker, { signal: controller.signal });
    worker.send({ type: "ready" });
    if (status === "stopped") controller.abort();
    else await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    // A program with parallel calls: these messages were on their way when the abort was posted.
    for (const seq of [1, 2, 3]) worker.send({ type: "call", seq, tool: "read", args: {} });
    await vi.advanceTimersByTimeAsync(TERMINATE_GRACE_MS);
    expect(await outcome).toMatchObject({ status });
    expect(hostCalls).toEqual([]);
    expect(worker.terminated).toBe(1);
  });

  it.each(["stopped", "timeout"] as const)("a broken message or a worker error does not change a %s run", async (status) => {
    for (const break_ of [
      (worker: FakeWorker) => worker.send({ type: "done", result: { ok: false, kind: "ExecutionFailure", message: "x".repeat(MAX_MESSAGE_BYTES) } }),
      (worker: FakeWorker) => worker.send({ type: "eval" }),
      (worker: FakeWorker) => worker.fail("out of memory"),
    ]) {
      const controller = new AbortController();
      const worker = new FakeWorker();
      const { outcome } = start(worker, { signal: controller.signal });
      worker.send({ type: "ready" });
      if (status === "stopped") controller.abort();
      else await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
      break_(worker);
      await vi.advanceTimersByTimeAsync(TERMINATE_GRACE_MS);
      expect(await outcome).toMatchObject({ status });
      expect(await outcome).not.toHaveProperty("error");
      expect(worker.terminated).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("an already stopped signal never starts a worker", async () => {
    const controller = new AbortController();
    controller.abort();
    let created = 0;
    const result = await runScript(
      { source: "1", toolNames: [], hostCall: async () => ({ ok: true, value: null }), signal: controller.signal },
      { createWorker: () => ((created += 1), new FakeWorker()), setTimer: setTimeout, clearTimer: () => undefined, now: Date.now },
    );
    expect(result.status).toBe("stopped");
    expect(created).toBe(0);
  });

  it.each([
    ["a call to an undeclared tool", { type: "call", seq: 1, tool: "write", args: { path: "a.md", content: "x" } }],
    ["a call out of order", { type: "call", seq: 2, tool: "read", args: {} }],
    ["a call with bad args", { type: "call", seq: 1, tool: "read", args: "a.md" }],
    ["an unknown message", { type: "eval", source: "1" }],
    ["a second ready", { type: "ready" }],
  ])("%s terminates the worker and never runs a tool (I-10)", async (_name, data) => {
    const worker = new FakeWorker();
    const { outcome, hostCalls } = start(worker);
    worker.send({ type: "ready" });
    worker.send(data);
    const result = await outcome;
    expect(result).toMatchObject({ status: "script-error", error: { kind: "Internal" } });
    expect(hostCalls).toEqual([]);
    expect(worker.terminated).toBe(1);
  });

  it("a call before the run starts is invalid", async () => {
    const worker = new FakeWorker();
    const { outcome, hostCalls } = start(worker);
    worker.send({ type: "call", seq: 1, tool: "read", args: {} });
    expect(await outcome).toMatchObject({ status: "script-error", error: { kind: "Internal" } });
    expect(hostCalls).toEqual([]);
  });

  it("a worker error ends the run as an internal script error", async () => {
    const worker = new FakeWorker();
    const { outcome } = start(worker);
    worker.fail("Uncaught SyntaxError");
    expect(await outcome).toMatchObject({ status: "script-error", error: { kind: "Internal", message: "The script worker failed: Uncaught SyntaxError" } });
    expect(worker.terminated).toBe(1);
  });

  it("a worker that cannot run the engine rejects the run", async () => {
    const worker = new FakeWorker();
    const { outcome } = start(worker);
    worker.send({ type: "unavailable", reason: "this app lacks crypto.randomUUID." });
    expect(await outcome).toMatchObject({ status: "rejected", error: { kind: "Unavailable" } });
    expect(worker.terminated).toBe(1);
  });

  it("a worker that cannot be created rejects the run", async () => {
    const result = await runScript(
      { source: "1", toolNames: [], hostCall: async () => ({ ok: true, value: null }) },
      {
        createWorker: () => {
          throw new Error("CSP blocks blob: workers");
        },
        setTimer: setTimeout,
        clearTimer: () => undefined,
        now: Date.now,
      },
    );
    expect(result).toMatchObject({ status: "rejected", error: { kind: "Unavailable", message: expect.stringContaining("CSP blocks blob: workers") } });
  });

  it("maps the engine's own outcomes: a timeout, an error with its kind", async () => {
    const timeout = new FakeWorker((self, message) => {
      if (message.type === "run") self.send({ type: "done", result: { ok: false, kind: "TimeoutExceeded", message: "Execution timed out." } });
    });
    const run1 = start(timeout);
    timeout.send({ type: "ready" });
    expect(await run1.outcome).toMatchObject({ status: "timeout" });

    const error = new FakeWorker((self, message) => {
      if (message.type === "run") self.send({ type: "done", result: { ok: false, kind: "NotDeclared", message: "NotDeclared: tools.write" } });
    });
    const run2 = start(error);
    error.send({ type: "ready" });
    expect(await run2.outcome).toMatchObject({ status: "script-error", error: { kind: "NotDeclared" } });
  });

  it("a host call that throws answers the program with a ToolFailed error", async () => {
    const worker = new FakeWorker((self, message) => {
      if (message.type === "run") self.send({ type: "call", seq: 1, tool: "read", args: {} });
      if (message.type === "reply") self.send({ type: "done", result: { ok: true, value: null } });
    });
    const { outcome } = start(worker, {
      hostCall: async () => {
        throw new Error("bug");
      },
    });
    worker.send({ type: "ready" });
    await outcome;
    expect(worker.posted[1]).toEqual({ type: "reply", seq: 1, ok: false, error: "ToolFailed: bug" });
  });

  it("messages after the end are ignored", async () => {
    const worker = new FakeWorker((self, message) => {
      if (message.type === "run") self.send({ type: "done", result: { ok: true, value: 1 } });
    });
    const { outcome, hostCalls } = start(worker);
    worker.send({ type: "ready" });
    await outcome;
    worker.send({ type: "call", seq: 1, tool: "read", args: {} });
    await flush();
    expect(hostCalls).toEqual([]);
    expect(worker.terminated).toBe(1);
  });
});
