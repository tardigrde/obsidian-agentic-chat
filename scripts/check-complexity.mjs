#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the complexity gate result. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { svelteScripts } from "./lib/svelte-scripts.mjs";

/**
 * The complexity budget (#595). Three numbers per `src/` file can only go down:
 *
 * - **file lines**: a file outside the budget may have `maxNewFileLines`; a
 *   file over it keeps its own cap.
 * - **module-level mutable state**: a top-level `let`/`var`, or a top-level
 *   empty `new Map()`/`Set`/`WeakMap`/`WeakSet` (a cache or a registry). A
 *   lookup table built from data is not state.
 * - **import edges** between `src/` folders (`ui -> agent`; files directly in
 *   `src/` are `(root)`), type imports included.
 *
 * A number over the budget fails. A number under it fails too, until the
 * budget is lowered with `--tighten` (lowers, never raises or adds). Raising a
 * number is an edit to the budget file that the owner agrees to in the PR.
 */
export const SOURCE_DIR = "src";
export const BUDGET_FILE = "config/complexity-budget.json";
const EXCLUDED_DIRS = new Set(["src/vendor"]);
const STATE_CONSTRUCTORS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const ROOT_FOLDER = "(root)";

/** Code-point order, the same on every machine (no locale). */
function byCodePoint(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sourceFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(rel)) walk(rel);
      } else if (rel.endsWith(".svelte") || (rel.endsWith(".ts") && !rel.endsWith(".d.ts"))) {
        files.push(rel);
      }
    }
  };
  walk(SOURCE_DIR);
  return files.sort(byCodePoint);
}

function lineCount(text) {
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function folderOf(rel) {
  const parts = rel.split("/");
  return parts.length > 2 ? parts[1] : ROOT_FOLDER;
}

function mutableStateCount(source) {
  let count = 0;
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const declaration of statement.declarationList.declarations) {
      if (!isConst) {
        count += 1;
        continue;
      }
      const init = declaration.initializer;
      if (
        init &&
        ts.isNewExpression(init) &&
        ts.isIdentifier(init.expression) &&
        STATE_CONSTRUCTORS.has(init.expression.text) &&
        (init.arguments?.length ?? 0) === 0
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function importTargets(source) {
  const targets = [];
  for (const statement of source.statements) {
    const isModuleStatement = ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement);
    if (!isModuleStatement || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (specifier.startsWith(".")) targets.push(specifier);
  }
  return targets;
}

/** Today's numbers for `<root>/src`. */
export function measure(root = process.cwd()) {
  const fileLines = {};
  const mutableState = {};
  const edges = new Set();
  for (const rel of sourceFiles(root)) {
    const text = readFileSync(path.join(root, rel), "utf8");
    fileLines[rel] = lineCount(text);
    // Only the module script of a component is shared; each instance has its own state.
    const parts = rel.endsWith(".svelte") ? svelteScripts(text) : [{ code: text, module: true }];
    const sources = parts.map(({ code, module }) => ({ module, source: ts.createSourceFile(`${rel}.ts`, code, ts.ScriptTarget.Latest, true) }));
    const state = sources.reduce((sum, { module, source }) => sum + (module ? mutableStateCount(source) : 0), 0);
    if (state > 0) mutableState[rel] = state;
    for (const specifier of sources.flatMap(({ source }) => importTargets(source))) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), specifier));
      const targetFile = existsSync(path.join(root, `${target}.ts`)) || !existsSync(path.join(root, target, "index.ts")) ? `${target}.ts` : `${target}/index.ts`;
      const from = folderOf(rel);
      const to = folderOf(targetFile);
      if (from !== to) edges.add(`${from} -> ${to}`);
    }
  }
  return { fileLines, mutableState, importEdges: [...edges].sort(byCodePoint) };
}

function sortedObject(object) {
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => byCodePoint(a, b)));
}

/** A budget that holds exactly today's numbers. */
export function budgetFrom(measured, maxNewFileLines) {
  return {
    maxNewFileLines,
    fileLines: sortedObject(Object.fromEntries(Object.entries(measured.fileLines).filter(([, lines]) => lines > maxNewFileLines))),
    mutableState: sortedObject(measured.mutableState),
    importEdges: [...measured.importEdges].sort(byCodePoint),
  };
}

