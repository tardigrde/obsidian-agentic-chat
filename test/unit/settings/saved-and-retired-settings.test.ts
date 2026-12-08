import { describe, expect, it } from "vitest";
import { mergeSettings } from "../../../src/settings-schema";
import { retiredCommandHint } from "../../../src/ui/commands";

describe("small v1 fixes", () => {
  it("keeps a saved max thinking level", () => {
    expect(mergeSettings({ thinkingLevel: "max" }).thinkingLevel).toBe("max");
  });

  it.each(["planning", "endplan", "project", "adddir", "diag", "diagnostics"])("hints for removed /%s", (word) => {
    expect(retiredCommandHint(word)).toContain("was removed");
  });
});
