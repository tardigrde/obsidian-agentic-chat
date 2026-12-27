/**
 * Runs several charters at once (H1):
 *   npm run chaos:all -- [--charters a,b] [--parallel 3] [other chaos flags]
 * A slot is free when a run has stopped driving; its frames and mining go on.
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { splitBatchArgs } from "./batch-args";

const CHARTERS = ".agents/skills/app/charters";

function run(command: string, args: string[], onLine?: (line: string) => void): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      onLine?.(chunk.toString());
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
  const all = readdirSync(CHARTERS)
    .filter((file) => file.endsWith(".md") && file !== "broad.md")
    .map((file) => file.slice(0, -3));
  const { charters, parallel, rest } = splitBatchArgs(process.argv.slice(2), all);
  // The runs share this build and do not build again: it needs the source map their coverage reads.
  process.env.AGENTIC_CHAT_SOURCEMAP = "1";
  if ((await run(process.execPath, ["scripts/build.mjs", "production"])) !== 0) process.exit(1);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runs: Array<{ charter: string; out: string; done: Promise<number> }> = [];
  const slots = new Set<Promise<void>>();
  for (const charter of charters) {
    while (slots.size >= parallel) await Promise.race(slots);
    const out = path.join("logs", "chaos", `${stamp}-${charter}`);
    let free: () => void = () => undefined;
    const slot = new Promise<void>((resolve) => (free = resolve));
    slots.add(slot);
    void slot.then(() => slots.delete(slot));
    const done = run(
      process.execPath,
      ["--import", "tsx", "scripts/chaos-monkey.ts", "--mode", "explore", "--live", "--no-build", "--charter", charter, "--out", out, ...rest],
      (text) => {
        if (text.includes("[chaos] drive finished")) free();
      },
    ).finally(() => free());
    runs.push({ charter, out, done });
    // Displays and vaults are picked at start; give each run a moment.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  for (const { charter, out, done } of runs) {
    const code = await done;
    let verdict = "no report";
    try {
      verdict = /verdict: \*\*(\w+)\*\*/.exec(readFileSync(path.join(out, "report.md"), "utf8"))?.[1] ?? verdict;
    } catch {
      // The run failed before its report.
    }
    process.stdout.write(`[chaos:all] ${charter}: ${verdict} (exit ${code}) ${out}\n`);
  }
  process.stdout.write(`[chaos:all] check the findings: npm run chaos:check -- ${runs.map((entry) => entry.out).join(" ")}\n`);
}

void main();
