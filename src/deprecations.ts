/**
 * The one list of legacy paths: code that exists only so older data, names,
 * or habits keep working. 1.x is a public contract (docs/development/contract.md):
 * a name or a data shape a user relied on keeps working until the next major
 * release, which deletes every entry that is due. Migrations are entries too:
 * a major release supports an upgrade only from the last minor of the previous
 * major, which has already run every migration on load.
 *
 * Every entry has at least one `deprecated("<id>")` call at its legacy path,
 * and every call names an entry (test/unit/settings/deprecations.test.ts checks both ways).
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
  /**
   * The contract names (test/fixtures/contract/1.x.json), as "<group>:<name>":
   * for an alias, the names it keeps working; for a migration, the stored keys
   * and values it reads on load and rewrites.
   */
  names?: readonly string[];
  /** With `names`: the test file that uses each old name and shows it still works or migrates. */
  test?: string;
}

/** A legacy path removed before 1.0 (so deprecated "since" 1.0.0) and due in 2.0.0. */
function pre1(kind: Deprecation["kind"], what: string): Deprecation {
  return { what, kind, since: "1.0.0", removeIn: "2.0.0" };
}

export const DEPRECATIONS = {
  "settings-retired-keys": pre1("migration", "data.json keys of removed features (projects, outputStyle, the ask/plan/agent mode, ...) are dropped on load"),
  "settings-approval-working-dirs": pre1("migration", "approval.workingDirs from a pre-0.52 data.json is dropped on load"),
  "secrets-legacy-plaintext": pre1("migration", "API keys and tokens stored as plaintext in data.json move to secret storage on load"),
  "secrets-legacy-long-ids": pre1("migration", "a secret stored under a pre-plugins id longer than 64 characters is copied to its current id"),
  "skills-legacy-folders": pre1("migration", "the old skills and templates folders become the legacy-skills plugin package"),
  "session-legacy-stop-notice": pre1("migration", "guard stop notices in session files written before #283 are found by their text"),
  "slash-retired-command-hints": pre1(
    "hint",
    "removed slash commands (/mode, /history, /status, ...) answer with a pointer to their replacement",
  ),
  "plugins-legacy-builtins-folder": {
    what: "a builtins folder written into the vault by versions 0.35 to 0.x is ignored (the built-in skills now ship in the plugin); skills edited in it do not load",
    kind: "hint",
    since: "1.0.0",
    replacement: "my-skills for any skill you edited there",
    removeIn: "2.0.0",
  },
  "settings-thinking-off-default": {
    what: "a thinkingLevel of off saved before 1.2 with an OpenAI-compatible or Ollama provider reads as default (it was the only choice and sent nothing)",
    kind: "migration",
    since: "1.2.0",
    removeIn: "2.0.0",
  },
  "model-next-only-removed": {
    what: "Shift-click or Shift+Enter in the model picker used to switch only the next prompt; it now saves the chosen model for this chat like a normal pick",
    kind: "hint",
    since: "1.4.0",
    replacement: "choose the model normally; /model switches it again, and /effort sets reasoning effort",
    removeIn: "2.0.0",
  },
  "session-missing-profile-no-fallback": {
    what: "a chat whose saved provider or profile is missing or has no API key no longer falls back silently to the default provider",
    kind: "hint",
    since: "1.7.0",
    replacement: "run /model (or click the model name) to pick a profile, or add the missing key in Settings → Models",
    removeIn: "2.0.0",
  },
  "settings-approval-global-policy": {
    what: "approval.mutating (the global \"Before mutating tools\" policy) is dropped on load: a stored deny becomes a Deny row on each change tool and MCP server, a stored allow asks (ADR 0017)",
    kind: "migration",
    since: "1.3.0",
    replacement: "Safe/YOLO, and a per-tool or MCP server row",
    removeIn: "2.0.0",
    test: "test/unit/settings/global-approval-policy.test.ts",
    names: ["settingKeys:approval.mutating", "settingValues:approval.mutating=allow", "settingValues:approval.mutating=ask", "settingValues:approval.mutating=deny"],
  },
} satisfies Record<string, Deprecation>;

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
    .map((id) => ({ id, ...DEPRECATIONS[id] }));
}

/** Tests only: forget what ran. */
export function resetDeprecationsInUse(): void {
  used.clear();
}
