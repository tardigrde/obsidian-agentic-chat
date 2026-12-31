/**
 * The chaos score (#837): plant each bug of `score-set.json` in a copy of the tree,
 * let the offline random user run until it finds something new, and count.
 *   npm run chaos:score -- [--set main|holdout|fresh] [--only a,b] [--seeds 1,2,3] [--parallel 3] [--max-steps 200]
 * No model is called. A catch counts only when its replay finds it again on the
 * planted build and does not find it on the clean build.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildForFuzz as build, fuzzRun, killActiveChildren, type Finding } from "./fuzz-run";
import { cleanVerdict, findingKey, firstCatch, flagValue, firstNewFinding, parseSeeds, pickSet, plantRan, plantSource, resolvePlants, SET_NAMES, summarize, type Plant, type ScoreRow, type ScoreSet, type SetName } from "./score-core";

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

const fuzz = (cwd: string, name: string, known: string | undefined, source: { seed: number } | { replay: string }) =>
  fuzzRun({ cwd, dir: path.join(out, name), maxSteps, known, source });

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
      return { outcome: cleanVerdict(onClean, found.step, key, first.steps), ...result };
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
      // Start the apps one after another.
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
  const name = (arg("--set") ?? "main") as SetName;
  if (!SET_NAMES.includes(name)) throw new Error(`--set must be one of ${SET_NAMES.join(", ")}`);
  const set = pickSet(JSON.parse(readFileSync("scripts/chaos/score-set.json", "utf8")) as ScoreSet, name);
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
  const keys = [...alarms.keys(), ...(set.open ?? []).map((entry) => entry.key)];
  writeFileSync(knownFile, `${JSON.stringify(keys, null, 2)}\n`);
  process.stdout.write(`[score] clean build: ${alarms.size} finding(s), left out of the score\n`);

  const rows: ScoreRow[] = [];
  const known = { file: knownFile, keys: new Set(keys) };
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
    `# Chaos score, ${name} set`,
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
    killActiveChildren();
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
