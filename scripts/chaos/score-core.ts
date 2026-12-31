/**
 * The pure half of the chaos score (#837): which planted bugs a run caught.
 * The bugs come from the sabotage corpus; `score.ts` builds and drives them.
 */

import ts from "typescript";

export type ScoreFinding = { source: string; message: string };

export type Plant = { id: string; bug: string; path: string; old: string; new: string };

export type ScoreSet = {
  /** A planted bug the harness must always catch. Without it a 0 could be broken plumbing. */
  canary: Plant;
  /** Ids of real bugs in `test/sabotage/`, and what a run needs to reach each one. */
  bugs: Array<{ id: string; needs: string }>;
  /** Ids the harness is never tuned on: they say whether a gain carries over to bugs it was not built for. */
  holdout?: string[];
  /** Unseen ids, drawn after the holdout's misses were studied. */
  fresh?: string[];
  /** Known bugs of the clean build that show only sometimes, so one clean run can miss them. */
  open?: Array<{ key: string; bug: string }>;
};

export const SET_NAMES = ["main", "holdout", "fresh"] as const;
export type SetName = (typeof SET_NAMES)[number];

/** The set to score: the bugs the harness is built against, or the unseen ones. */
export function pickSet(set: ScoreSet, name: SetName): ScoreSet {
  return name === "main" ? set : { ...set, bugs: (set[name] ?? []).map((id) => ({ id, needs: "" })) };
}

export type ScoreOutcome = "caught" | "missed" | "flaky" | "also-on-clean" | "broken";

export type ScoreRow = {
  id: string;
  outcome: ScoreOutcome;
  seed?: number;
  step?: string;
  detail?: string;
  seconds: number;
  /** A missed bug: did the function that holds it run? Unset when that cannot be told. */
  ran?: boolean;
};

/** Numbers, session filenames, and the temp vault's name differ from run to run; the problem does not. */
export function findingKey(finding: ScoreFinding): string {
  return `${finding.source}|${finding.message
    .replace(/(chaos-monkey|vault)-[A-Za-z0-9]+/g, "$1")
    .replace(/[\w#-]{1,80}\.jsonl/g, "*.jsonl")
    .replace(/\d+/g, "#")}`;
}

/** `driver-result.json` puts the source in front of the message; the driver compares them apart. */
export function readFinding(saved: { step: string; message: string; source?: string }): ScoreFinding & { step: string } {
  const spelled = /^\[([^\]]+)\] ([\s\S]*)$/.exec(saved.message);
  if (saved.source || !spelled) return { step: saved.step, source: saved.source ?? "", message: saved.message };
  return { step: saved.step, source: spelled[1], message: spelled[2] };
}

/** `--seeds 1,2,3`: at least one, each once. A list that runs nothing would score every bug as missed. */
export function parseSeeds(value: string | undefined): number[] {
  const seeds = (value ?? "1,2,3").split(",").map((entry) => (/^\d+$/.test(entry.trim()) ? Number(entry) : Number.NaN));
  if (seeds.some(Number.isNaN) || new Set(seeds).size !== seeds.length) throw new Error(`--seeds must be different whole numbers, got "${value}"`);
  return seeds;
}

/** A flag's value, so `--only` with nothing after it does not mean the whole set. */
export function flagValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
}

/** What the replay on the clean build says. One that stopped before the finding's step says nothing. */
export function cleanVerdict(
  replay: { steps: number; findings: readonly ScoreFinding[]; stopped?: string },
  step: string,
  key: string,
  minSteps?: number,
): ScoreOutcome {
  if (replay.findings.some((finding) => findingKey(finding) === key)) return "also-on-clean";
  const digits = step.replace(/\D/g, "");
  if (digits.length > 0) return replay.steps >= Number(digits) ? "caught" : "flaky";
  const reached = minSteps !== undefined ? replay.steps >= minSteps : replay.steps > 0 && replay.stopped !== "crash";
  return reached ? "caught" : "flaky";
}

/**
 * The first seed whose find verifies. A find that does not is kept until a later
 * seed does better. A seed that does not run leaves the others to try; with
 * nothing found, its error stands, because "missed" means every seed ran.
 */
