import { describe, expect, it } from "vitest";
import { parseDroppedVaultPath, parseDroppedVaultPaths } from "../../../src/ui/drag-drop";

describe("parseDroppedVaultPath", () => {
  it("extracts the file path from an obsidian://open URL for the same vault", () => {
    const url = "obsidian://open?vault=MyVault&file=Projects%2Froadmap.md";
    expect(parseDroppedVaultPath(url, "MyVault")).toBe("Projects/roadmap.md");
  });

  it("decodes a multi-word path once (no double-decoding)", () => {
    const url = "obsidian://open?vault=MyVault&file=200%20Resources%2FNote.md";
    expect(parseDroppedVaultPath(url, "MyVault")).toBe("200 Resources/Note.md");
  });

  it("rejects a link pointing at a different vault", () => {
    const url = "obsidian://open?vault=Other&file=note.md";
    expect(parseDroppedVaultPath(url, "MyVault")).toBeNull();
  });

  it("accepts an obsidian URL without a vault param", () => {
    const url = "obsidian://open?file=note.md";
    expect(parseDroppedVaultPath(url, "MyVault")).toBe("note.md");
  });

  it("passes through a bare vault-relative path", () => {
    expect(parseDroppedVaultPath("Folder/Note.md", "MyVault")).toBe("Folder/Note.md");
  });

  it("accepts an uppercase OBSIDIAN:// scheme", () => {
    expect(parseDroppedVaultPath("OBSIDIAN://open?vault=MyVault&file=note.md", "MyVault")).toBe("note.md");
  });

  it("rejects foreign URL schemes and empty data", () => {
    expect(parseDroppedVaultPath("https://example.com/x", "MyVault")).toBeNull();
    expect(parseDroppedVaultPath("file:///etc/passwd", "MyVault")).toBeNull();
    expect(parseDroppedVaultPath("   ", "MyVault")).toBeNull();
  });

  it("returns null for an obsidian URL with no file param", () => {
    expect(parseDroppedVaultPath("obsidian://open?vault=MyVault", "MyVault")).toBeNull();
  });

  it("uses the first entry when several files are dropped at once", () => {
    const multi = "obsidian://open?vault=MyVault&file=a.md\nobsidian://open?vault=MyVault&file=b.md";
    expect(parseDroppedVaultPath(multi, "MyVault")).toBe("a.md");
  });
});

describe("parseDroppedVaultPaths", () => {
  it("returns every path of a multi-file drag and skips lines that are not vault paths", () => {
    const data = [
      "obsidian://open?vault=MyVault&file=A.md",
      "https://example.com/x",
      "obsidian://open?vault=Other&file=B.md",
      "Folder/C.md",
      "",
    ].join("\n");
    expect(parseDroppedVaultPaths(data, "MyVault")).toEqual(["A.md", "Folder/C.md"]);
  });

  it("keeps the first-path result for a single-line drop", () => {
    expect(parseDroppedVaultPaths("Folder/Note.md", "MyVault")).toEqual(["Folder/Note.md"]);
    expect(parseDroppedVaultPaths("", "MyVault")).toEqual([]);
  });
});
