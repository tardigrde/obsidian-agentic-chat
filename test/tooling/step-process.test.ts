import { spawn } from "node:child_process";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const LIB = pathToFileURL(path.resolve("scripts/lib/step-process.mjs")).href;
/** A lane with one step in its own group; the step has a child of its own, as WDIO does. */
const LANE = `
import { spawn } from "node:child_process";
import { trackStep } from ${JSON.stringify(LIB)};
const sleeper = "setInterval(() => {}, 1000)";
const step = spawn(process.execPath, ["-e", \`
  const inner = require("node:child_process").spawn(process.execPath, ["-e", "\${sleeper}"], { stdio: "ignore" });
  console.log(process.pid + " " + inner.pid);
  \${sleeper};
\`], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
trackStep(step);
`;

const started: number[] = [];
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterEach(() => {
  for (const pid of started.splice(0)) if (isRunning(pid)) process.kill(pid, "SIGKILL");
});

describe("a stopped verify lane", () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("%s also stops the step and the processes it started", async (signal, exitCode) => {
    const lane = spawn(process.execPath, ["--input-type=module", "-e", LANE], { stdio: ["ignore", "pipe", "inherit"] });
    const line = await new Promise<string>((resolve) => lane.stdout.once("data", (chunk) => resolve(String(chunk))));
    const pids = line.trim().split(" ").map(Number);
    started.push(...pids);
    expect(pids.map(isRunning)).toEqual([true, true]);

    const code = new Promise<number | null>((resolve) => lane.once("exit", resolve));
    lane.kill(signal);
    expect(await code).toBe(exitCode);
    await expect.poll(() => pids.map(isRunning), { timeout: 5000 }).toEqual([false, false]);
  });
});
