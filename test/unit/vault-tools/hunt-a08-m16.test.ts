import { describe, expect, it } from "vitest";
import { TFile, type App } from "obsidian";
import { searchVault } from "../../../src/tools/vault/search-tools";
import { unwrapToolOutput } from "../../../src/tools/tool-output-wrapper";

// M16: content search loads each whole file with cachedRead and has no size
// bound at all, unlike read (bulk guardrail), PDF import, and document
// import. A several-hundred-MB .jsonl must be skipped by stat size before
// any read and counted in the existing skipped report.
describe("M16 vault search size bound", () => {
  it("skips a 300 MB file by stat size without reading it", async () => {
    const big = new TFile();
    big.path = "logs/big.jsonl";
    big.extension = "jsonl";
    (big as unknown as { stat: unknown }).stat = { size: 300 * 1024 * 1024, mtime: 1, ctime: 1 };
    const small = new TFile();
    small.path = "Notes/small.md";
    small.extension = "md";
    (small as unknown as { stat: unknown }).stat = { size: 20, mtime: 1, ctime: 1 };

    const read: string[] = [];
    const app = {
      vault: {
        getFiles: () => [big, small],
        cachedRead: async (file: TFile) => {
          read.push(file.path);
          return file.path === big.path ? "needle in the big log" : "needle in the small note";
        },
      },
    } as unknown as App;

    const result = await searchVault(app, () => false, { query: "needle", kind: "content" });
    const text = result.content[0]?.type === "text" ? unwrapToolOutput(result.content[0].text) : "";

    expect(read).not.toContain("logs/big.jsonl");
    expect(text).toContain("Notes/small.md");
    expect(text).toMatch(/Skipped 1/);
  });
});
