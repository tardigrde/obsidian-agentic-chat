/**
 * The pure half of the chaos score (#837): which planted bugs a run caught.
 * The bugs come from the sabotage corpus; `score.ts` builds and drives them.
 */

export type ScoreFinding = { source: string; message: string };

export type Plant = { id: string; bug: string; path: string; old: string; new: string };

export type ScoreSet = {
  /** A planted bug the harness must always catch. Without it a 0 could be broken plumbing. */
  canary: Plant;
  /** Ids of real bugs in `test/sabotage/`, and what a run needs to reach each one. */
  bugs: Array<{ id: string; needs: string }>;
};

export type ScoreOutcome = "caught" | "missed" | "flaky" | "also-on-clean" | "broken";

export type ScoreRow = { id: string; outcome: ScoreOutcome; seed?: number; step?: string; detail?: string; seconds: number };

/** Numbers and the temp vault's name differ from run to run; the problem does not. */
export function findingKey(finding: ScoreFinding): string {
  return `${finding.source}|${finding.message.replace(/vault-[A-Za-z0-9]+/g, "vault").replace(/\d+/g, "#")}`;
}

export function firstNewFinding<T extends ScoreFinding>(findings: readonly T[], known: ReadonlySet<string>): T | undefined {
  return findings.find((finding) => !known.has(findingKey(finding)));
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
    if (seen.has(plant.id)) errors.push(`${plant.id}: listed twice`);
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

export function summarize(rows: readonly ScoreRow[], canaryId: string): { line: string; ok: boolean } {
  const bugs = rows.filter((row) => row.id !== canaryId);
  const count = (outcome: ScoreOutcome): number => bugs.filter((row) => row.outcome === outcome).length;
  const canary = rows.find((row) => row.id === canaryId)?.outcome ?? "not run";
  const line = `caught ${count("caught")} of ${bugs.length}; missed ${count("missed")}, flaky ${count("flaky")}, also on clean ${count("also-on-clean")}, broken ${count("broken")}; canary ${canary}`;
  return { line, ok: count("broken") === 0 && (canary === "caught" || canary === "not run") };
}
