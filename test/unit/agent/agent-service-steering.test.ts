import { describe, expect, it, vi } from "vitest";
import { parseSessionEntries, serializeSessionEntries } from "../../../src/session/jsonl";
import { controlledStreamFn, waitFor, userTexts, persistedMessageRoles, makeService } from "../../support/agent-service-harness";

describe("AgentService", () => {
  it("refuses steering prepared for a different session token", async () => {
    const controlled = controlledStreamFn(["answer"]);
    const { service } = makeService(controlled.streamFn);

    await service.initialize();
    const sessionToken = service.getSessionToken();
    await service.newSession();
    await service.steerPrompt("stale steering", undefined, sessionToken);

    expect(service.getError()).toMatch(/session changed while preparing this turn/i);
    expect(controlled.runs).toHaveLength(0);
    expect(userTexts(service.getMessages())).toEqual([]);
  });

  it("queues steering into an active run and persists transcript order", async () => {
    const controlled = controlledStreamFn(["first answer", "steered answer"]);
    const { service, adapter } = makeService(controlled.streamFn);

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");

    await service.steerPrompt("keep citations strict");
    controlled.runs[0].finish();
    await waitFor(() => controlled.runs.length === 2, "steered continuation");

    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "keep citations strict"]);
    controlled.runs[1].finish();
    await run;

    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(userTexts(service.getMessages())).toEqual(["initial request", "keep citations strict"]);
    await expect(persistedMessageRoles(adapter, service)).resolves.toEqual(["user", "assistant", "user", "assistant"]);
    // Auto mode needs this after a reload too: the user had not read the first answer.
    const saved = parseSessionEntries(await adapter.read(service.getSessionInfo()?.path as string));
    expect(saved.flatMap((entry) => (entry.type === "message" ? ["midTurn" in entry.message] : []))).toEqual([false, false, true, false]);
  });

  it("detaches a streaming agent before creating the next session file", async () => {
    const controlled = controlledStreamFn(["old answer"]);
    const { service, adapter, sessionManager } = makeService(controlled.streamFn);

    const run = service.sendPrompt("old request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "old active stream");

    const originalCreate = sessionManager.createSession.bind(sessionManager);
    let streamingAtCreate: boolean | undefined;
    sessionManager.createSession = async (defaults) => {
      streamingAtCreate = service.isStreaming();
      return originalCreate(defaults);
    };

    const swap = service.newSession();
    await waitFor(() => streamingAtCreate !== undefined, "new session create");
    expect(streamingAtCreate).toBe(false);

    controlled.runs[0].finish();
    await Promise.all([run, swap]);

    const newPath = service.getSessionInfo()?.path as string;
    const persisted = await adapter.read(newPath);
    expect(persisted).not.toContain("old request");
    expect(persisted).not.toContain("old answer");
  });

  it("waits for an in-flight session swap before sending", async () => {
    const controlled = controlledStreamFn(["first answer", "during swap answer"]);
    const { service, adapter, sessionManager } = makeService(controlled.streamFn);

    const first = service.sendPrompt("first request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    controlled.runs[0].finish();
    await first;
    const firstPath = service.getSessionInfo()?.path as string;

    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.newSession();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.newSession();
    const currentPath = service.getSessionInfo()?.path as string;
    expect(currentPath).not.toBe(firstPath);
    // Make the current session unambiguously the most recent so a send that
    // bypasses the swap queue cannot accidentally land in the target session.
    const currentEntries = parseSessionEntries(await adapter.read(currentPath));
    const future = Date.now() + 60_000;
    for (const entry of currentEntries) {
      if (entry.type === "message") entry.message.timestamp = future;
      else if ("timestamp" in entry) entry.timestamp = new Date(future).toISOString();
    }
    await adapter.write(currentPath, serializeSessionEntries(currentEntries));

    const originalLoad = sessionManager.loadSession.bind(sessionManager);
    let releaseLoad!: () => void;
    let markStarted!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const loadStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    sessionManager.loadSession = async (path: string) => {
      markStarted();
      await loadGate;
      return originalLoad(path);
    };

    const swap = service.loadSession(firstPath);
    await loadStarted;
    const send = service.sendPrompt("during swap");
    releaseLoad();
    await swap;
    await waitFor(() => controlled.runs.length === 2, "prompt after swap");
    controlled.runs[1].finish();
    await send;

    expect(service.getSessionInfo()?.path).toBe(firstPath);
    expect(userTexts(service.getMessages())).toEqual(["first request", "during swap"]);
    await expect(adapter.read(firstPath)).resolves.toContain("during swap");
    await expect(adapter.read(currentPath)).resolves.not.toContain("during swap");
  });

  it("clears queued steering when the user stops the active run", async () => {
    const controlled = controlledStreamFn(["will abort", "fresh answer"]);
    const { service } = makeService(controlled.streamFn);

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");

    await service.steerPrompt("do not run this after stop");
    service.abort();
    await run;

    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(userTexts(service.getMessages())).toEqual(["initial request"]);

    const next = service.sendPrompt("fresh request");
    await waitFor(() => controlled.runs.length === 2, "fresh run");
    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "fresh request"]);
    controlled.runs[1].finish();
    await next;
  });

  it("returns steering stranded by a guard end and keeps it out of the next prompt", async () => {
    const controlled = controlledStreamFn(["guarded answer", "fresh answer"]);
    const { service } = makeService(controlled.streamFn);
    const loopGuard = (service as unknown as { loopGuard: { finishTurn: () => unknown } }).loopGuard;
    const capSpy = vi.spyOn(loopGuard, "finishTurn").mockReturnValue({ action: "end" });

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    await service.steerPrompt("stranded steer");
    controlled.runs[0].finish();
    await run;
    capSpy.mockRestore();

    expect(userTexts(service.getMessages())).toEqual(["initial request"]);
    const next = service.sendPrompt("fresh request");
    await waitFor(() => controlled.runs.length === 2, "fresh run");
    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "fresh request"]);
    controlled.runs[1].finish();
    await next;
    expect(userTexts(service.getMessages())).toEqual(["initial request", "fresh request"]);

    expect(service.takeUndeliveredSteers()).toEqual(["stranded steer"]);
    expect(service.takeUndeliveredSteers()).toEqual([]);
  });

  /** Hold the next turn in its pre-stream window (in flight, not streaming) until `release` runs. */
  function holdTurnStart(service: unknown): { release: (error?: string) => void } {
    const options = (service as { promptTurns: { options: { maybeCompact: () => Promise<string | undefined> } } }).promptTurns.options;
    const original = options.maybeCompact;
    let release: (error?: string) => void = () => {};
    options.maybeCompact = () =>
      new Promise<string | undefined>((resolve) => {
        release = (error) => {
          options.maybeCompact = original;
          resolve(error);
        };
      });
    return { release: (error) => release(error) };
  }

  it("delivers a steer sent while a turn is starting, not yet streaming (B1, swallowed mobile message)", async () => {
    const controlled = controlledStreamFn(["first answer", "answer to the steer"]);
    const { service } = makeService(controlled.streamFn);
    const gate = holdTurnStart(service);

    const run = service.sendPrompt("initial request");
    await waitFor(() => service.isTurnInFlight() && !service.isStreaming(), "turn starting");
    await service.steerPrompt("held steer");
    gate.release();
    await waitFor(() => controlled.runs.length === 1, "first run");
    controlled.runs[0].finish();
    await waitFor(() => controlled.runs.length === 2, "steer run");
    controlled.runs[1].finish();
    await run;

    expect(userTexts(service.getMessages())).toEqual(["initial request", "held steer"]);
    expect(service.takeUndeliveredSteers()).toEqual([]);
  });

  it("counts a held steer as what the user wrote while the turn it waits for runs, and only until it is delivered", async () => {
    const controlled = controlledStreamFn(["first answer", "answer to the steer"]);
    const { service } = makeService(controlled.streamFn);
    const gate = holdTurnStart(service);

    const run = service.sendPrompt("delete Old.md");
    await waitFor(() => service.isTurnInFlight() && !service.isStreaming(), "turn starting");
    await service.steerPrompt("wait, do not delete it");
    gate.release();
    await waitFor(() => controlled.runs.length === 1, "first run");
    // Auto mode reads this list before it lets a call run without a card (ADR 0020).
    expect(service.queuedUserTexts()).toEqual(["wait, do not delete it"]);
    await service.steerPrompt("keep it");
    expect(service.queuedUserTexts()).toEqual(["wait, do not delete it", "keep it"]);
    controlled.runs[0].finish();
    await waitFor(() => controlled.runs.length === 2, "steer run");
    expect(service.queuedUserTexts()).not.toContain("keep it");
    service.abort();
    await run;
    expect(service.queuedUserTexts()).toEqual([]);
  });

  it("returns a held steer to the composer when the starting turn never runs", async () => {
    const controlled = controlledStreamFn(["never streamed"]);
    const { service } = makeService(controlled.streamFn);
    const gate = holdTurnStart(service);

    const run = service.sendPrompt("initial request");
    await waitFor(() => service.isTurnInFlight() && !service.isStreaming(), "turn starting");
    await service.steerPrompt("held steer");
    gate.release("compaction failed");
    await run;

    expect(controlled.runs.length).toBe(0);
    expect(service.takeUndeliveredSteers()).toEqual(["held steer"]);
  });

  it("returns queued steering text when the user stops the active run", async () => {
    const controlled = controlledStreamFn(["will abort"]);
    const { service } = makeService(controlled.streamFn);

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    await service.steerPrompt("keep this draft");
    service.abort();
    await run;

    expect(userTexts(service.getMessages())).toEqual(["initial request"]);
    expect(service.takeUndeliveredSteers()).toEqual(["keep this draft"]);
  });

  it("stops only the active tab when two services share settings", async () => {
    const first = controlledStreamFn(["first answer"]);
    const second = controlledStreamFn(["second answer"]);
    const a = makeService(first.streamFn);
    const b = makeService(second.streamFn);

    const runA = a.service.sendPrompt("a request");
    const runB = b.service.sendPrompt("b request");
    await waitFor(() => first.runs.length === 1 && second.runs.length === 1, "both active streams");

    a.service.abort();
    await runA;
    expect(b.service.isStreaming()).toBe(true);

    second.runs[0].finish();
    await runB;
    expect(userTexts(b.service.getMessages())).toEqual(["b request"]);
    expect(b.service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(userTexts(a.service.getMessages())).toEqual(["a request"]);
  });

});
