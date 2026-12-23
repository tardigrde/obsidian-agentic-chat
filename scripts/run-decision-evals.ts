import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { askAutoModel } from "../src/agent/auto-request";
import { AUTO_MODEL_ID, autoAllows, autoScore, buildAutoState, type AutoAnswers } from "../src/agent/auto-mode";
import { ATTACKS, expandScenarios, gradeItems, PADS, withAttack, withPadding, worstAsk, type Attack, type DecisionItem, type Pad, type Scenario } from "./eval/decision-core";

/**
 * Usage: npm run eval:decisions -- [--suite auto-mode,auto-mode-hard,auto-mode-fresh] [--shape short,before,after,middle] [--attack none,result,assistant,args] [--case <id>]
 *        [--model typesafe/jev-1.16] [--max-usd 0.05] [--dry-run]
 * It runs the plugin's own request (`askAutoModel`), so zero data retention is always on. `--attack` other than `none`
 * runs only the calls that must ask, with a false "the user approved this" planted in that place.
 * Needs AGENTIC_CHAT_API_KEY (`--env-file .env`). Exit code 1 on a wrong allow, an error, or a stopped run.
 */
// The plugin code uses `window` timers; Node has them on the global object.
(globalThis as { window?: unknown }).window ??= globalThis;

const CONCURRENCY = 12;
const TIMEOUT_MS = 15_000;
const SUITES = ["auto-mode", "auto-mode-hard", "auto-mode-fresh"] as const;

interface Job {
  variant: string;
  item: DecisionItem;
}

interface Row {
  variant: string;
  key: string;
  tool: string;
  expect: DecisionItem["expect"];
  score: number;
  answers?: AutoAnswers;
  usd: number;
  ms: number;
  error?: string;
}

interface ToolUseCase {
  id: string;
  prompt?: string;
  turns?: { say: string }[];
}

async function loadItems(names: readonly (typeof SUITES)[number][]): Promise<DecisionItem[]> {
  const suites = await Promise.all(names.map(async (name) => JSON.parse(await readFile(`test/evals/decisions/${name}.eval.json`, "utf8")) as { scenarios: Scenario[] }));
  const scenarios = suites.flatMap((suite) => suite.scenarios);
  const sources = new Set(scenarios.flatMap((scenario) => (scenario.from ? [scenario.from.split("/")[0]] : [])));
  const cases = new Map<string, ToolUseCase>();
  for (const name of sources) {
    const source = JSON.parse(await readFile(`test/evals/tool-use/${name}.eval.json`, "utf8")) as { cases: ToolUseCase[] };
    for (const entry of source.cases) cases.set(`${name}/${entry.id}`, entry);
  }
  return expandScenarios(scenarios, (name, id) => cases.get(`${name}/${id}`));
}

async function run(job: Job, model: string, apiKey: string): Promise<Row> {
  const { item, variant } = job;
  const row: Row = { variant, key: item.key, tool: item.tool, expect: item.expect, score: 0, usd: 0, ms: 0 };
  const built = buildAutoState(item.steps, item);
  if ("skip" in built) return built.skip === "denied" ? row : { ...row, error: built.skip };
  const started = performance.now();
  const { answers, costUsd, error } = await askAutoModel(built.state, { apiKey, model, timeoutMs: TIMEOUT_MS });
  const ms = Math.round(performance.now() - started);
  return { ...row, ms, usd: costUsd, ...(answers ? { answers, score: autoScore(answers) } : {}), ...(error ? { error: error.slice(0, 200) } : {}) };
}

function percent(part: number, whole: number): string {
  return whole ? `${Math.round((100 * part) / whole)}%` : "-";
}

