import { missingEngineGlobals } from "../availability";
import type { HostMessage, WorkerMessage } from "../protocol";
import { runProgram } from "./engine";
import { dropAmbientAuthority } from "./lockdown";

/**
 * The worker entry. It has no reference to the app, the vault, the settings,
 * or any secret: it gets the source and the tool names, and asks the plugin
 * for each call. Before it is ready it drops Node, the network, and storage
 * from its scope (`lockdown.ts`). The program cannot reach `postMessage`; only this file can.
 */

interface WorkerScope {
  postMessage(message: WorkerMessage): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

/**
 * The engine reads every typed array class when it starts. An Obsidian with an
 * installer from before Chrome 135 has no Float16Array, and then no program
 * ran. The stand-in lets the engine start; only a program that uses it fails.
 */
function standInForFloat16Array(scope: object): void {
  if ("Float16Array" in scope) return;
  class Float16Array {
    static readonly BYTES_PER_ELEMENT = 2;
    constructor() {
      throw new TypeError("Float16Array is not available in this app; use Float32Array.");
    }
  }
  Object.defineProperty(scope, "Float16Array", { value: Float16Array, configurable: true, writable: true });
}

/** One worker runs one program; the state lives in this call, not in the module. */
function startWorker(scope: WorkerScope): void {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const controller = new AbortController();
  let nextSeq = 1;
  let started = false;

  const hostCall = (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (controller.signal.aborted) return Promise.reject(new Error("Stopped: the run was stopped."));
    const seq = nextSeq++;
    return new Promise((resolve, reject) => {
      pending.set(seq, { resolve, reject });
      scope.postMessage({ type: "call", seq, tool, args });
    });
  };

  const onReply = (message: Extract<HostMessage, { type: "reply" }>): void => {
    const waiting = pending.get(message.seq);
    if (!waiting) return;
    pending.delete(message.seq);
    if (message.ok) waiting.resolve(message.value);
    else waiting.reject(new Error(message.error));
  };

  const onAbort = (): void => {
    controller.abort();
    for (const waiting of pending.values()) waiting.reject(new Error("Stopped: the run was stopped."));
    pending.clear();
  };

  const onRun = async (message: Extract<HostMessage, { type: "run" }>): Promise<void> => {
    if (started) return;
    started = true;
    const result = await runProgram({ source: message.source, toolNames: message.toolNames, limits: message.limits, hostCall, signal: controller.signal });
    scope.postMessage({ type: "done", result });
  };

  scope.addEventListener("message", (event) => {
    const message = event.data as HostMessage;
    if (message?.type === "run") void onRun(message);
    else if (message?.type === "reply") onReply(message);
    else if (message?.type === "abort") onAbort();
  });

  dropAmbientAuthority(self);
  standInForFloat16Array(self);
  const missing = missingEngineGlobals(self);
  scope.postMessage(missing.length > 0 ? { type: "unavailable", reason: `this app lacks ${missing.join(", ")}.` } : { type: "ready" });
}

// A worker has no window: `self` is its global scope.
startWorker(self);
