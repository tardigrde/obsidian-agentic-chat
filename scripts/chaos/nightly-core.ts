/**
 * The pure half of the nightly fuzz (#837): which findings are new, which steps
 * a finding needs, and the text of the one issue that lists them. `nightly.ts`
 * drives the runs.
 */

import { gzipSync } from "node:zlib";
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

/** A new session file has a new random name in every run. */
const stableKey = (finding: ScoreFinding): string => findingKey(finding).replace(/[\w#-]{1,80}\.jsonl/g, "*.jsonl");

/**
 * What makes two findings one problem: the check, its sentence, and the start of
 * the text it quotes. More of that text differs from run to run, and so do the
 * files a write touched and a session file's name.
 */
export function issueKey(finding: ScoreFinding): string {
  const key = stableKey(finding);
  const card = "approval card:";
  if (key.includes(card)) return key.slice(0, key.indexOf(card) + card.length);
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

/** The decisions file, as text or, for a replay with large pastes, packed small. */
function steps(finding: Confirmed, packed: boolean): [how: string, block: string] {
  const lines = finding.decisions.join("\n");
  if (!packed) return ["Save the first block as `r/explorer-decisions.jsonl`", fenced(lines, "json")];
  const text = gzipSync(`${lines}\n`).toString("base64").replace(/.{100}/g, "$&\n");
  return ["Save the first block as `r.b64`, run `mkdir -p r && base64 -d r.b64 | gunzip > r/explorer-decisions.jsonl`", fenced(text, "base64")];
}

function entry(finding: Confirmed, packed: boolean): string {
  const [how, block] = steps(finding, packed);
  return [
    marker(finding.key),
    `### Seed ${finding.seed}, step ${finding.step}, at ${finding.commit}`,
    "",
    fenced(finding.message.slice(0, 600)),
    "",
    `<details><summary>${finding.decisions.length} step(s) that show it</summary>`,
    "",
    `Check out ${finding.commit}. ${how}, and the second as \`r/plan.json\`, then \`npm run verify -- explore --replay r\`.`,
    "",
    block,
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

/** The issue with the new findings, and `appended`: what to add to the issue as it is now. */
export function issueWith(body: string, found: readonly Confirmed[]): { body: string; added: number; appended: string } {
  const known = knownKeys(body);
  let next = body;
  let added = 0;
  for (const finding of found) {
    if (known.has(finding.key)) continue;
    known.add(finding.key);
    const start = next || INTRO;
    // A new issue takes one large replay whole: a later one that large is packed.
    const room = next ? BODY_LIMIT : HARD_LIMIT;
    const whole = [false, true].map((packed) => `${start}\n\n${entry(finding, packed)}`).find((body) => body.length <= room);
    const fits = whole ?? `${start}\n\n${shortEntry(finding)}`;
    if (fits.length > HARD_LIMIT) continue;
    next = fits;
    added += 1;
  }
  return { body: next, added, appended: next.slice(body.length).trim() };
}

/**
 * The decisions up to the step that showed the finding: what ran later cannot
 * matter. A finding of the run's end has no step number and keeps them all.
 */
export function upToStep(lines: readonly string[], step: string): string[] {
  const found = /\d+/.exec(step);
  if (!found) return [...lines];
  const last = Number(found[0]);
  const stepOf = (line: string): number => (JSON.parse(line) as { step: number }).step;
  const kept = lines.filter((line) => stepOf(line) <= last);
  // A look that hangs records no action: without this one a replay would stop before it.
  const looks = kept.length > 0 && stepOf(kept.at(-1) as string) === last;
  return looks ? kept : [...kept, JSON.stringify({ step: last, decision: { action: "wait", seconds: 0, thought: "", expect: "", previous: "n/a" } })];
}

/** The lengths of the run's end that are tried before the slower search. */
const TAILS = [5, 20, 60];

/** A run being cut down, and how many replays are left for it. */
class Cut<T> {
  constructor(
    public kept: T[],
    private readonly reproduces: (kept: T[]) => Promise<boolean>,
    public left: number,
  ) {}

  /** Keeps `candidate` when it still shows the finding. */
  async take(candidate: T[]): Promise<boolean> {
    if (this.left === 0 || candidate.length === 0) return false;
    this.left -= 1;
    if (!(await this.reproduces(candidate))) return false;
    this.kept = candidate;
    return true;
  }
}

/** Leaves out one part of `size` steps after another. True when any could go. */
async function leaveParts<T>(cut: Cut<T>, size: number): Promise<boolean> {
  let removed = false;
  for (let at = 0; at < cut.kept.length && cut.left > 0; ) {
    if (await cut.take([...cut.kept.slice(0, at), ...cut.kept.slice(at + size)])) removed = true;
    else at += size;
  }
  return removed;
}

/**
 * Delta debugging: leave out large parts first, then smaller ones, and keep a
 * shorter run only when it still shows the finding. `attempts` bounds the cost.
 */
export async function shrink<T>(steps: readonly T[], reproduces: (kept: T[]) => Promise<boolean>, attempts: number): Promise<T[]> {
  const cut = new Cut([...steps], reproduces, attempts);
  // The cause is usually close to the step that showed it: try the last few first.
  for (const last of TAILS.filter((length) => length * 2 < steps.length)) {
    if (await cut.take(steps.slice(-last))) break;
  }
  let size = Math.ceil(cut.kept.length / 2);
  while (cut.left > 0 && size > 0) {
    const removed = await leaveParts(cut, size);
    if (size === 1 && !removed) break;
    size = Math.min(removed ? size : Math.ceil(size / 2), Math.ceil(cut.kept.length / 2));
  }
  return cut.kept;
}

/** What a dead run says: from its first error line on, or else the end of its log. */
export function failureOf(log: string): string {
  const lines = log.split("\n");
  const at = lines.findIndex((line) => /Error\b/.test(line));
  return at < 0 ? log.slice(-900) : lines.slice(at).join("\n").slice(0, 900);
}

/** Whether a run shows this very finding: the whole message, not only what two rows share. */
export function sameFinding(findings: readonly ScoreFinding[], wanted: ScoreFinding): boolean {
  const key = stableKey(wanted);
  return findings.some((finding) => stableKey(finding) === key);
}

/** What a replay says about a finding. One that hung before showing it says nothing, and throws. */
export function shownBy(replay: { stopped: string; findings: readonly ScoreFinding[] }, wanted: ScoreFinding): boolean {
  if (sameFinding(replay.findings, wanted)) return true;
  if (replay.stopped === "obsidian-unresponsive") throw new Error("Obsidian stopped responding during the replay");
  return false;
}

export function unstarted(seeds: readonly number[], attempted: ReadonlySet<number>): string[] {
  return seeds.filter((seed) => !attempted.has(seed)).map((seed) => `seed ${seed}: not started, no time left`);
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

export type Lead<R, F> = { key: string; seed: number; run: R; finding: F };

/** Each problem that is not listed, once, from the lowest seed that showed it. */
export function newProblems<F extends ScoreFinding, R extends { findings: readonly F[] }>(
  runs: ReadonlyArray<{ seed: number; run: R }>,
  known: ReadonlySet<string>,
): { fresh: Lead<R, F>[]; listed: number } {
  const fresh = new Map<string, Lead<R, F>>();
  let listed = 0;
  for (const { seed, run } of [...runs].sort((a, b) => a.seed - b.seed)) {
    for (const finding of run.findings) {
      const key = issueKey(finding);
      if (known.has(key)) listed += 1;
      else if (!fresh.has(key)) fresh.set(key, { key, seed, run, finding });
    }
  }
  return { fresh: [...fresh.values()], listed };
}

export type Night = {
  seeds: readonly number[];
  ran: number;
  maxSteps: number;
  minutes: number;
  commit: string;
  problems: number;
  listed: number;
  confirmed: readonly Confirmed[];
  notSeen: readonly string[];
  notReplayed: readonly string[];
  broken: readonly string[];
};

/** The one line of a night, and then each of its lists. */
export function summaryOf(night: Night): string {
  const left = night.problems - night.confirmed.length - night.notSeen.length;
  return `${night.ran} of ${night.seeds.length} seeds ran; ${night.problems} new problem(s), ${night.confirmed.length} confirmed, ${night.notSeen.length} not seen again, ${left} left for another night; ${night.listed} already listed`;
}

export function reportOf(night: Night): string {
  const section = (title: string, lines: readonly string[], most: number): string[] =>
    lines.length > 0 ? ["", `## ${title}`, "", ...lines.map((line) => `- ${line.replace(/\s+/g, " ").slice(0, most)}`)] : [];
  return [
    "# Nightly fuzz",
    "",
    `${summaryOf(night)}; ${night.minutes} min at ${night.commit}; seeds ${night.seeds.join(",")}; ${night.maxSteps} steps a run`,
    ...section("Confirmed", night.confirmed.map((entry) => `seed ${entry.seed} ${entry.step}, ${entry.decisions.length} step(s): ${entry.message}`), 250),
    ...section("Not seen again on replay", night.notSeen, 200),
    ...section("Not replayed", night.notReplayed, 400),
    ...section("Runs that did not finish", night.broken, 900),
  ].join("\n");
}

/** New seeds every day, so a night does not repeat the one before. */
export function nightSeeds(now: Date, count: number): number[] {
  const day = Math.floor(now.getTime() / 86_400_000);
  return Array.from({ length: count }, (_, index) => day * 100 + index + 1);
}
