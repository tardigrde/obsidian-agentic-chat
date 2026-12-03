/**
 * The Obsidian release every e2e run uses unless OBSIDIAN_VERSIONS asks for
 * another. A pinned version keeps a commit's result the same from day to day;
 * the nightly canary (.github/workflows/obsidian-canary.yml) runs `latest` so a
 * new Obsidian release shows up there first. Format: "<app>/<installer>".
 * CI keys the Obsidian cache on this file.
 */
export const PINNED_OBSIDIAN_VERSIONS = "1.15.1/1.15.1";

/** @param {Record<string, string | undefined>} env */
export function e2eObsidianVersions(env = process.env) {
  return env.OBSIDIAN_VERSIONS?.trim() || PINNED_OBSIDIAN_VERSIONS;
}
