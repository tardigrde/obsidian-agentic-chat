/**
 * The pure half of the nightly fuzz (#837): which findings are new, which steps
 * a finding needs, and the text of the one issue that lists them. `nightly.ts`
 * drives the runs.
 */

import { findingKey, type ScoreFinding } from "./score-core";

/** A finding that its own replay showed again. */
export type Confirmed = {
  key: string;
  message: string;
  seed: number;
  step: string;
  commit: string;
  /** The recorded decisions of the shortest run that still shows it, one JSON line each. */
  decisions: string[];
};

/**
 * What makes two findings one problem: the check, its sentence, and the start of
 * the text it quotes. More of that text differs from run to run.
 */
export function issueKey(finding: ScoreFinding): string {
  const key = findingKey(finding);
  const at = key.indexOf('"') + 1;
  return at === 0 ? key : key.slice(0, at) + key.slice(at).split('"')[0].slice(0, 12);
}

/** GitHub refuses a body over 65,536 characters. The rest is room for the short entries of a full issue. */
const BODY_LIMIT = 50_000;

const INTRO = `The nightly fuzz of #837 lists each problem here once, with the fewest steps that still showed it. A finding is a lead: a real bug, or a false alarm of a check. Fix a bug with its own test, then delete its entry: if it comes back it is listed again. Close this issue to get a new one.`;

/** The key is encoded: a finding's own text cannot fake or break the marker. */
const marker = (key: string): string => `<!-- chaos:${Buffer.from(key, "utf8").toString("base64")} -->`;

/** The lines outside every `~~~~` block. */
function unfenced(body: string): string[] {
  let fence = "";
  return body.split("\n").filter((line) => {
    if (fence) {
      if (line === fence) fence = "";
      return false;
    }
    fence = /^~{4,}/.exec(line)?.[0] ?? "";
    return fence === "";
  });
}

/** A marker counts only on a line of its own, outside every fenced block. */
export function knownKeys(body: string): Set<string> {
  const keys = unfenced(body).flatMap((line) => /^<!-- chaos:([A-Za-z0-9+/=]+) -->$/.exec(line)?.[1] ?? []);
  return new Set(keys.map((key) => Buffer.from(key, "base64").toString("utf8")));
}

/** Text of a run can hold `@names` and backticks: a fence longer than any run of tildes holds it all. */
function fenced(text: string, language = ""): string {
  const longest = Math.max(3, ...[...text.matchAll(/~+/g)].map((match) => match[0].length));
  const fence = "~".repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

function entry(finding: Confirmed): string {
  return [
    marker(finding.key),
    `### Seed ${finding.seed}, step ${finding.step}, at ${finding.commit}`,
    "",
    fenced(finding.message.slice(0, 600)),
    "",
    `<details><summary>${finding.decisions.length} step(s) that show it</summary>`,
    "",
    `Save the first block as \`r/explorer-decisions.jsonl\` and the second as \`r/plan.json\`, then \`npm run verify -- explore --replay r\`.`,
    "",
    fenced(finding.decisions.join("\n"), "json"),
    fenced(JSON.stringify({ mode: "fuzz", seed: finding.seed }), "json"),
    "",
    "</details>",
  ].join("\n");
}

/** What is left when the issue is full: the steps stay in the run's artifacts, which expire. */
const shortEntry = (finding: Confirmed): string =>
  [marker(finding.key), `- seed ${finding.seed}, step ${finding.step}, at ${finding.commit}. The issue is full, so the steps are only in the run's artifacts.`, fenced(finding.message.slice(0, 200))].join("\n");

/** The last size a body may have: GitHub takes 65,536 characters. */
const HARD_LIMIT = 65_000;

export function issueWith(body: string, found: readonly Confirmed[]): { body: string; added: number } {
  const known = knownKeys(body);
  let next = body;
  let added = 0;
  for (const finding of found) {
    if (known.has(finding.key)) continue;
    known.add(finding.key);
    const start = next || INTRO;
    const full = `${start}\n\n${entry(finding)}`;
    const fits = full.length <= BODY_LIMIT ? full : `${start}\n\n${shortEntry(finding)}`;
    if (fits.length > HARD_LIMIT) continue;
    next = fits;
    added += 1;
  }
  return { body: next, added };
}

/**
 * The decisions up to the step that showed the finding: what ran later cannot
 * matter. A finding of the run's end has no step number and keeps them all.
 */
export function upToStep(lines: readonly string[], step: string): string[] {
  const last = /\d+/.exec(step);
  return last ? lines.filter((line) => (JSON.parse(line) as { step: number }).step <= Number(last[0])) : [...lines];
}

/**
 * Delta debugging: leave out large parts first, then smaller ones, and keep a
 * shorter run only when it still shows the finding. `attempts` bounds the cost.
 */
export async function shrink<T>(steps: readonly T[], reproduces: (kept: T[]) => Promise<boolean>, attempts: number): Promise<T[]> {
  let kept = [...steps];
  let left = attempts;
  const leaveOut = async (at: number, size: number): Promise<boolean> => {
    const candidate = [...kept.slice(0, at), ...kept.slice(at + size)];
    if (candidate.length === 0) return false;
    left -= 1;
    if (!(await reproduces(candidate))) return false;
    kept = candidate;
    return true;
  };
  let size = Math.ceil(kept.length / 2);
  while (left > 0 && size > 0) {
    let removed = false;
    for (let at = 0; at < kept.length && left > 0; ) {
      if (await leaveOut(at, size)) removed = true;
      else at += size;
    }
    if (size === 1 && !removed) break;
    size = Math.min(removed ? size : Math.ceil(size / 2), Math.ceil(kept.length / 2));
  }
  return kept;
}

/** What a dead run says: from its first error line on, or else the end of its log. */
export function failureOf(log: string): string {
  const lines = log.split("\n");
  const at = lines.findIndex((line) => /Error\b/.test(line));
  return at < 0 ? log.slice(-900) : lines.slice(at).join("\n").slice(0, 900);
}

/** Whether a run shows this very finding: the whole message, not only what two rows share. */
export function sameFinding(findings: readonly ScoreFinding[], wanted: ScoreFinding): boolean {
  const key = findingKey(wanted);
  return findings.some((finding) => findingKey(finding) === key);
}

export type Verdict = { steps: string[] } | { notSeen: true } | { notRun: string };

/**
 * Whether the recorded run shows its finding again, and the fewest steps that do.
 * `replay` throws when it could not run, which says nothing about the finding.
 */
export async function confirm(recorded: () => readonly string[], replay: (kept: readonly string[]) => Promise<boolean>, attempts: number): Promise<Verdict> {
  try {
    const all = recorded();
    if (!(await replay(all))) return { notSeen: true };
    return { steps: await shrink(all, (kept) => replay(kept).catch(() => false), attempts) };
  } catch (error) {
    return { notRun: error instanceof Error ? error.message : String(error) };
  }
}

/** New seeds every day, so a night does not repeat the one before. */
export function nightSeeds(now: Date, count: number): number[] {
  const day = Math.floor(now.getTime() / 86_400_000);
  return Array.from({ length: count }, (_, index) => day * 100 + index + 1);
}
