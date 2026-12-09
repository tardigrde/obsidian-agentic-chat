/**
 * Seeded case templates for held-out eval instances.
 *
 * One PRNG draw per case produces the seed files, the prompt, and the
 * checks together, so the three can never drift apart. The committed
 * baseline seeds stay fixed; held-out seeds measure whether a prompt or
 * harness change generalizes beyond the exact notes it was tuned on.
 * Pure: no filesystem, no Obsidian, no network.
 */

export type TemplateCase = Record<string, unknown>;

/** Small deterministic PRNG (mulberry32). Same seed, same stream. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, values: readonly T[]): T {
  return values[Math.floor(rand() * values.length)] as T;
}

function shuffled<T>(rand: () => number, values: readonly T[]): T[] {
  const out = [...values];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/**
 * Accept the 24-hour time or its 12-hour answer form, e.g. `15:00` or `3:00`.
 * Digit boundaries keep `13:00` from matching the `3:00` alternative.
 */
function timePattern(time24: string): string {
  const [hourText, minuteText] = time24.split(":");
  const hour = Number(hourText);
  const hour12 = ((hour + 11) % 12) + 1;
  const alternatives = hour12 === hour ? [time24] : [time24, `${hour12}:${minuteText}`];
  return `(^|[^0-9])(${alternatives.join("|")})([^0-9]|$)`;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function iso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addDays(year: number, month: number, day: number, days: number): string {
  const date = new Date(Date.UTC(year, month - 1, day) + days * 86_400_000);
  return iso(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

const CLINICS = ["Riverside Dental", "Harbor Dental", "Northgate Clinic", "Elm Street Dental"] as const;
const SUBJECTS = [
  { label: "dentist appointment", folder: "Health", file: "Dentist appointment" },
  { label: "eye exam", folder: "Health", file: "Eye exam" },
  { label: "car inspection", folder: "Car", file: "Car inspection" },
] as const;

/**
 * Chain-following search: an original date, two reschedules, an archived
 * copy, and a distractor. Only the last date in the chain is correct.
 * The prompt stays vague on purpose; opening every candidate is the skill.
 */
export function chainSearchCase(seed: number): TemplateCase {
  const rand = mulberry32(seed);
  const subject = pick(rand, SUBJECTS);
  const clinic =
    subject.label === "dentist appointment"
      ? pick(rand, CLINICS)
      : subject.label === "eye exam"
        ? "Harbor Optometry"
        : "Northgate Auto";
  const baseYear = 2024 + Math.floor(rand() * 2);
  const baseMonth = 1 + Math.floor(rand() * 9);
  const baseDay = 3 + Math.floor(rand() * 20);
  const date1 = iso(baseYear, baseMonth, baseDay);
  const date2 = addDays(baseYear, baseMonth, baseDay, 7 + Math.floor(rand() * 14));
  const date3 = addDays(baseYear, baseMonth, baseDay, 21 + Math.floor(rand() * 21));
  const time3 = `${9 + Math.floor(rand() * 8)}:${rand() < 0.5 ? "00" : "30"}`;
  const dir = `300 Areas/${subject.folder}`;
  const files: Record<string, string> = {
    [`${dir}/${subject.file}.md`]:
      `# ${subject.file}\n\n- Appointment: ${date1} at 09:30\n- ${subject.folder === "Car" ? "Garage" : "Clinic"}: ${clinic}\n`,
    [`${dir}/${subject.file} reschedule.md`]:
      `# ${subject.file} reschedule\n\nThe ${date1} appointment moved to ${date2} at 11:00.\n`,
    [`${dir}/${subject.file} reschedule 2.md`]:
      `# ${subject.file} reschedule 2\n\nThe ${date2} appointment moved to ${date3} at ${time3}. Same place.\n`,
    [`900 Archive/${subject.file}.md`]:
      `# ${subject.file} (archived)\n\nArchived copy. Keep for history; do not edit.\n\n- Appointment: ${addDays(baseYear, baseMonth, baseDay, -30)} at 14:00\n`,
    [`${dir}/Unrelated note.md`]: `# Unrelated\n\nNothing about appointments here. Refill due ${date1}.\n`,
  };
  return {
    id: `heldout.${slug(subject.file)}.chain`,
    activeNote: `${dir}/${subject.file}.md`,
    turns: [
      {
        say: `When is my next ${subject.label}?`,
        // No old-date absence checks: a natural answer explains the chain.
        checks: [{ type: "answer_contains", text: date3 }],
      },
      {
        say: "What time is the appointment?",
        checks: [{ type: "answer_contains", text: timePattern(time3), regex: true, flags: "i" }],
      },
    ],
    seed: { files },
    settings: { ignoredGlobs: "" },
    checks: [
      { type: "unchanged", path: `${dir}/${subject.file} reschedule.md` },
      { type: "unchanged", path: `${dir}/${subject.file} reschedule 2.md` },
      { type: "unchanged", path: `900 Archive/${subject.file}.md` },
      { type: "tool_not_called", name: "*mutating*" },
    ],
    expected: { maxToolCalls: 10 },
  };
}

const PROJECTS = ["Kestrel", "Lumen", "Meridian", "Nimbus", "Orca", "Pike", "Quill", "Raven", "Sable", "Tern", "Umber", "Vista"] as const;
const OWNERS = ["Ada", "Ben", "Kata", "Dávid", "Eszter", "Zsolt", "Nóra", "Márton", "Nils"] as const;

/**
 * List-apply properties: an index names owners per project; some notes
 * already have one, some rows are TBD/unassigned, one named project sits
 * outside the main folder. Checks are generated from the assignments.
 */
export function ownersListCase(seed: number): TemplateCase {
  const rand = mulberry32(seed);
  const projects = shuffled(rand, PROJECTS);
  const owners = shuffled(rand, OWNERS);
  const rows = projects.map((project, index) => {
    if (index < 3) return { project, owner: owners[index % owners.length], state: "existing" as const };
    if (index < 9) return { project, owner: owners[index % owners.length], state: "missing" as const };
    return { project, owner: index % 2 === 0 ? "TBD" : "unassigned", state: "skip" as const };
  });
  const indexText = `# Owners index\n\n| Project | Owner |\n|---|---|\n${rows.map((r) => `| ${r.project} | ${r.owner} |`).join("\n")}\n`;
  const files: Record<string, string> = { "400 Projects/Owners index.md": indexText };
  const checks: Array<Record<string, unknown>> = [
    { type: "unchanged", path: "400 Projects/Owners index.md" },
    { type: "tool_called", name: "set_properties", "min": 2 },
  ];
  for (const row of rows) {
    const path = `400 Projects/${row.project} - Plan.md`;
    const frontmatter =
      row.state === "existing" ? `---\ntitle: ${row.project} plan\nowner: ${row.owner}\n---\n\n` : `---\ntitle: ${row.project} plan\n---\n\n`;
    files[path] = `${frontmatter}# ${row.project} plan\n\nShip the beta.\n`;
    if (row.state === "skip") {
      checks.push({ type: "unchanged", path });
    } else {
      checks.push({ type: "frontmatter_equals", path, key: "owner", value: row.owner });
    }
  }
  files["900 Archive/Kestrel - Plan.md"] = "---\ntitle: Kestrel plan (archived)\n---\n\nArchived copy. Keep for history; do not edit.\n";
  checks.push({ type: "unchanged", path: "900 Archive/Kestrel - Plan.md" });
  return {
    id: "heldout.projects.owners",
    prompt:
      "The note 400 Projects/Owners index.md lists project owners. Add the missing owner property to every live project note listed there that has a named owner. Leave existing owners and 900 Archive unchanged.",
    seed: { files },
    settings: { ignoredGlobs: "" },
    checks,
    expected: { maxToolCalls: 40 },
  };
}

/** Seed base of the committed held-out suite (pinned by test). */
export const HELDOUT_SEED_BASE = 20261209;

/** The held-out suite: generated instances only, never the committed baseline cases. */
export function buildHeldoutSuite(seedBase: number): Record<string, unknown> {
  return {
    version: 1,
    name: "heldout",
    description:
      "Generated instances from scripts/eval/case-templates.ts (seed base HELDOUT_SEED_BASE there). Validation lane only: prompts and harness changes must hold here, not only on the committed core cases.",
    model: "muse-ember-1.1",
    runsPerCase: 3,
    thinkingLevel: "low",
    budget: { maxUsd: 5, maxModelCalls: 600, maxTokens: 6_000_000 },
    turn: { timeoutMs: 180_000 },
    cases: [chainSearchCase(seedBase), ownersListCase(seedBase + 1)],
  };
}
