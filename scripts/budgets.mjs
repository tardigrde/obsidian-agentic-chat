/**
 * `npm run budgets`: bundle size and the speed measurements against config/budgets.json.
 * Over budget is reported, not failed. A run that could not measure fails.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, rmSync, statSync } from "node:fs";
import process from "node:process";
import { compareBudgets, renderTable } from "./budgets-core.mjs";

function run(args, env = process.env) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit", env });
  if (result.error) console.error(result.error);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const limits = JSON.parse(readFileSync("config/budgets.json", "utf8"));
// Size is what users install; speed is measured on the same bundle.
run(["scripts/build.mjs", "production"]);
const bundle = { bundle_kb: Math.round(statSync("main.js").size / 1024) };
// An earlier run's numbers must not pass for this one's.
rmSync("logs/budgets/speed.json", { force: true });
// The app runner brings the hidden display and the busy-port check.
run(["--import", "tsx", "scripts/run-e2e.ts"], { ...process.env, WDIO_CONFIG: "./config/wdio.budgets.conf.mts" });
const speed = JSON.parse(readFileSync("logs/budgets/speed.json", "utf8"));
const table = renderTable(compareBudgets(limits, { ...speed, ...bundle }));
console.log(`\n${table}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Speed and size budgets\n\n${table}\n`);