/** `over`: numbers above the budget (fail). `stale`: numbers below it (lower the budget). */
export function compareBudget(measured, budget) {
  const over = [];
  const stale = [];
  const lineFiles = [...new Set([...Object.keys(measured.fileLines), ...Object.keys(budget.fileLines)])].sort(byCodePoint);
  for (const file of lineFiles) {
    const lines = measured.fileLines[file];
    const cap = budget.fileLines[file];
    if (cap === undefined) {
      if (lines > budget.maxNewFileLines) {
        over.push(`${file}: ${lines} lines, a file outside the budget may have ${budget.maxNewFileLines}`);
      }
    } else if (lines === undefined) {
      stale.push(`${file}: gone, budget ${cap} lines`);
    } else if (lines > cap) {
      over.push(`${file}: ${lines} lines, budget ${cap}`);
    } else if (lines < cap) {
      stale.push(`${file}: ${lines} lines, budget ${cap}`);
    }
  }
  const stateFiles = [...new Set([...Object.keys(measured.mutableState), ...Object.keys(budget.mutableState)])].sort(byCodePoint);
  for (const file of stateFiles) {
    const count = measured.mutableState[file] ?? 0;
    const cap = budget.mutableState[file] ?? 0;
    const text = `${file}: ${count} module-level mutable value(s), budget ${cap}`;
    if (count > cap) over.push(text);
    else if (count < cap) stale.push(text);
  }
  const allowed = new Set(budget.importEdges);
  const found = new Set(measured.importEdges);
  for (const edge of measured.importEdges) if (!allowed.has(edge)) over.push(`new import edge: ${edge}`);
  for (const edge of budget.importEdges) if (!found.has(edge)) stale.push(`import edge gone: ${edge}`);
  return { over, stale };
}

/** Lower every number to today's and drop what is gone; never raise a number or add an entry. */
export function tightenBudget(measured, budget) {
  const fileLines = {};
  for (const [file, cap] of Object.entries(budget.fileLines)) {
    const lines = measured.fileLines[file];
    if (lines !== undefined && lines > budget.maxNewFileLines) fileLines[file] = Math.min(cap, lines);
  }
  const mutableState = {};
  for (const [file, cap] of Object.entries(budget.mutableState)) {
    const count = Math.min(cap, measured.mutableState[file] ?? 0);
    if (count > 0) mutableState[file] = count;
  }
  const found = new Set(measured.importEdges);
  return {
    maxNewFileLines: budget.maxNewFileLines,
    fileLines: sortedObject(fileLines),
    mutableState: sortedObject(mutableState),
    importEdges: budget.importEdges.filter((edge) => found.has(edge)),
  };
}

function main() {
  const root = process.cwd();
  const budgetPath = path.join(root, BUDGET_FILE);
  const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
  const measured = measure(root);
  if (process.argv.includes("--tighten")) {
    writeFileSync(budgetPath, `${JSON.stringify(tightenBudget(measured, budget), null, 2)}\n`);
    console.log(`complexity: lowered ${BUDGET_FILE} to today's numbers`);
  }
  const current = JSON.parse(readFileSync(budgetPath, "utf8"));
  const { over, stale } = compareBudget(measured, current);
  if (over.length > 0 || stale.length > 0) {
    console.error(`complexity: FAIL (${over.length} over the budget, ${stale.length} below it)`);
    for (const line of over) console.error(`  - over: ${line}`);
    for (const line of stale) console.error(`  - below: ${line}`);
    if (over.length > 0) console.error("  Over: make the change smaller, or split the file. Raising the budget needs the owner's ok in the PR.");
    if (stale.length > 0) console.error("  Below: good. Lock it in with `npm run check:complexity -- --tighten`.");
    process.exitCode = 1;
    return;
  }
  const stateTotal = Object.values(measured.mutableState).reduce((sum, count) => sum + count, 0);
  console.log(
    `complexity: PASS (${Object.keys(current.fileLines).length} files over ${current.maxNewFileLines} lines, ` +
      `${stateTotal} module-level mutable values, ${measured.importEdges.length} folder import edges)`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
