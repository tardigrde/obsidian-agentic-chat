/**
 * The nightly fuzz (#837): new seeds on a clean build, each new finding replayed
 * and shrunk, and the text of the one issue that lists them. No model is called.
 *   npm run chaos:nightly -- [--seeds 1,2] [--parallel 2] [--max-steps 200] [--minutes 60] [--issue <file>] [--no-build] --out <dir>
 * It writes `report.md`, and `issue.md` and `added.md` when there is something new to list.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildForFuzz, fuzzRun, type Finding, type Run } from "./fuzz-run";
import { confirm, issueKey, issueWith, knownKeys, nightSeeds, sameFinding, upToStep, type Confirmed } from "./nightly-core";
import { flagValue, parseSeeds } from "./score-core";

/** The most findings one night confirms: each costs several runs. */
const MAX_FINDINGS = 6;
/** The most replays one finding gets while it is shrunk. */
const ATTEMPTS = 14;
const SEEDS = 8;

const root = process.cwd();
const arg = (flag: string): string | undefined => flagValue(process.argv, flag);
const positive = (flag: string, fallback: number): number => {
  const value = Number(arg(flag) ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} must be a positive whole number`);
  return value;
};

const maxSteps = positive("--max-steps", 200);
const parallel = positive("--parallel", Math.max(1, Math.min(3, os.cpus().length - 1)));
const minutes = positive("--minutes", 60);
const seeds = arg("--seeds") ? parseSeeds(arg("--seeds")) : nightSeeds(new Date(), SEEDS);
const out = path.resolve(arg("--out") ?? path.join("logs", "chaos", `nightly-${new Date().toISOString().replace(/[:.]/g, "-")}`));
const deadline = Date.now() + minutes * 60_000;

const say = (line: string): void => void process.stdout.write(`[nightly] ${line}\n`);

/** `workers` items at a time; a new one starts only while there is time. */
async function inParallel<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(parallel, items.length) }, async (_, index) => {
      // Displays are picked at start; give each job a moment.
      await new Promise((resolve) => setTimeout(resolve, index * 5_000));
      for (let item = queue.shift(); item !== undefined && Date.now() < deadline; item = queue.shift()) await work(item);
    }),
  );
}

type Lead = { key: string; seed: number; run: Run; finding: Finding };
type Outcome = { confirmed?: Confirmed; flaky?: string; notRun?: string };

/** The finding on a replay of these decisions. Throws when there was no replay. */
async function showsAgain(dir: string, lead: Lead, lines: readonly string[]): Promise<boolean> {
  if (Date.now() >= deadline) throw new Error("no time left");
  const source = path.join(dir, "decisions");
  mkdirSync(source, { recursive: true });
  writeFileSync(path.join(source, "explorer-decisions.jsonl"), `${lines.join("\n")}\n`);
  writeFileSync(path.join(source, "plan.json"), readFileSync(path.join(lead.run.dir, "plan.json"), "utf8"));
  const replay = await fuzzRun({ cwd: root, dir: path.join(dir, "replay"), maxSteps, source: { replay: source } });
  return sameFinding(replay.findings, lead.finding);
}

async function check(lead: Lead, index: number, commit: string): Promise<Outcome> {
  const dir = path.join(out, `finding-${index + 1}`);
  const recorded = (): string[] => upToStep(readFileSync(path.join(lead.run.dir, "explorer-decisions.jsonl"), "utf8").split("\n").filter(Boolean), lead.finding.step);
  const verdict = await confirm(recorded, (lines) => showsAgain(dir, lead, lines), ATTEMPTS);
  const name = `seed ${lead.seed} ${lead.finding.step}: ${lead.finding.message}`;
  if ("notSeen" in verdict) return { flaky: name };
  if ("notRun" in verdict) return { notRun: `${name} (${verdict.notRun})` };
  say(`finding ${index + 1}: shrunk to ${verdict.steps.length} step(s)`);
  return { confirmed: { key: lead.key, message: `[${lead.finding.source}] ${lead.finding.message}`, seed: lead.seed, step: lead.finding.step, commit, decisions: verdict.steps } };
}

async function main(): Promise<void> {
  const started = Date.now();
  const issueFile = arg("--issue");
  const issue = issueFile && existsSync(issueFile) ? readFileSync(issueFile, "utf8").replaceAll("\r\n", "\n").trim() : "";
  const known = knownKeys(issue);
  const commit = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); // NOSONAR:S4036 -- git from PATH
  mkdirSync(out, { recursive: true });
  if (!process.argv.includes("--no-build")) await buildForFuzz(root);

  const runs: Array<{ seed: number; run: Run }> = [];
  const broken: string[] = [];
  await inParallel(seeds, async (seed) => {
    try {
      const run = await fuzzRun({ cwd: root, dir: path.join(out, `seed-${seed}`), maxSteps, source: { seed } });
      runs.push({ seed, run });
      say(`seed ${seed}: ${run.steps} steps, ${run.findings.length} finding(s)`);
    } catch (error) {
      broken.push(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`);
      say(broken.at(-1) as string);
    }
  });

  const leads = new Map<string, Lead>();
  let listed = 0;
  for (const { seed, run } of runs.sort((a, b) => a.seed - b.seed)) {
    for (const finding of run.findings) {
      const key = issueKey(finding);
      if (known.has(key)) listed += 1;
      else if (!leads.has(key)) leads.set(key, { key, seed, run, finding });
    }
  }
  const outcomes: Outcome[] = [];
  const taken = [...leads.values()].slice(0, MAX_FINDINGS);
  await inParallel(taken.map((lead, index) => ({ lead, index })), async ({ lead, index }) => {
    outcomes[index] = await check(lead, index, commit);
  });

  const confirmed = outcomes.flatMap((outcome) => outcome?.confirmed ?? []);
  const flaky = outcomes.flatMap((outcome) => outcome?.flaky ?? []);
  const notRun = outcomes.flatMap((outcome) => outcome?.notRun ?? []);
  const next = issueWith(issue, confirmed);
  if (next.added > 0) {
    // The whole issue for a new one; only the new entries to add to the one that exists.
    writeFileSync(path.join(out, "issue.md"), `${next.body}\n`);
    writeFileSync(path.join(out, "added.md"), `${next.body.slice(issue.length).trim()}\n`);
  }
  const line = `${runs.length} of ${seeds.length} seeds ran; ${leads.size} new problem(s), ${confirmed.length} confirmed, ${flaky.length} not seen again, ${leads.size - confirmed.length - flaky.length} left for another night; ${listed} already listed`;
  const report = [
    "# Nightly fuzz",
    "",
    `${line}; ${Math.round((Date.now() - started) / 60_000)} min at ${commit}; seeds ${seeds.join(",")}; ${maxSteps} steps a run`,
    ...(confirmed.length > 0 ? ["", "## Confirmed", "", ...confirmed.map((entry) => `- seed ${entry.seed} ${entry.step}, ${entry.decisions.length} step(s): ${entry.message.replace(/\s+/g, " ").slice(0, 200)}`)] : []),
    ...(flaky.length > 0 ? ["", "## Not seen again on replay", "", ...flaky.map((entry) => `- ${entry.replace(/\s+/g, " ").slice(0, 200)}`)] : []),
    ...(notRun.length > 0 ? ["", "## Not replayed", "", ...notRun.map((entry) => `- ${entry.replace(/\s+/g, " ").slice(0, 400)}`)] : []),
    ...(broken.length > 0 ? ["", "## Runs that did not finish", "", ...broken.map((entry) => `- ${entry.replace(/\s+/g, " ").slice(0, 900)}`)] : []),
  ].join("\n");
  writeFileSync(path.join(out, "report.md"), `${report}\n`);
  say(line);
  say(`report: ${path.join(out, "report.md")}`);
  // Findings are a report, not a failure. A night where nothing ran is one.
  if (runs.length === 0 || broken.length > seeds.length / 2) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`[nightly] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
