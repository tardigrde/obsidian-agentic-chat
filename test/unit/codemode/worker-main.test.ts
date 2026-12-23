import vm from "node:vm";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import type { HostMessage, WorkerMessage } from "../../../src/codemode/protocol";

/** Starts the real, bundled worker entry in its own global scope, and runs one program. */
async function runInWorkerScope(source: string, missingGlobal: string): Promise<WorkerMessage[]> {
  const bundle = await build({ entryPoints: ["src/codemode/worker/worker-main.ts"], bundle: true, write: false, format: "iife", platform: "browser", target: "es2022" });
  const messages: WorkerMessage[] = [];
  let send: (event: { data: HostMessage }) => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    const scope = vm.createContext({
      crypto, performance, setTimeout, clearTimeout, TextEncoder, TextDecoder, structuredClone, AbortController, URL, URLSearchParams, Headers,
      isSecureContext: true,
      addEventListener: (_type: string, listener: typeof send) => { send = listener; },
      postMessage: (message: WorkerMessage) => {
        messages.push(structuredClone(message));
        if (message.type !== "ready") resolve();
      },
    });
    vm.runInContext(`globalThis.self = globalThis; delete globalThis.${missingGlobal};`, scope);
    vm.runInContext(bundle.outputFiles[0].text, scope);
    send({ data: { type: "run", source, toolNames: [], limits: { timeoutMs: 2_000, maxOutputBytes: 64_000 } } });
  });
  await done;
  return messages;
}

describe("worker entry on an Obsidian installer from before Chrome 135 (no Float16Array)", () => {
  it("runs a program", async () => {
    expect(await runInWorkerScope("return [Math.round(12500 * (1 + 0.043 / 12) ** 84 * 100) / 100, ...new Float32Array([1.5])]", "Float16Array")).toEqual([
      { type: "ready" },
      { type: "done", result: { ok: true, value: [16881.03, 1.5] } },
    ]);
  });

  it("fails only the program that uses Float16Array, with a clear message", async () => {
    const [, done] = await runInWorkerScope("return new Float16Array(2)", "Float16Array");
    expect(done).toMatchObject({ type: "done", result: { ok: false, message: expect.stringContaining("Float16Array is not available") } });
  });
});
