import { describe, expect, it, vi } from "vitest";
import { text, tools } from "../support/fake-gateway";
import { runWireTurn } from "../helpers/wire-turn";
import type { ScriptRunOutcome, ScriptRunRequest } from "../../src/codemode/script-runner";

/**
 * The experiment through the production request path. Node has no Web
 * Worker, so the device check and the worker runner are replaced: the engine
 * runs in this process (the real worker has its own e2e spec).
 */
vi.mock("../../src/codemode/availability", () => ({ codemodeAvailability: () => ({ available: true }), missingEngineGlobals: () => [] }));
vi.mock("../../src/codemode/script-runner", async () => {
  const { runProgram } = await import("../../src/codemode/worker/engine");
  return {
    runScript: async (request: ScriptRunRequest): Promise<ScriptRunOutcome> => {
      const signal = request.signal ?? new AbortController().signal;
      const result = await runProgram({
        source: request.source,
        toolNames: request.toolNames,
        limits: { timeoutMs: 5_000, maxOutputBytes: 64_000 },
        signal,
        hostCall: async (tool, args) => {
          const reply = await request.hostCall(tool, args, signal);
          if (!reply.ok) throw new Error(reply.error);
          return reply.value;
        },
      });
      return result.ok ? { status: "ok", value: result.value, durationMs: 1 } : { status: "script-error", error: { kind: result.kind, message: result.message }, durationMs: 1 };
    },
  };
});

const toolNames = (body: Record<string, unknown> | undefined): string[] =>
  ((body?.tools ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name ?? "");

describe("run_script on the wire", () => {
  it("is not in the request while the experiment is off (I-9)", async () => {
    const { gateway } = await runWireTurn({ turns: [text("hi")] });
    expect(toolNames(gateway.chatRequests[0]?.body)).not.toContain("run_script");
  });

  it("is in the request when the experiment is on, and its return value reaches the next request", async () => {
    const source = 'const now = await tools.current_time({}); return { weekday: now.data.weekday.length > 0, kind: typeof now.text };';
    const { gateway, answer } = await runWireTurn({
      settings: { experiments: { codemode: true } },
      turns: [tools([{ name: "run_script", args: { summary: "Check the clock.", tools: ["current_time"], source } }]), text("done")],
    });

    expect(toolNames(gateway.chatRequests[0]?.body)).toContain("run_script");
    const second = JSON.stringify(gateway.chatRequests[1]?.body);
    expect(second).toContain('{\\"weekday\\":true,\\"kind\\":\\"string\\"}');
    expect(answer.text).toBe("done");
  });
});
