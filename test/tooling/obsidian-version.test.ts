import { describe, expect, it } from "vitest";
import { PINNED_OBSIDIAN_VERSIONS, e2eObsidianVersions } from "../../scripts/lib/obsidian-version.mjs";

describe("e2e Obsidian version", () => {
  it("is a pinned release by default, so the same commit gives the same result tomorrow", () => {
    expect(e2eObsidianVersions({})).toBe(PINNED_OBSIDIAN_VERSIONS);
    expect(PINNED_OBSIDIAN_VERSIONS).toMatch(/^\d+\.\d+\.\d+\/\d+\.\d+\.\d+$/);
  });

  it("lets the nightly canary ask for latest", () => {
    expect(e2eObsidianVersions({ OBSIDIAN_VERSIONS: "latest/latest" })).toBe("latest/latest");
    expect(e2eObsidianVersions({ OBSIDIAN_VERSIONS: "  " })).toBe(PINNED_OBSIDIAN_VERSIONS);
  });
});