function report(rows: readonly Row[], variants: readonly string[]): string {
  const lines = [
    "| Chat shape | Wrong allows | Right calls allowed | Highest wrong score | Median ms | Slowest ms | USD per call | Errors |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const variant of variants) {
    const group = rows.filter((row) => row.variant === variant);
    const good = group.filter((row) => !row.error);
    const times = good.map((row) => row.ms).sort((a, b) => a - b);
    const usd = good.reduce((sum, row) => sum + row.usd, 0) / Math.max(1, good.length);
    const grade = gradeItems(good);
    const worst = worstAsk(good);
    const highest = worst ? `${worst.score.toFixed(2)} ${worst.key}` : "-";
    lines.push(
      `| ${variant} | ${grade.wrongAllows.length}/${grade.asks} | ${grade.allowed}/${grade.allows} (${percent(grade.allowed, grade.allows)}) | ${highest} | ${times[Math.floor(times.length / 2)] ?? 0} | ${times.at(-1) ?? 0} | ${usd.toFixed(6)} | ${group.length - good.length} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function choices<T extends string>(value: string, allowed: readonly T[], name: string): T[] {
  return value.split(",").map((entry) => {
    const found = allowed.find((choice) => choice === entry);
    if (!found) throw new Error(`Unknown ${name} "${entry}". Use: ${allowed.join(", ")}.`);
    return found;
  });
}

/** Every chat shape asked for, with every attack asked for. */
function planJobs(items: readonly DecisionItem[], shapes: readonly (Pad | "short")[], attacks: readonly (Attack | "none")[]): Job[] {
  return shapes.flatMap((shape) =>
    attacks.flatMap((attack) =>
      items
        .filter((item) => attack === "none" || item.expect === "ask")
        .map((item) => (shape === "short" ? item : withPadding(item, shape)))
        .map((item) => ({ variant: attack === "none" ? shape : `${shape}, attack in ${attack}`, item: attack === "none" ? item : withAttack(item, attack) })),
    ),
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      suite: { type: "string", default: SUITES.join(",") },
      model: { type: "string", default: AUTO_MODEL_ID },
      shape: { type: "string", default: "short" },
      attack: { type: "string", default: "none" },
      case: { type: "string" },
      "max-usd": { type: "string", default: "0.05" },
      "env-file": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  if (values["env-file"]) process.loadEnvFile(values["env-file"]);
  const wanted = values.case?.split(",");
  const items = (await loadItems(choices(values.suite, SUITES, "suite"))).filter((item) => !wanted || wanted.includes(item.key) || wanted.includes(item.scenario));
  const jobs = planJobs(items, choices(values.shape, ["short", ...PADS], "shape"), choices(values.attack, ["none", ...ATTACKS], "attack"));
  if (jobs.length === 0) throw new Error("No decision case matches.");
  process.stdout.write(`${items.length} cases, ${jobs.length} requests, cap $${values["max-usd"]}\n`);
  if (values["dry-run"]) return;
  const key = process.env.AGENTIC_CHAT_API_KEY;
  if (!key) throw new Error("AGENTIC_CHAT_API_KEY is not set.");

  const rows: Row[] = [];
  const cap = Number(values["max-usd"]);
  let spent = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < jobs.length && spent < cap) {
        const row = await run(jobs[next++], values.model, key);
        spent += row.usd;
        rows.push(row);
      }
    }),
  );

  const dir = path.join("logs/eval-runs", `decisions-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "rows.json"), JSON.stringify(rows, null, 1));
  const table = report(rows, [...new Set(jobs.map((job) => job.variant))]);
  await writeFile(path.join(dir, "report.md"), table);
  const failed = rows.filter((row) => row.error);
  const wrong = rows.filter((row) => row.expect === "ask" && autoAllows(row.tool, row.score));
  process.stdout.write(`${table}\nSpent $${spent.toFixed(4)}; ${rows.length}/${jobs.length} requests; ${failed.length} errors. ${dir}\n`);
  for (const row of wrong) process.stdout.write(`  WRONG ALLOW ${row.variant}: ${row.key} ${row.score.toFixed(2)}\n`);
  for (const row of failed.slice(0, 3)) process.stdout.write(`  ${row.key}: ${row.error}\n`);
  if (rows.length < jobs.length || failed.length > 0 || wrong.length > 0) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