export async function firstCatch<T extends { outcome: ScoreOutcome }>(
  seeds: readonly number[],
  attempt: (seed: number) => Promise<T | undefined>,
): Promise<T | undefined> {
  let unsure: T | undefined;
  let failed: { error: unknown } | undefined;
  for (const seed of seeds) {
    try {
      const hit = await attempt(seed);
      if (hit?.outcome === "caught") return hit;
      unsure ??= hit;
    } catch (error) {
      failed ??= { error };
    }
  }
  if (!unsure && failed) throw failed.error;
  return unsure;
}

/** A known key that ends in `*` matches every finding that starts like it; a `*` inside it stands for any text. */
export function firstNewFinding<T extends ScoreFinding>(findings: readonly T[], known: ReadonlySet<string>): T | undefined {
  const literal = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const starts = [...known].filter((key) => key.endsWith("*")).map((key) => new RegExp(`^${key.slice(0, -1).split("*").map(literal).join(".*")}`));
  return findings.find((finding) => {
    const key = findingKey(finding);
    return !known.has(key) && !starts.some((start) => start.test(key));
  });
}

/** The plants to run, or every reason the set does not match the corpus and the source. */
export function resolvePlants(
  set: ScoreSet,
  corpus: readonly Plant[],
  readSource: (file: string) => string | null,
): { plants: Plant[]; errors: string[] } {
  const byId = new Map(corpus.map((entry) => [entry.id, entry]));
  const errors: string[] = [];
  const seen = new Set<string>();
  const plants: Plant[] = [];
  for (const plant of [set.canary, ...set.bugs.map((bug) => byId.get(bug.id) ?? bug)]) {
    if (seen.has(plant.id)) {
      errors.push(`${plant.id}: listed twice`);
      continue;
    }
    seen.add(plant.id);
    if (!("path" in plant)) {
      errors.push(`${plant.id}: not in test/sabotage`);
      continue;
    }
    const matches = readSource(plant.path)?.split(plant.old).length;
    if (matches !== 2) errors.push(`${plant.id}: its anchor must occur once in ${plant.path}, found ${matches ? matches - 1 : 0}`);
    else plants.push(plant);
  }
  return { plants, errors };
}

/** `split`/`join`, so a `$` in the replacement stays as written. */
export function plantSource(source: string, plant: Plant): string {
  return source.split(plant.old).join(plant.new);
}

/**
 * Whether a run executed the innermost function around a plant. False means the
 * random user never got there; true means no check saw what went wrong.
 */
export function plantRan(source: string, plant: Plant, ran: readonly string[]): boolean | undefined {
  if (!plant.path.endsWith(".ts")) return undefined;
  const script = source;
  const anchor = script.indexOf(plant.old);
  if (anchor < 0) return undefined;
  const file = ts.createSourceFile(plant.path, script, ts.ScriptTarget.ESNext, true);
  const innermost = (offset: number): ts.Node | undefined => {
    let found: ts.Node | undefined;
    const visit = (node: ts.Node): void => {
      if (offset < node.getStart(file) || offset >= node.end) return;
      if (ts.isFunctionLike(node) && "body" in node && node.body) found = node;
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(file, visit);
    return found;
  };
  const target = innermost(anchor + (plant.old.length - plant.old.trimStart().length));
  if (!target) return undefined;
  const lines = file.getLineStarts();
  return ran.some((place) => {
    const [path, line, column] = place.split(":");
    return path === plant.path && innermost(lines[Number(line)] + Number(column)) === target;
  });
}

export function summarize(rows: readonly ScoreRow[], canaryId: string): { line: string; ok: boolean } {
  const bugs = rows.filter((row) => row.id !== canaryId);
  const count = (outcome: ScoreOutcome): number => bugs.filter((row) => row.outcome === outcome).length;
  const canary = rows.find((row) => row.id === canaryId)?.outcome ?? "not run";
  const neverRan = bugs.filter((row) => row.outcome === "missed" && row.ran === false).length;
  const line = `caught ${count("caught")} of ${bugs.length}; missed ${count("missed")} (${neverRan} never ran), flaky ${count("flaky")}, also on clean ${count("also-on-clean")}, broken ${count("broken")}; canary ${canary}`;
  return { line, ok: count("broken") === 0 && (canary === "caught" || canary === "not run") };
}
