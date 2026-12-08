import { describe, expect, it } from "vitest";
import { createPrivateMatcher, isUnindexablePath } from "../../../src/vault/private-rules";

describe("private rules on notes Obsidian does not index", () => {
  const matcher = createPrivateMatcher("#private", undefined, (path) =>
    isUnindexablePath(path) ? "unknown" : null,
  );

  it("treats a hidden-folder note as private, but not skill files or new notes", () => {
    expect(matcher(".journal/2026.md")).toBe(true);
    expect(matcher(".agentic-plugins/p/skills/s/SKILL.md")).toBe(false);
    expect(matcher("Inbox/new.md")).toBe(false);
  });
});
