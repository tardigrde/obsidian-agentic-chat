/**
 * The one list of legacy paths: code that exists only so older data, names,
 * or habits keep working. 1.x is a public contract (docs/development/contract.md):
 * a name or a data shape a user relied on keeps working until the next major
 * release, which deletes every entry that is due. Migrations are entries too:
 * a major release supports an upgrade only from the last minor of the previous
 * major, which has already run every migration on load.
 *
 * Every entry has at least one `deprecated("<id>")` call at its legacy path,
 * and every call names an entry (test/deprecations.test.ts checks both ways).
 */

export interface Deprecation {
  /** What still works, in one line for `/doctor`. */
  what: string;
  /** `migration`: old stored data is rewritten on load. `alias`: an old name still works. `hint`: an old word gets a pointer. */
  kind: "migration" | "alias" | "hint";
  /** The release that deprecated it. Pre-1.0 removals carry "1.0.0". */
  since: string;
  /** What to use instead, when the user has to act. */
  replacement?: string;
  /** The major release that deletes the legacy path. */
  removeIn: "2.0.0";
  /** For an alias: the contract names it keeps working, as "<group>:<name>" (test/fixtures/contract/1.x.json). */
  names?: readonly string[];
}

export const DEPRECATIONS = {
  "settings-retired-keys": {
    what: "data.json keys of removed features (projects, outputStyle, mode, ...) are dropped on load",
    kind: "migration",
    since: "1.0.0",
    removeIn: "2.0.0",
  },
  "settings-approval-working-dirs": {
    what: "approval.workingDirs from a pre-0.52 data.json is dropped on load",
    kind: "migration",
    since: "1.0.0",
    removeIn: "2.0.0",
  },
  "settings-retired-modes": {
    what: "the retired ask, plan, and agent modes load as Safe mode",
    kind: "migration",
    since: "1.0.0",
    removeIn: "2.0.0",
  },
  "secrets-legacy-plaintext": {
    what: "API keys and tokens stored as plaintext in data.json move to secret storage on load",
    kind: "migration",
    since: "1.0.0",
    removeIn: "2.0.0",
  },
  "skills-legacy-folders": {
    what: "the old skills and templates folders become the legacy-skills plugin package",
    kind: "migration",
    since: "1.0.0",
    removeIn: "2.0.0",
  },
  "session-legacy-stop-notice": {
    what: "guard stop notices in session files written before #283 are found by their text",
    kind: "migration",
    since: "1.0.0",
    removeIn: "2.0.0",
  },
  "slash-retired-command-hints": {
    what: "removed slash commands (/mode, /history, /status, ...) answer with a pointer to their replacement",
    kind: "hint",
    since: "1.0.0",
    removeIn: "2.0.0",
  },
} as const satisfies Record<string, Deprecation>;

export type DeprecationId = keyof typeof DEPRECATIONS;

/**
 * The legacy paths this plugin load has used. Module state on purpose: the
 * plugin is one instance per vault window, and `/doctor` reads it to tell the
 * user what the next major will stop accepting.
 */
const used = new Set<DeprecationId>();

/** Record that a legacy path ran. Call it where the legacy input is accepted. */
export function deprecated(id: DeprecationId): void {
  used.add(id);
}

/** The deprecations that ran since the plugin loaded, in list order. */
export function deprecationsInUse(): Array<{ id: DeprecationId } & Deprecation> {
  return (Object.keys(DEPRECATIONS) as DeprecationId[])
    .filter((id) => used.has(id))
    .map((id) => ({ id, ...(DEPRECATIONS[id] as Deprecation) }));
}

/** Tests only: forget what ran. */
export function resetDeprecationsInUse(): void {
  used.clear();
}
