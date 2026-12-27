/**
 * How much of the plugin a chaos run reached: which functions of `src/` ran.
 * The driver reads V8's precise coverage over DevTools; this module turns the
 * offsets in the bundle into source files with the bundle's source map.
 */

import { existsSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import ts from "typescript";

/** `Profiler.takePreciseCoverage`, only the parts this module reads. */
export type V8Coverage = {
  result: Array<{ url: string; functions: Array<{ ranges: Array<{ startOffset: number; count: number }> }> }>;
};

export const PLUGIN_SCRIPT_URL = "plugin:agentic-chat";

/** Offsets of plugin functions that ran. */
export function ranOffsets(coverage: V8Coverage): number[] {
  return coverage.result
    .filter((script) => script.url === PLUGIN_SCRIPT_URL)
    .flatMap((script) => script.functions)
    .filter((fn) => fn.ranges.length > 0 && fn.ranges[0].count > 0)
    .map((fn) => fn.ranges[0].startOffset);
}

export type SourceCoverage = {
  run: number;
  total: number;
  files: Array<{ file: string; run: number; total: number }>;
  /** Where each function that ran starts: `src/file.ts:line:column`, both from 0. */
  ran?: string[];
};

/** The head of a function: from its first character to its body. V8 starts a method at its name, TypeScript at `async` or `static`. */
export type FunctionHead = { start: number; body: number };

export function functionHeads(code: string): FunctionHead[] {
  const heads: FunctionHead[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && "body" in node && node.body) heads.push({ start: node.getStart(root), body: (node.body as ts.Node).getStart(root) });
    ts.forEachChild(node, visit);
  };
  const root = ts.createSourceFile("main.js", code, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
  visit(root);
  return heads;
}

/**
 * Obsidian wraps a plugin in a function before it runs it, so V8's offsets are
 * a few characters after the bundle's. Take the shift that fits the most.
 */
export function wrapperShift(ran: readonly number[], starts: ReadonlySet<number>, max = 120): number {
  const sample = ran.slice(0, 400);
  let best = { shift: 0, hits: -1 };
  for (let shift = 0; shift <= max; shift += 1) {
    const hits = sample.filter((offset) => starts.has(offset - shift)).length;
    if (hits > best.hits) best = { shift, hits };
  }
  return best.shift;
}

type SourcePlace = { file: string; at: string };

function sourceLookup(code: string, map: ConstructorParameters<typeof SourceMap>[0]): (offset: number) => SourcePlace | undefined {
  const lines = [0];
  for (let index = code.indexOf("\n"); index >= 0; index = code.indexOf("\n", index + 1)) lines.push(index + 1);
  const sourceMap = new SourceMap(map);
  return (offset) => {
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (lines[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    const entry = sourceMap.findEntry(low, offset - lines[low]);
    const source = "originalSource" in entry ? entry.originalSource : undefined;
    const at = source ? source.lastIndexOf("src/") : -1;
    if (!source || at < 0 || source.includes("node_modules") || source.includes("src/vendor/") || !("originalLine" in entry)) return undefined;
    return { file: source.slice(at), at: `${source.slice(at)}:${entry.originalLine}:${entry.originalColumn}` };
  };
}

/** Functions of `src/` that ran, per file. */
export function coverageBySource(ran: readonly number[], code: string, map: ConstructorParameters<typeof SourceMap>[0]): SourceCoverage {
  const heads = functionHeads(code);
  const shift = wrapperShift(ran, new Set(heads.map((head) => head.start)));
  const sourceOf = sourceLookup(code, map);
  const files = new Map<string, { run: number; total: number }>();
  const hits = new Set(ran.map((offset) => offset - shift));
  const ranAt: string[] = [];
  const didRun = ({ start, body }: FunctionHead): boolean => {
    for (let offset = start; offset <= body; offset += 1) if (hits.has(offset)) return true;
    return false;
  };
  for (const head of heads) {
    const place = sourceOf(head.start);
    if (!place) continue;
    const entry = files.get(place.file) ?? { run: 0, total: 0 };
    entry.total += 1;
    if (didRun(head)) {
      entry.run += 1;
      ranAt.push(place.at);
    }
    files.set(place.file, entry);
  }
  const rows = [...files].map(([file, counts]) => ({ file, ...counts })).sort((a, b) => a.file.localeCompare(b.file));
  return { run: rows.reduce((sum, row) => sum + row.run, 0), total: rows.reduce((sum, row) => sum + row.total, 0), files: rows, ran: ranAt };
}

export function readSourceCoverage(ran: readonly number[], bundle: string, mapFile: string): SourceCoverage | undefined {
  if (ran.length === 0 || !existsSync(bundle) || !existsSync(mapFile)) return undefined;
  return coverageBySource(ran, readFileSync(bundle, "utf8"), JSON.parse(readFileSync(mapFile, "utf8")) as never);
}

/** The files with the most code that never ran: where the next run should go. */
export function leastCovered(coverage: SourceCoverage, count = 12): Array<{ file: string; run: number; total: number }> {
  return [...coverage.files].sort((a, b) => b.total - b.run - (a.total - a.run)).slice(0, count);
}
