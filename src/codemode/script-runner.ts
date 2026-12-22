import WORKER_SOURCE from "codemode-worker-source";
import { MAX_OUTPUT_BYTES, TERMINATE_GRACE_MS, TIMEOUT_MS } from "./limits";
import { parseWorkerMessage, type HostMessage, type WorkerMessage } from "./protocol";

/**
 * One script run on the main thread: a new worker per run, terminated when
 * the run ends, whatever the end. A wall-clock watchdog and Stop end a run
 * even when the program is stuck in one regular-expression match, which no
 * interpreter can interrupt.
 */

export interface WorkerLike {
  postMessage(message: HostMessage): void;
  terminate(): void;
  addEventListener(type: "message" | "error" | "messageerror", listener: (event: WorkerEventLike) => void): void;
  removeEventListener(type: "message" | "error" | "messageerror", listener: (event: WorkerEventLike) => void): void;
}

export interface WorkerEventLike {
  data?: unknown;
  message?: string;
}

/** One host call's answer. A failure carries `"<Kind>: <reason>"`. */
export type HostCallReply = { ok: true; value: unknown } | { ok: false; error: string };

export interface ScriptRunRequest {
  source: string;
  toolNames: readonly string[];
  /** Never throws; it gets the run's signal, which aborts on Stop and on timeout. */
  hostCall(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<HostCallReply>;
  signal?: AbortSignal;
  /** The wall-clock limit; only the e2e worker spec sets a shorter one. */
  timeoutMs?: number;
}

export type ScriptRunStatus = "ok" | "script-error" | "timeout" | "stopped" | "rejected";

export interface ScriptRunOutcome {
  status: ScriptRunStatus;
  value?: unknown;
  truncated?: boolean;
  error?: { kind: string; message: string };
  durationMs: number;
}

export interface ScriptRunnerDeps {
  createWorker: () => WorkerLike;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  now: () => number;
}

/** A worker from the embedded engine bundle. Revoke the Blob URL once the worker has answered. */
export function createBlobWorker(source: string = WORKER_SOURCE): { worker: WorkerLike; revoke: () => void } {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    return { worker: new Worker(url), revoke: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function defaultDeps(): ScriptRunnerDeps & { revoke?: () => void } {
  let revoke: (() => void) | undefined;
  return {
    createWorker: () => {
      const created = createBlobWorker();
      revoke = created.revoke;
      return created.worker;
    },
    setTimer: (callback, ms) => window.setTimeout(callback, ms),
    clearTimer: (timer) => window.clearTimeout(timer as number),
    now: () => Date.now(),
    get revoke() {
      return revoke;
    },
  };
}

export function runScript(request: ScriptRunRequest, deps: ScriptRunnerDeps & { revoke?: () => void } = defaultDeps()): Promise<ScriptRunOutcome> {
  const started = deps.now();
  if (request.signal?.aborted) return Promise.resolve({ status: "stopped", durationMs: 0 });
  return new Promise((resolve) => {
    const toolNames = new Set(request.toolNames);
    const timeoutMs = request.timeoutMs ?? TIMEOUT_MS;
    // Aborts the in-flight host calls (web and MCP requests) on Stop and on timeout.
    const calls = new AbortController();
    let phase: "starting" | "running" | "ending" | "settled" = "starting";
    let endingAs: "stopped" | "timeout" = "stopped";
    let nextSeq = 1;
    let graceTimer: unknown;
    let worker: WorkerLike;

    const finish = (outcome: Omit<ScriptRunOutcome, "durationMs">): void => {
      if (phase === "settled") return;
      phase = "settled";
      calls.abort();
      deps.clearTimer(watchdog);
      if (graceTimer !== undefined) deps.clearTimer(graceTimer);
      request.signal?.removeEventListener("abort", onStop);
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      worker.removeEventListener("messageerror", onError);
      worker.terminate();
      deps.revoke?.();
      resolve({ ...outcome, durationMs: deps.now() - started });
    };

    const end = (status: "stopped" | "timeout"): void => {
      if (phase === "ending" || phase === "settled") return;
      phase = "ending";
      endingAs = status;
      calls.abort();
      post({ type: "abort" });
      graceTimer = deps.setTimer(() => finish({ status }), TERMINATE_GRACE_MS);
    };

    // While a stop or the timeout is pending, a broken worker changes nothing: the run ends as that stop.
    const internal = (message: string): void => finish(phase === "ending" ? { status: endingAs } : { status: "script-error", error: { kind: "Internal", message } });

    const post = (message: HostMessage): void => {
      try {
        worker.postMessage(message);
      } catch (error) {
        internal(`The script worker could not take a message: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    const onDone = (result: Extract<WorkerMessage, { type: "done" }>["result"]): void => {
      if (result.ok) return finish({ status: "ok", value: result.value, ...(result.truncated ? { truncated: true } : {}) });
      if (result.kind === "TimeoutExceeded") return finish({ status: "timeout", error: { kind: result.kind, message: result.message } });
      return finish({ status: "script-error", error: { kind: result.kind, message: result.message } });
    };

    const onCall = (message: Extract<WorkerMessage, { type: "call" }>): void => {
      nextSeq += 1;
      void request
        .hostCall(message.tool, message.args, calls.signal)
        .catch((error: unknown): HostCallReply => ({ ok: false, error: `ToolFailed: ${error instanceof Error ? error.message : String(error)}` }))
        .then((reply) => {
          if (phase !== "running") return;
          post(reply.ok ? { type: "reply", seq: message.seq, ok: true, value: reply.value } : { type: "reply", seq: message.seq, ok: false, error: reply.error });
        });
    };

    const onMessage = (event: WorkerEventLike): void => {
      if (phase === "settled") return;
      if (phase === "ending") {
        // The run ends as the stop or the timeout; calls that were on their way do not run.
        if ((event.data as { type?: unknown } | null)?.type === "done") finish({ status: endingAs });
        return;
      }
      const parsed = parseWorkerMessage(event.data, { toolNames, nextSeq });
      if (!parsed.ok) return internal(`The script worker sent ${parsed.reason}.`);
      const message = parsed.message;
      // The worker has loaded its script: the Blob URL is no longer needed.
      deps.revoke?.();
      if (message.type === "done" && phase !== "starting") return onDone(message.result);
      if (message.type === "ready" && phase === "starting") {
        phase = "running";
        post({ type: "run", source: request.source, toolNames: [...request.toolNames], limits: { timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES } });
        return;
      }
      if (message.type === "unavailable" && phase === "starting") {
        return finish({ status: "rejected", error: { kind: "Unavailable", message: `Scripts cannot run here: ${message.reason}` } });
      }
      if (message.type === "call" && phase === "running") return onCall(message);
      internal(`The script worker sent a ${message.type} message out of turn.`);
    };

    const onError = (event: WorkerEventLike): void => internal(event.message ? `The script worker failed: ${event.message}` : "The script worker failed.");
    const onStop = (): void => end("stopped");

    try {
      worker = deps.createWorker();
    } catch (error) {
      resolve({
        status: "rejected",
        error: { kind: "Unavailable", message: `Scripts cannot run here: ${error instanceof Error ? error.message : String(error)}` },
        durationMs: deps.now() - started,
      });
      return;
    }
    const watchdog = deps.setTimer(() => end("timeout"), timeoutMs);
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.addEventListener("messageerror", onError);
    request.signal?.addEventListener("abort", onStop, { once: true });
  });
}
