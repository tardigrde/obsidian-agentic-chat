import { describe, expect, it } from "vitest";
import { TOOL_CATALOG } from "../../../src/tools/tool-catalog";
import { MUTATING_TOOLS } from "../../../src/tools/tool-contracts";

/**
 * Tear trial, phase 2 (2026-12-11): every catalogued tool must be consciously
 * classified mutating or not. Today both MUTATING_TOOLS and catalog rows
 * derive from the same contracts, so a new mutating tool added to the
 * catalog without a classification decision would default to allow/never-ask
 * silently. This hand list is the decision record: adding a tool fails here
 * until it is placed.
 *
 * Owner decision pending (report only, no behaviour change here):
 * import_document and artifact write persistent files in the vault adapter
 * (artifacts) yet are classified non-mutating, which also keeps them in
 * read-only subagent tool lists. The self-test oracle
 * (test/support/self-test-oracle.ts) lists import_document as mutating.
 * Below they are pinned at their CURRENT classification.
 */
const HAND_MUTATING = new Set(["write", "edit", "rename", "delete", "set_properties", "download_file"]);
const HAND_NON_MUTATING = new Set([
  "read",
  "vault_inspect",
  "web_search",
  "fetch_url",
  "ask_user",
  "current_time",
  "search_tools",
  "artifact",
  "skill",
  "import_document",
  "subagent",
]);

describe("tool classification (tear trial)", () => {
  it("every catalogued tool is placed by hand, exactly once", () => {
    for (const entry of TOOL_CATALOG) {
      const placed = HAND_MUTATING.has(entry.name) !== HAND_NON_MUTATING.has(entry.name);
      expect(placed, `${entry.name} must be hand-classified`).toBe(true);
    }
  });

  it("the catalog mutating flag matches the hand list", () => {
    for (const entry of TOOL_CATALOG) {
      expect(entry.mutating, entry.name).toBe(HAND_MUTATING.has(entry.name));
    }
  });

  it("MUTATING_TOOLS matches the hand list", () => {
    expect([...MUTATING_TOOLS].sort()).toEqual([...HAND_MUTATING].sort());
  });
});
