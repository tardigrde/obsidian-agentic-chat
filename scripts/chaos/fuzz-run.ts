/** One fuzz run of the built plugin, for the scripts that start many: the score and the nightly. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { failureOf } from "./nightly-core";
import { readFinding, type ScoreFinding } from "./score-core";

export type Finding = ScoreFinding & { step: string };
export type Run = { dir: string; steps: number; stopped: string; findings: Finding[]; ran: string[] };

/** A run that did less than this tested nothing. */
const MIN_STEPS = 20;

export function runNode(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; log: string }> {
  return new Promise((resolve) => {
    let log = "";
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const keep = (chunk: Buffer): void => {
      log = (log + chunk.toString()).slice(-20_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("close", (code) => resolve({ code: code ?? 1, log }));
  });
}

/** The bundle a fuzz run drives. The source map is for the coverage; main.js stays the same. */
export async function buildForFuzz(cwd: string): Promise<void> {
  const built = await runNode(cwd, ["scripts/build.mjs", "production"], { AGENTIC_CHAT_ENABLE_E2E_STREAM: "1", AGENTIC_CHAT_SOURCEMAP: "1" });
  if (built.code !== 0) throw new Error(`build failed: ${built.log.slice(-600)}`);
}

/**
 * One fuzz run into `dir`, or one replay into it. With `known` (a file of finding
 * keys) it stops at the first finding that is not in it.
 */
export async function fuzzRun(options: { cwd: string; dir: string; maxSteps: number; known?: string; source: { seed: number } | { replay: string } }): Promise<Run> {
  const { cwd, dir, maxSteps, known, source } = options;
  // A CANCEL file that an earlier, killed run left here would stop this one at once.
  rmSync(dir, { recursive: true, force: true });
  const from = "seed" in source ? ["--seed", String(source.seed)] : ["--replay", source.replay];
  const until = known ? ["--until-finding", known] : [];
  const args = ["--import", "tsx", "scripts/chaos-monkey.ts", "--mode", "fuzz", "--no-build", "--no-record", ...from, "--max-steps", String(maxSteps), ...until, "--out", dir];
  const { log } = await runNode(cwd, args);
  const file = path.join(dir, "driver-result.json");
  if (!existsSync(file)) throw new Error(`no result: ${failureOf(log)}`);
  const result = JSON.parse(readFileSync(file, "utf8")) as { stopReason?: string; steps?: unknown[]; findings?: Array<{ step: string; message: string }> };
  const findings = (result.findings ?? []).map(readFinding);
  const steps = result.steps?.length ?? 0;
  // A replay is as long as the run it repeats, so only a fresh run has a length to reach.
  const least = "seed" in source ? Math.min(MIN_STEPS, maxSteps) : 1;
  if (steps < least && findings.length === 0) throw new Error(`only ${steps} steps ran: ${failureOf(log)}`);
  const coverage = path.join(dir, "coverage.json");
  const ran = existsSync(coverage) ? ((JSON.parse(readFileSync(coverage, "utf8")) as { ran?: string[] }).ran ?? []) : [];
  return { dir, steps, stopped: result.stopReason ?? "", findings, ran };
}
