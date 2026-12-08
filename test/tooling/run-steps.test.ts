import { describe, expect, it } from "vitest";
import { runSteps } from "../../scripts/lib/run-steps.mjs";

type Step = { label: string; ms: number; ok?: boolean; concurrent?: boolean; join?: boolean };

/** A fake step runner: resolves after `ms`, or early when aborted, and logs start and end. */
function fake(log: string[]) {
  return (step: Step, { signal }: { quiet: boolean; signal?: AbortSignal }) =>
    new Promise<{ label: string; ok: boolean }>((resolve) => {
      log.push(`start ${step.label}`);
      const timer = setTimeout(() => {
        log.push(`end ${step.label}`);
        resolve({ label: step.label, ok: step.ok !== false });
      }, step.ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        log.push(`abort ${step.label}`);
        resolve({ label: step.label, ok: false });
      });
    });
}
const passed = (result: { ok: boolean }) => result.ok;

describe("runSteps", () => {
  it("runs a concurrent step alongside the next steps and joins it before a join step", async () => {
    const log: string[] = [];
    const steps: Step[] = [
      { label: "unit", ms: 40, concurrent: true },
      { label: "lint", ms: 10 },
      { label: "knip", ms: 10 },
      { label: "build", ms: 5, join: true },
    ];
    const { results, failed } = await runSteps(steps, fake(log), { passed });
    expect(failed).toBeUndefined();
    expect(log.slice(0, 2)).toEqual(["start unit", "start lint"]);
    expect(log.indexOf("end unit")).toBeLessThan(log.indexOf("start build"));
    expect(results.map((result) => result.label)).toEqual(["unit", "lint", "knip", "build"]);
  });

  it("fails the lane when a concurrent step fails, even after the others passed", async () => {
    const steps: Step[] = [
      { label: "unit", ms: 30, ok: false, concurrent: true },
      { label: "lint", ms: 5 },
    ];
    const { failed, results } = await runSteps(steps, fake([]), { passed });
    expect(failed?.label).toBe("unit");
    expect(results.map((result) => result.label)).toEqual(["unit", "lint"]);
  });

  it("stops the concurrent step when a sequential step fails first", async () => {
    const log: string[] = [];
    const steps: Step[] = [
      { label: "unit", ms: 5_000, concurrent: true },
      { label: "lint", ms: 5, ok: false },
      { label: "never", ms: 5 },
    ];
    const started = Date.now();
    const { failed } = await runSteps(steps, fake(log), { passed });
    expect(failed?.label).toBe("lint");
    expect(log).toContain("abort unit");
    expect(log).not.toContain("start never");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("runs a concurrent step quietly and reports each result once it is done", async () => {
    const quiet: Record<string, boolean> = {};
    const done: string[] = [];
    await runSteps(
      [
        { label: "unit", ms: 20, concurrent: true },
        { label: "lint", ms: 5 },
      ],
      (step: Step, options: { quiet: boolean }) => {
        quiet[step.label] = options.quiet;
        return fake([])(step, { quiet: options.quiet });
      },
      { passed, onDone: (result: { label: string }) => done.push(result.label) },
    );
    expect(quiet).toEqual({ unit: true, lint: false });
    expect(done).toEqual(["lint", "unit"]);
  });

  it("stops the other steps and rejects when a concurrent step rejects before its join", async () => {
    const log: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const run = (step: Step, options: { quiet: boolean; signal?: AbortSignal }) =>
        step.label === "broken" ? Promise.reject(new Error("runner bug")) : fake(log)(step, options);
      const steps: Step[] = [
        { label: "unit", ms: 5_000, concurrent: true },
        { label: "broken", ms: 0, concurrent: true },
        { label: "lint", ms: 30 },
        { label: "build", ms: 5, join: true },
      ];
      await expect(runSteps(steps, run, { passed })).rejects.toThrow("runner bug");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      expect(log).toContain("abort unit");
      expect(log).not.toContain("start build");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("stops the concurrent step when a sequential step throws", async () => {
    const log: string[] = [];
    const run = (step: Step, options: { quiet: boolean; signal?: AbortSignal }) => {
      if (step.label === "lint") throw new Error("cannot spawn");
      return fake(log)(step, options);
    };
    const steps: Step[] = [
      { label: "unit", ms: 5_000, concurrent: true },
      { label: "lint", ms: 5 },
    ];
    const started = Date.now();
    await expect(runSteps(steps, run, { passed })).rejects.toThrow("cannot spawn");
    expect(log).toContain("abort unit");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("waits for every running peer before it rejects when a join meets a runner bug", async () => {
    const log: string[] = [];
    const run = (step: Step, { signal }: { quiet: boolean; signal?: AbortSignal }) => {
      if (step.label === "broken") return Promise.reject(new Error("runner bug"));
      return new Promise<{ label: string; ok: boolean }>((resolve) => {
        // A step that needs time to clean up after an abort.
        signal?.addEventListener("abort", () => setTimeout(() => {
          log.push(`cleaned ${step.label}`);
          resolve({ label: step.label, ok: false });
        }, 30));
      });
    };
    const steps: Step[] = [
      { label: "broken", ms: 0, concurrent: true },
      { label: "unit", ms: 5_000, concurrent: true },
      { label: "build", ms: 5, join: true },
    ];
    await expect(runSteps(steps, run, { passed })).rejects.toThrow("runner bug");
    expect(log).toContain("cleaned unit");
  });

  it("starts no new sequential step after a concurrent step rejects", async () => {
    const log: string[] = [];
    const run = (step: Step, options: { quiet: boolean; signal?: AbortSignal }) =>
      step.label === "broken" ? Promise.reject(new Error("runner bug")) : fake(log)(step, options);
    const steps: Step[] = [
      { label: "broken", ms: 0, concurrent: true },
      { label: "lint", ms: 20 },
      { label: "knip", ms: 5 },
      { label: "build", ms: 5, join: true },
    ];
    await expect(runSteps(steps, run, { passed })).rejects.toThrow("runner bug");
    expect(log).not.toContain("start knip");
  });
});
