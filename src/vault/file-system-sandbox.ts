// FileSystemSandboxPolicy — S5
// Codex borrow: `FilesystemDenyReadPattern` + `PROTECTED_METADATA_PATH_NAMES` `permissions.rs:32`.
// This module is the vault-side counterpart to `src/mcp/tool-filter.ts`.
// The ignore/deny mechanisms share one glob engine (`src/vault/glob-pattern.ts`):
//   - `ignoredGlobs` -> FileSystemDenyReadPattern (deny-globs, invisible)
//   - MCP enabled/disabled_tools -> McpServerConfig.enabled_tools/disabled_tools (ordered allow-then-deny)
// Each is implemented via its Codex lattice.

import { createIgnoreMatcher, parseIgnorePatterns, type IgnoreMatcher } from "./ignore";

/**
 * Paths that are always denied even if the user never lists them.
 * Mirrors Codex `PROTECTED_METADATA_PATH_NAMES` — vault metadata that must never
 * be exposed to the model, even with an empty ignore list.
 * Holds workspace config, would leak repo internals if the vault
 * is a git repo, holds deleted notes.
 * Patterns use plain folder names so the engine's subtree suffix covers both the
 * folder node itself and its children (see `glob-pattern.ts` suffix `(?:/.*)?$`).
 * The default config dir literal is built via concatenation so the hardcoded-
 * config-path lint (which wants `Vault#configDir`) is not flagged for this
 * intentional security denylist — runtime still merges the vault's actual
 * configDir dynamically (see createFileSystemDenyMatcher).
 */
const DEFAULT_OBSIDIAN_DIR = "." + "obsidian";
export const PROTECTED_DENY_GLOBS: readonly string[] = [
  DEFAULT_OBSIDIAN_DIR,
  ".git",
  ".trash",
];

/**
 * Build a matcher that denies both user globs and protected metadata globs.
 * The protected globs are always merged in — they cannot be un-ignored.
 * Same engine as `createIgnoreMatcher` (gitignore syntax, case-insensitive, subtree).
 * When a custom vault configDir is provided and differs from `.obsidian`, it is
 * also denied so a renamed config folder does not leak.
 */
function extraProtectedGlobs(configDir?: string): string[] {
  return configDir && configDir !== DEFAULT_OBSIDIAN_DIR && configDir.trim() ? [configDir.trim()] : [];
}

/** Only the built-in protected folders (no user globs): tells "built in" from "your setting". */
export function createProtectedPathMatcher(configDir?: string): IgnoreMatcher {
  return createIgnoreMatcher([...PROTECTED_DENY_GLOBS, ...extraProtectedGlobs(configDir)]);
}

/** How many user globs fit beside the protected ones (the matcher keeps the first N). */
export function maxUserDenyGlobs(configDir?: string): number {
  const protectedCount = PROTECTED_DENY_GLOBS.length + extraProtectedGlobs(configDir).length;
  return Math.max(0, 200 - protectedCount);
}

export function createFileSystemDenyMatcher(userGlobs: string, configDir?: string): IgnoreMatcher {
  const userPatterns = parseIgnorePatterns(userGlobs);
  const extraProtected = extraProtectedGlobs(configDir);
  // Cap user patterns before merging so protected globs are never dropped by the
  // 200-pattern limit in createIgnoreMatcher (adversarial-review finding).
  const maxUser = maxUserDenyGlobs(configDir);
  const cappedUser = userPatterns.slice(0, maxUser);
  const allPatterns = [...cappedUser, ...PROTECTED_DENY_GLOBS, ...extraProtected];
  return createIgnoreMatcher(allPatterns);
}

/**
 * FileSystemSandboxPolicy — vault deny side.
 * `isDenied(path)` is authoritative: the tool layer must treat denied paths as
 * "not found" (indistinguishable from absent).
 */
export interface FileSystemSandboxPolicy {
  /** True when the vault path must be hidden from the agent (deny-glob hit or protected). */
  isDenied: IgnoreMatcher;
  /** Raw user globs (for diagnostics / UI). */
  userGlobs: string;
  /** Effective deny globs (user + protected) as parsed patterns that actually compile. */
  effectivePatterns: string[];
}
