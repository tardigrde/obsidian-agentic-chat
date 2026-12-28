/**
 * The chaos score (#837): plant each bug of `score-set.json` in a copy of the tree,
 * let the offline random user run until it finds something new, and count.
 *   npm run chaos:score -- [--only a,b] [--seeds 1,2] [--parallel 3] [--max-steps 200]
 * No model is called. A catch counts only when its replay finds it again on the
 * planted build and does not find it on the clean build.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanVerdict, findingKey, firstCatch, flagValue, firstNewFinding, parseSeeds, plantRan, plantSource, readFinding, resolvePlants, summarize, type Plant, type ScoreFinding, type ScoreRow, type ScoreSet } from "./score-core";

type Finding = ScoreFinding & { step: string };
type Run = { dir: string; steps: number; findings: Finding[]; ran: string[] };

/** A run that did less than this tested nothing. */
const MIN_STEPS = 20;

const root = process.cwd();
const arg = (flag: string): string | undefined => flagValue(process.argv, flag);
const list = (flag: string): string[] | undefined => arg(flag)?.split(",").filter(Boolean);
const positive = (flag: string, fallback: number): number => {
  const value = Number(arg(flag) ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} must be a positive whole number`);
  return value;
};

const seeds = parseSeeds(arg("--seeds"));
const maxSteps = positive("--max-steps", 200);
const parallel = positive("--parallel", Math.max(1, Math.min(3, os.cpus().length - 1)));
const out = path.resolve(arg("--out") ?? path.join("logs", "chaos", `score-${new Date().toISOString().replace(/[:.]/g, "-")}`));
const copies: string[] = [];

function removeCopies(): void {
  for (const dir of copies.splice(0)) spawnSync("git", ["worktree", "remove", "--force", dir], { cwd: root }); // NOSONAR:S4036 -- git from PATH
}

function makeCopy(copy: (root: string) => string): void {
  const dir = copy(root);
  copies.push(dir);
  const cache = path.join(root, ".obsidian-cache");
  mkdirSync(cache, { recursive: true });
  symlinkSync(cache, path.join(dir, ".obsidian-cache"));
}

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; log: string }> {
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

async function build(copy: string): Promise<void> {
  // The source map is for the coverage; main.js stays the same.
  const built = await run(copy, ["scripts/build.mjs", "production"], { AGENTIC_CHAT_ENABLE_E2E_STREAM: "1", AGENTIC_CHAT_SOURCEMAP: "1" });
  if (built.code !== 0) throw new Error(`build failed: ${built.log.slice(-600)}`);
}

/** One fuzz run, or one replay of it. With `known` it stops at the first finding that is not in it. */
async function fuzz(copy: string, name: string, known: string | undefined, source: { seed: number } | { replay: string }): Promise<Run> {
  const dir = path.join(out, name);
  // A CANCEL file that an earlier, killed run left here would stop this one at once.
  rmSync(dir, { recursive: true, force: true });
  const from = "seed" in source ? ["--seed", String(source.seed)] : ["--replay", source.replay];
  const until = known ? ["--until-finding", known] : [];
  const args = ["--import", "tsx", "scripts/chaos-monkey.ts", "--mode", "fuzz", "--no-build", "--no-record", ...from, "--max-steps", String(maxSteps), ...until, "--out", dir];
  const { log } = await run(copy, args);
  const file = path.join(dir, "driver-result.json");
  if (!existsSync(file)) throw new Error(`no result: ${log.slice(-600)}`);
  const result = JSON.parse(readFileSync(file, "utf8")) as { steps?: unknown[]; findings?: Array<{ step: string; message: string }> };
  const findings = (result.findings ?? []).map(readFinding);
  const steps = result.steps?.length ?? 0;
  // A replay is as long as the run it repeats, so only a fresh run has a length to reach.
  const least = "seed" in source ? Math.min(MIN_STEPS, maxSteps) : 1;
  if (steps < least && findings.length === 0) throw new Error(`only ${steps} steps ran: ${log.slice(-600)}`);
  const coverage = path.join(dir, "coverage.json");
  const ran = existsSync(coverage) ? ((JSON.parse(readFileSync(coverage, "utf8")) as { ran?: string[] }).ran ?? []) : [];
  return { dir, steps, findings, ran };
}

async function score(copy: string, plant: Plant, known: { file: string; keys: Set<string> }): Promise<ScoreRow> {
  const started = Date.now();
  const row = (rest: Omit<ScoreRow, "id" | "seconds">): ScoreRow => ({ id: plant.id, ...rest, seconds: Math.round((Date.now() - started) / 1000) });
  const file = path.join(copy, plant.path);
  const clean = readFileSync(file, "utf8");
  try {
    const ran = new Set<string>();
    const hit = await firstCatch(seeds, async (seed) => {
      writeFileSync(file, plantSource(clean, plant));
      await build(copy);
      const first = await fuzz(copy, `${plant.id}-${seed}`, known.file, { seed });
      for (const place of first.ran) ran.add(place);
      const found = firstNewFinding(first.findings, known.keys);
      if (!found) return undefined;
      const result = { seed, step: found.step, detail: found.message };
      const key = findingKey(found);
      const again = await fuzz(copy, `${plant.id}-${seed}-again`, known.file, { replay: first.dir });
      if (!again.findings.some((finding) => findingKey(finding) === key)) return { outcome: "flaky" as const, ...result };
      writeFileSync(file, clean);
      await build(copy);
      // To its end, not to its first finding: another one on the way must not hide this one.
      const onClean = await fuzz(copy, `${plant.id}-${seed}-clean`, undefined, { replay: first.dir });
      return { outcome: cleanVerdict(onClean, found.step, key), ...result };
    });
    if (hit) return row(hit);
    return row({ outcome: "missed", ...(ran.size > 0 ? { ran: plantRan(clean, plant, [...ran]) } : {}) });
  } catch (error) {
    return row({ outcome: "broken", detail: error instanceof Error ? error.message : String(error) });
  } finally {
    writeFileSync(file, clean);
  }
}

/** Every parallel worker owns one copy, so the builds do not meet. */
async function inParallel<T>(items: T[], work: (copy: string, item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    copies.slice(0, Math.min(parallel, items.length)).map(async (copy, index) => {
      // Displays are picked at start; give each job a moment.
      await new Promise((resolve) => setTimeout(resolve, index * 5_000));
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(copy, item);
    }),
  );
}

function codeRan(ran: boolean | undefined): string {
  if (ran === undefined) return "";
  return ran ? "yes" : "never";
}

const describeRow = (row: ScoreRow): string => `| ${row.id} | ${row.outcome} | ${codeRan(row.ran)} | ${row.seed ?? ""} | ${row.step ?? ""} | ${row.seconds} | ${(row.detail ?? "").replace(/[\n|]+/g, " ").slice(0, 160)} |`;

async function main(): Promise<void> {
  // It has a top-level await, so a require() of this file cannot load it.
  const { loadCorpus, scratchCopy } = await import("../sabotage.mjs");
  const set = JSON.parse(readFileSync("scripts/chaos/score-set.json", "utf8")) as ScoreSet;
  const { plants, errors } = resolvePlants(set, loadCorpus(), (file) => (existsSync(file) ? readFileSync(file, "utf8") : null));
  if (errors.length > 0) throw new Error(errors.join("\n"));
  const only = list("--only");
  if (only?.length === 0) throw new Error("--only names no bug");
  const unknown = only?.filter((id) => !plants.some((plant) => plant.id === id)) ?? [];
  if (unknown.length > 0) throw new Error(`not in the score set: ${unknown.join(", ")}`);
  const picked = only ? plants.filter((plant) => only.includes(plant.id)) : plants;
  mkdirSync(out, { recursive: true });
  const started = Date.now();
  for (let job = 0; job < parallel; job += 1) makeCopy(scratchCopy);

  // What the clean build already reports is never a catch: a false alarm, or a bug that is not fixed yet.
  const knownFile = path.join(out, "known.json");
  writeFileSync(knownFile, "[]\n");
  const alarms = new Map<string, Finding & { seed: number }>();
  await Promise.all(copies.slice(0, Math.min(parallel, seeds.length)).map(build));
  await inParallel(seeds, async (copy, seed) => {
    // To the end, not to its first finding: what it does not report here would count as a catch.
    for (const finding of (await fuzz(copy, `control-${seed}`, undefined, { seed })).findings) alarms.set(findingKey(finding), { ...finding, seed });
  });
  writeFileSync(knownFile, `${JSON.stringify([...alarms.keys()], null, 2)}\n`);
  process.stdout.write(`[score] clean build: ${alarms.size} finding(s), left out of the score\n`);

  const rows: ScoreRow[] = [];
  const known = { file: knownFile, keys: new Set(alarms.keys()) };
  await inParallel(picked, async (copy, plant) => {
    const row = await score(copy, plant, known);
    rows.push(row);
    const where = row.step ? ` at ${row.step} (seed ${row.seed})` : "";
    process.stdout.write(`[score] ${rows.length}/${picked.length} ${row.id}: ${row.outcome}${where} in ${row.seconds}s\n`);
  });

  rows.sort((a, b) => picked.findIndex((plant) => plant.id === a.id) - picked.findIndex((plant) => plant.id === b.id));
  const { line, ok } = summarize(rows, set.canary.id);
  const minutes = Math.round((Date.now() - started) / 6_000) / 10;
  const report = [
    "# Chaos score",
    "",
    `${line}; found on the clean build ${alarms.size}; ${minutes} min; seeds ${seeds.join(",")}; ${maxSteps} steps a run; ${parallel} at once`,
    "",
    "| bug | outcome | code ran | seed | step | seconds | finding |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(describeRow),
    ...(alarms.size > 0 ? ["", "## Found on the clean build: a false alarm, or a real bug", "", ...[...alarms.values()].map((finding) => `- seed ${finding.seed} ${finding.step}: ${finding.message}`)] : []),
  ].join("\n");
  writeFileSync(path.join(out, "report.md"), `${report}\n`);
  writeFileSync(path.join(out, "score.json"), `${JSON.stringify({ line, minutes, seeds, maxSteps, parallel, alarms: [...alarms.values()], rows }, null, 2)}\n`);
  process.stdout.write(`[score] ${line}; found on the clean build ${alarms.size}; ${minutes} min\n[score] report: ${path.join(out, "report.md")}\n`);
  if (!ok) process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    removeCopies();
    process.exit(130);
  });
}

main()
  .catch((error: unknown) => {
    console.error(`[score] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })
  .finally(removeCopies);
