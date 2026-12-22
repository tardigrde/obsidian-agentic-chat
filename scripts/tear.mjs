#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints each model's report. */
/**
 * Run every tear model (`test/tear/*.tear.ts`): seeded action sequences
 * against real code, with shrinking and a replay token on failure.
 *
 *   npm run test:tear [-- <name>...]
 *
 * Needs Bun on PATH. Extra flags (`--replay`, `--plant-bug`) are passed to tear.
 * A run that executes nothing is a failure.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const TEAR_DIR = path.join("test", "tear");
const DEFAULT_RUNS = 100;
/** Seeded runs per model, kept so that the whole set stays near one minute. */
const RUNS = { session: 200, steering: 60, "compaction-rewind": 40 };

/** The model files to run: all of them, or those named. */
export function selectModels(files, names = []) {
  const models = files.filter((file) => file.endsWith(".tear.ts")).sort((a, b) => a.localeCompare(b));
  if (names.length === 0) return models;
  return models.filter((file) => names.includes(file.slice(0, -".tear.ts".length)));
}

export function runsFor(file) {
  return RUNS[file.slice(0, -".tear.ts".length)] ?? DEFAULT_RUNS;
}

/** Passed only when tear exited 0 and reports at least one passed run. */
export function modelPassed(status, output) {
  const passed = /(\d+)\/\d+ passed/.exec(output);
  return status === 0 && passed !== null && Number(passed[1]) > 0;
}

function main(args) {
  const names = args.filter((arg, index) => !arg.startsWith("-") && !args[index - 1]?.startsWith("--replay"));
  const flags = args.filter((arg) => !names.includes(arg));
  const models = selectModels(readdirSync(TEAR_DIR), names);
  if (models.length === 0) {
    console.error(`tear: no model in ${TEAR_DIR} matches ${names.join(", ") || "*.tear.ts"}`);
    return 1;
  }
  const bin = path.join("node_modules", ".bin", "tear");
  const env = { ...process.env, TEAR_BUN: path.resolve(TEAR_DIR, "bun-with-obsidian-mock.sh") };
  const failed = [];
  for (const model of models) {
    const argv = ["test", path.join(TEAR_DIR, model), "--runs", String(runsFor(model)), ...flags];
    const result = spawnSync(bin, argv, { env, encoding: "utf8", timeout: 10 * 60 * 1000 });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    process.stdout.write(output);
    if (!modelPassed(result.status, output)) failed.push(model);
  }
  console.log(`tear: ${models.length - failed.length}/${models.length} models passed`);
  if (failed.length > 0) console.error(`tear: FAIL ${failed.join(", ")} (needs Bun on PATH; see docs/development/tear.md)`);
  return failed.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
