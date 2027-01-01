import type { ScriptRunOutcome, ScriptRunRequest } from "../../src/codemode/script-runner";
import { runProgram } from "../../src/codemode/worker/engine";

/** The real engine in this process: the worker and its watchdog have their own tests. Like the runner, an abort ends the run at once. */
export async function inProcess(request: ScriptRunRequest): Promise<ScriptRunOutcome> {
  const signal = request.signal ?? new AbortController().signal;
  const aborted = new Promise<ScriptRunOutcome>((resolve) => signal.addEventListener("abort", () => resolve({ status: "stopped", durationMs: 1 }), { once: true }));
  return await Promise.race([aborted, engineRun(request, signal)]);
}

async function engineRun(request: ScriptRunRequest, signal: AbortSignal): Promise<ScriptRunOutcome> {
  const result = await runProgram({
    source: request.source,
    toolNames: request.toolNames,
    limits: { timeoutMs: 5_000, maxOutputBytes: 64_000 },
    signal,
    hostCall: async (tool, args) => {
      // A terminated worker makes no more calls.
      if (signal.aborted) return await new Promise<never>(() => undefined);
      const reply = await request.hostCall(tool, args, signal);
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    },
  });
  return result.ok
    ? { status: "ok", value: result.value, ...(result.truncated ? { truncated: true } : {}), durationMs: 1 }
    : { status: "script-error", error: { kind: result.kind, message: result.message }, durationMs: 1 };
}
